import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditMovie, stillPixels, encodePictures, mux, type ChunkRequest, type MovieSpec } from "../src/delivery/index.js";

import { encodeQoi } from "../src/renderer/qoi.js";

const size: [number, number] = [64, 96];
const fps: [number, number] = [30_000, 1_001];
const bytes = size[0] * size[1] * 4;
async function temporary(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "cue-audit-'fractional' "));
  try { await fn(dir); }
  finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
}
async function* pictures(frames = 3) {
  for (let n = 0; n < frames; n++) {
    const frame = Buffer.alloc(bytes);
    for (let j = 0; j < bytes; j += 4) {
      frame[j] = j % 256; frame[j+1] = n*50; frame[j+2] = 255-n*50; frame[j+3] = 255;
    }
    yield Buffer.from(encodeQoi(frame, ...size));
  }
}
async function part(dir: string, overrides: Partial<ChunkRequest> = {}) {
  const req = { size, fps, frames: 3, pictures: pictures(), out: dir, ...overrides };
  await encodePictures(req);
  return Array.from({length:req.frames}, (_,i)=>({path:join(req.out,String(i).padStart(8,"0")+".h264")}));
}

test("lossless picture packets preserve runs, all alpha bytes, index reuse and RGB residuals", () => temporary(async dir => {
  const pixels = Buffer.alloc(bytes);
  for (let i=0; i<bytes; i+=4) {
    const p = i/4;
    if (p<200) pixels[i+3]=255;
    else if (p>=330) {
      pixels[i]=(p*p+3*p)%256;
      pixels[i+1]=(p+19)%251;
      pixels[i+2]=(p*17)%239;
      pixels[i+3]=p<600?p%256:255;
    }
  }
  const packet = Buffer.from(encodeQoi(pixels, ...size, 4)).subarray(4);
  assert.deepEqual(await stillPixels(packet,size),pixels);
  const bad=async function*(){ yield packet.subarray(0,-1); };
  await assert.rejects(part(dir,{pictures:bad()}),{code:"picture_invalid"});
  await assert.rejects(stillPixels(packet,[96,64]),{code:"picture_invalid"});
}));
function sound(dir: string, end: number, silence = false) {
  const path = join(dir, "mix.wav");
  const source = silence ? "anullsrc=sample_rate=48000:channel_layout=stereo" :
    "aevalsrc=if(eq(n\\,600)\\,0.55\\,0)|0.14*sin(2*PI*222*t):s=48000";
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", source,
    "-af", "atrim=end_sample=" + end, "-c:a", "pcm_f32le", path], { windowsHide: true });
  return path;
}

test("independent H.264 pictures retain exact half-frame duration and AAC edit lists", () => temporary(async dir => {
  const chunks = await part(dir);
  const samples = 8809;
  const spec: MovieSpec = { size, fps, frames: 6, duration: [11011, 60000], samples, audio: sound(dir, samples) };
  const result = await mux({ ...spec, chunks: [...chunks, ...chunks], out: join(dir, "fractional.mp4") });
  const { video, audio, edits } = result.audit;
  assert.equal(video.decoded, spec.frames);
  assert.deepEqual(video.timeBase, [1, 60000]);
  assert.equal(video.endPTS, 11011);
  assert.equal(video.lastDuration, 1001);
  assert.equal(video.stride, 2002);
  assert.equal(video.maxDriftTicks, 0);
  assert.equal(video.changedFrames, 5);
  assert.equal(video.keyframes, 6);
  assert.deepEqual(video.color.container, { primaries: 1, transfer: 1, matrix: 1, full_range: false });
  assert.deepEqual(video.color.container, video.color.vui);
  assert(audio);
  assert.equal(audio.decoded, samples);
  assert.equal(audio.skip + audio.firstPTS, 0);
  assert.equal(audio.silent, false);
  assert.deepEqual(edits.map(e => e.entries[0].duration), [44044, 44045]);
  assert(audio.sdrDb.every(v => v != null && v > 10));
  const repeated = await auditMovie(result.path, spec);
  assert.deepEqual(repeated.video, video);
}));

