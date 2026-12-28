import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { encodeChunk, mux } from "../src/delivery/index.js";
import { mixAudio } from "../src/sound/index.js";

// Independent media test. It does not replace the public edit in gate A.
const test = resolve(process.argv[2] ?? "_test");
const dir = join(test, "runs", "A-delivery");
const desk = join(test, "sample video to edit (3).mp4");
await mkdir(dir, { recursive: true });
const size: [number, number] = [1080, 1920];
const fps: [number, number] = [30, 1];
const chunks = [];
for (let k = 0; k < 5; k++) {
  const decode = [
    "-nostdin", "-v", "error", "-ss", String(3 + k), "-i", desk, "-an",
    "-vf", "scale=in_color_matrix=bt709:out_range=full,format=rgba",
    "-frames:v", "30", "-f", "rawvideo", "-",
  ];
  const source = spawn("ffmpeg", decode, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  const exit = once(source, "close");
  async function* raw() {
    try {
      for await (const part of source.stdout) yield part as Buffer;
      if ((await exit)[0] !== 0) throw new Error("Reference decoder failed");
    } finally { if (source.exitCode == null) source.kill(); }
  }
  const result = await encodeChunk({ size, fps, frames: 30, raw: raw(), out: join(dir, "desk-" + k + ".mp4") });
  chunks.push({ ...result, input: ["ffmpeg", ...decode] });
}
const pcm = await mixAudio([{
  id: "desk", stream: 1, path: desk, channels: 2, sourceStart: 144000, sourceEnd: 384000, outStart: 0, outEnd: 240000,
}], { start: 0, end: 240000, out: join(dir, "desk.wav") });
const result = await mux({
  chunks: chunks.map(c => c.path), size, fps, frames: 150, duration: [5, 1],
  samples: pcm.samples, audio: pcm.path, out: join(dir, "desk.mp4"),
});
await writeFile(join(dir, "desk.json"), JSON.stringify({ chunks, pcm, result }, null, 2));
console.log(JSON.stringify(result.audit, null, 2));
