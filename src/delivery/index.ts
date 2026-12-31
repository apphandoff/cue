import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { checkAbort, fail } from "../errors.js";
import { sha } from "../io.js";
import { tag709, set709 } from "../media/integrity.js";
import { run } from "../media/ffprobe.js";
import { auditMovie, checkAudioInput } from "./audit.js";
import { deliveryClock, dimensions, type ChunkRequest, type MuxRequest } from "./clock.js";
import { mediaCommand, publish } from "./process.js";

export type { ChunkRequest, MovieSpec, MuxRequest } from "./clock.js";
export { auditMovie } from "./audit.js";

const qoiInput = ["-f", "qoi_pipe", "-threads", "3", "-probesize", "64", "-analyzeduration", "1"];

// Reject an incomplete packet before it can consume any part of its neighbour.
// The actual bitstream is decoded by FFmpeg with errors fatal.
function checkPacket(data: Buffer, [w,h]: readonly [number, number]) {
  if (data.length < 22 + Math.ceil(w*h/62) || data.length > 22 + 5*w*h ||
      data.readUInt32BE(0) !== 0x716f6966 || data.readUInt32BE(4) !== w ||
      data.readUInt32BE(8) !== h || data[12] !== 4 || data[13] !== 0 ||
      data.readBigUInt64BE(data.length-8) !== 1n)
    fail("picture_invalid", "Invalid lossless picture header, extent or end marker.", {required:[w,h]}, 4);
}

/** Stills consume the same lossless packet as a film frame. Keep the original
 * PNG encoder and do no matrix, chroma or transfer conversion on this path. */
export async function stillPixels(packet: Buffer, size: readonly [number, number], signal?: AbortSignal) {
  checkPacket(packet, size);
  const {stdout} = await run("ffmpeg", ["-nostdin","-v","error","-xerror",...qoiInput,
    "-i","pipe:0","-map","0:v","-an","-pix_fmt","rgba","-f","rawvideo","pipe:1"], {input:packet, signal});
  if (stdout.length !== size[0]*size[1]*4) fail("picture_invalid","Incomplete still picture.",{},4);
  return stdout;
}

async function* packets(request: ChunkRequest) {
  let count = 0;
  for await (const packet of request.pictures) {
    checkAbort(request.signal);
    if (++count > request.frames) fail("frame_overrun", "More pictures arrived than requested.",
      { observed: count, required: request.frames }, 4);
    checkPacket(packet, request.size);
    yield packet;
  }
  if (count !== request.frames) fail("frame_underrun", "Incomplete picture sequence.",
    { observed: count, required: request.frames }, 4);
}

/** One lossless IDR per presentation, independent of neighbours and batch
 * boundaries. Lossless reconstruction is required so a localized edit cannot
 * perturb decoded pixels in unrelated macroblocks. Only the intentional
 * yuv420p chroma footprint may expand a painted region by a texel or two. */
export async function encodePictures(req: ChunkRequest) {
  const { rate } = dimensions(req);
  const graph = [
    "scale=in_range=full:out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_inp:sws_dither=ed",
    "format=yuv420p", set709, "setsar=1",
  ].join(",");
  const command = [
    "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-y", ...qoiInput,
    "-framerate", rate.join("/"), "-i", "pipe:0",
    "-map", "0:v:0", "-an", "-vf", graph, "-fps_mode", "passthrough",
    "-c:v", "libx264", "-preset", "veryfast", "-bf", "0", "-g", "1", "-qp", "0",
    "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:open-gop=0:scenecut=0",
    ...tag709, "-f", "image2", "-start_number", "0",
  ];
  await mediaCommand([...command, join(req.out, "%08d.h264")], { input: packets(req), signal: req.signal });
  return command;
}

function aliases(path: string, other: string) {
  const normalized = (p: string) => process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p);
  return normalized(path) === normalized(other);
}

/** Rebuild every PTS, DTS and terminal duration from the presentation clock. */
export async function mux(req: MuxRequest) {
  checkAbort(req.signal);
  const clock = deliveryClock(req);
  if (!req.chunks.length) fail("frame_range", "A movie requires at least one complete picture chunk.");
  if (req.chunks.some(c => aliases(c.path, req.out)) || req.audio && aliases(req.audio, req.out)) {
    fail("output_alias", "A movie cannot overwrite a source chunk or its PCM soundtrack.");
  }
  if (req.audio) await checkAudioInput(req.audio, req.samples, req.signal);
  if (req.chunks.length !== req.frames)
    fail("frame_range", "Expected one independent packet per presentation.");
  const { videoScale, movieScale, stride, final, rate } = clock;
  const retime = "time_base=1/" + videoScale + ":prescale=1:" +
    "pts=N*" + stride + ":dts=N*" + stride + ":duration=if(eq(N\\," + (req.frames-1) + ")\\," + final + "\\," + stride + ")";
  const command = [
    "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-y",
    "-f", "h264", "-r", rate.join("/"), "-i", "pipe:0",
    ...(req.audio ? ["-i", resolve(req.audio)] : []), "-map", "0:v:0",
    ...(req.audio ? ["-map", "1:a:0", "-c:a", "aac", "-ar", "48000", "-b:a", "320k"] : ["-an"]),
    "-map_metadata", "-1", "-c:v", "copy", "-bsf:v", "setts=" + retime, ...tag709,
    "-video_track_timescale", String(videoScale), "-movie_timescale", String(movieScale),
    "-use_editlist", "1", "-movflags", "+faststart+write_colr", "-f", "mp4",
  ];
  return publish(req.out, req.signal, async temp => {
    const digests:string[]=[];
    async function* packets() {
      for (const {path,digest} of req.chunks) {
        checkAbort(req.signal);
        const data=await readFile(path),actual=sha(data);
        if(digest&&digest!==actual)
          fail("cache_changed","A cached picture changed during delivery.",{observed:actual,required:digest},4);
        digests.push(actual);
        yield data;
      }
    }
    await mediaCommand([...command, temp], { signal: req.signal, input: packets() });
    const audit = await auditMovie(temp, req);
    if (audit.video.keyframes !== req.frames)
      fail("delivery_invalid", "A picture depends on a different presentation.", {}, 4);
    return {
      command: [...command, resolve(req.out)], digests, audit, frames: audit.video.decoded,
      samples: audit.audio?.decoded ?? 0, duration: clock.duration,
    };
  });
}