test("silent streams are explicit, absent streams stay absent", () => temporary(async dir => {
  const chunks = await part(dir);
  const spec: MovieSpec = { size, fps, frames: 3, duration: [3003, 30000], samples: 4805 };
  const silent = await mux({ ...spec, audio: sound(dir, spec.samples, true), chunks, out: join(dir, "muted.mp4") });
  assert.equal(silent.audit.audio?.silent, true);
  assert.equal(silent.audit.audio?.decoded, spec.samples);
  assert.equal(silent.audit.audio?.peakDbfs, null);
  const absent = await mux({ ...spec, chunks, out: join(dir, "no-stream.mp4") });
  assert.equal(absent.samples, 0);
  assert.equal(absent.audit.audio, undefined);
  assert.equal(absent.audit.edits.length, 1);
}));

test("aligned NTSC subranges may have floor or ceiling PCM counts", () => temporary(async dir => {
  const chunks = await part(dir, { frames: 1, pictures: pictures(1) });
  for (const samples of [1601, 1602]) {
    const result = await mux({ size, fps, frames: 1, duration: [1001, 30000], samples,
      audio: sound(dir, samples), chunks, out: join(dir, "one.mp4") });
    assert.equal(result.audit.video.decoded, 1);
    assert.equal(result.audit.audio?.decoded, samples);
  }
}));

test("an aborted producer, truncated input and incompatible soundtrack preserve the last file", () => temporary(async dir => {
  const out = join(dir, "protected.mp4");
  await writeFile(out, "original");
  await assert.rejects(part(dir, { size: [33, 66] }), { code: "output_size" });
  await assert.rejects(part(dir, { pictures: pictures(2) }), { code: "frame_underrun" });
  await assert.rejects(part(dir, { pictures: pictures(4) }), { code: "frame_overrun" });
  const cancel = new AbortController();
  async function* interrupted() {
    yield Buffer.from(encodeQoi(Buffer.alloc(bytes),...size));
    cancel.abort();
    yield Buffer.from(encodeQoi(Buffer.alloc(bytes),...size));
  }
  await assert.rejects(part(dir, { pictures: interrupted(), signal: cancel.signal }), { code: "cancelled" });
  const chunks = await part(dir);
  await assert.rejects(mux({
    size, fps, frames: 3, duration: [3003, 30000], samples: 4805,
    audio: sound(dir, 4700), chunks, out,
  }), { code: "soundtrack_mismatch" });
  const doubled=join(dir,"doubled.h264");
  const accessUnit=await readFile(chunks[0].path);
  await writeFile(doubled,Buffer.concat([accessUnit,accessUnit]));
  await assert.rejects(mux({
    size, fps, frames: 4, duration: [4004, 30000], samples: 0, chunks:[...chunks,{path:doubled}], out,
  }), { code: "delivery_invalid" });
  await assert.rejects(mux({size, fps, frames:3, duration:[1001,10000], samples:0, out,
    chunks:chunks.map(c=>({...c,digest:"0".repeat(64)}))}), {code:"cache_changed"});
  assert.equal(await readFile(out, "utf8"), "original");
  assert.equal((await readdir(dir)).some(f => f.startsWith(".cue-export-")), false);
}));


test("individual display packets decode identically across revision boundaries and fractional tails",()=>temporary(async dir=>{
  const frames=3,duration:[number,number]=[1001,12000],samples=4004;
  const run=async(name:string,n:number,raw:AsyncIterable<Buffer>,span:[number,number],audio?:string)=>{
    await encodePictures({size,fps,frames:n,out:dir,pictures:raw});
    const chunks=Array.from({length:n},(_,i)=>({path:join(dir,String(i).padStart(8,"0")+".h264")}));
    return mux({size,fps,frames:n,chunks,samples:audio?samples:0,audio,duration:span,out:join(dir,name+".mp4")});
  };
  const original=await run("full",frames,pictures(),duration,sound(dir,samples));
  assert.equal(original.audit.video.keyframes,3);
  assert.equal(original.audit.video.maxDriftTicks,0);
  assert.equal(original.audit.audio?.decoded,4004);
  async function* tail(){
    let i=0;for await(const part of pictures())if(i++>=1)yield part;
  }
  const trim=await run("trimmed",2,tail(),[1001,15000]);
  const decode=(p:string)=>execFileSync("ffmpeg",["-nostdin","-v","error","-i",p,"-map","0:v","-an","-fps_mode","passthrough","-f","framehash","-"],
    {windowsHide:true,encoding:"utf8"}).trim().split(/\r?\n/).filter(s=>!s.startsWith("#")).map(s=>s.split(",").pop());
  assert.deepEqual(decode(original.path).slice(1),decode(trim.path));
}));
