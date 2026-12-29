import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { checkAbort, fail } from "../errors.js";
import { set709, tag709 } from "../media/integrity.js";
import { auditMovie, auditPackets, checkAudioInput } from "./audit.js";
import { deliveryClock, dimensions, type ChunkRequest, type MuxRequest } from "./clock.js";
import { mediaCommand, publish } from "./process.js";

export type { ChunkRequest, MovieSpec, MuxRequest } from "./clock.js";
export { auditMovie } from "./audit.js";

/** The producer can supply complete frames or any bounded byte slices. Do not
 * ask FFmpeg to pad missing frames, repeat a last picture or drop an extra one. */
async function* frameBytes(request: ChunkRequest) {
  const expected = request.size[0] * request.size[1] * 4 * request.frames;
  let bytes = 0;
  for await (const part of request.raw) {
    checkAbort(request.signal);
    bytes += part.byteLength;
    if (bytes > expected) fail("frame_overrun", "More RGBA bytes arrived than the requested frame count.",
      { observed: bytes, required: expected }, 4);
    yield part;
  }
  if (bytes !== expected) fail("frame_underrun", "Incomplete RGBA frame sequence.",
    { observed: bytes, required: expected }, 4);
}

/** Independent closed-GOP chunks. Input has the BT.709 transfer already applied.
 * This stage only converts the matrix, range and chroma sampling. */
function encodeCommand(req: ChunkRequest, independent: boolean) {
  const { rate, width, height } = dimensions(req);
  const graph = [
    "scale=in_range=full:out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_inp:sws_dither=ed",
    "format=yuv420p", set709, "setsar=1",
  ].join(",");
  const command = [
    "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-y", "-f", "rawvideo", "-pixel_format", "rgba",
    "-video_size", width + "x" + height, "-framerate", rate.join("/"), "-i", "pipe:0",
    "-map", "0:v:0", "-an", "-vf", graph, "-fps_mode", "passthrough",
    "-c:v", "libx264", "-preset", "veryfast", "-bf", "0",
    ...(independent ? ["-g", "1", "-qp", "16"] : ["-crf", "15"]),
    "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:open-gop=0:scenecut=0",
    ...tag709,
    ...(independent ? ["-f", "image2", "-start_number", "0"] : [
      "-video_track_timescale", String(rate[0]), "-movie_timescale", String(rate[0]),
      "-use_editlist", "1", "-movflags", "+write_colr", "-f", "mp4"]),
  ];
  return { command, rate };
}

/** Fixed quantization prevents surrounding frames or a different batch start
 * from changing a picture's decoded pixels. The image2 muxer writes the IDR
 * packets in order with no private Annex B parser or per-frame process. */
export async function encodePictures(req: ChunkRequest) {
  const { command } = encodeCommand(req, true);
  await mediaCommand([...command, join(req.out, "%08d.h264")], { input: frameBytes(req), signal: req.signal });
  return command;
}
export async function encodeChunk(req: ChunkRequest) {
  const { command, rate } = encodeCommand(req, false);
  return publish(req.out, req.signal, async temp => {
    await mediaCommand([...command, temp], { input: frameBytes(req), signal: req.signal });
    await auditPackets(temp, {
      size: req.size, fps: rate, frames: req.frames, samples: 0, signal: req.signal,
      duration: [req.frames * rate[1], rate[0]],
    });
    return { frames: req.frames, command: [...command, resolve(req.out)] };
  });
}

function manifestFile(path: string) {
  const full = resolve(path);
  if (/[\r\n\0]/.test(full)) fail("input_path", "Chunk paths cannot contain line breaks or NUL.");
  const name = process.platform === "win32" ? full.replaceAll("\\", "/") : full;
  return "file '" + name.replaceAll("'", "'\\''") + "'";
}

function aliases(path: string, other: string) {
  const normalized = (p: string) => process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p);
  return normalized(path) === normalized(other);
}

/** Concatenate without re-encoding. concat's microsecond timestamp estimates are
 * intentionally discarded: every PTS, DTS and terminal duration comes from the
 * same presentation clock as the renderer. */
export async function mux(req: MuxRequest) {
  checkAbort(req.signal);
  const clock = deliveryClock(req);
  if (!req.chunks.length) fail("frame_range", "A movie requires at least one complete picture chunk.");
  if (req.chunks.some(c => aliases(c, req.out)) || req.audio && aliases(req.audio, req.out)) {
    fail("output_alias", "A movie cannot overwrite a source chunk or its PCM soundtrack.");
  }
  if (req.audio) await checkAudioInput(req.audio, req.samples, req.signal);
  if (req.independent && req.chunks.length !== req.frames)
    fail("frame_range", "Expected one independent packet per presentation.");
  const manifest = req.independent ? undefined : ["ffconcat version 1.0", ...req.chunks.map(manifestFile), ""].join("\n");
  const { videoScale, movieScale, stride, final, rate } = clock;
  const retime = (!req.independent && rate[0] === videoScale ? "" : "time_base=1/" + videoScale + ":prescale=1:") +
    "pts=N*" + stride + ":dts=N*" + stride + ":duration=if(eq(N\\," + (req.frames-1) + ")\\," + final + "\\," + stride + ")";
  const command = [
    "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-y",
    ...(req.independent ? ["-f", "h264", "-r", rate.join("/"), "-i", "pipe:0"]
      : ["-safe", "0", "-f", "concat", "-i", "chunks.ffconcat"]),
    ...(req.audio ? ["-i", resolve(req.audio)] : []), "-map", "0:v:0",
    ...(req.audio ? ["-map", "1:a:0", "-c:a", "aac", "-ar", "48000", "-b:a", "320k"] : ["-an"]),
    "-map_metadata", "-1", "-c:v", "copy", "-bsf:v", "setts=" + retime, ...tag709,
    "-video_track_timescale", String(videoScale), "-movie_timescale", String(movieScale),
    "-use_editlist", "1", "-movflags", "+faststart+write_colr", "-f", "mp4",
  ];
  return publish(req.out, req.signal, async (temp, dir) => {
    const list = join(dir, "chunks.ffconcat");
    const args = command.slice();
    if (manifest) {
      await writeFile(list, manifest, "utf8");
      args[args.indexOf("chunks.ffconcat")] = list;
    }
    async function* packets() {
      for (const path of req.chunks) {
        checkAbort(req.signal);
        yield await readFile(path);
      }
    }
    await mediaCommand([...args, temp], { signal: req.signal, input: req.independent ? packets() : undefined });
    const audit = await auditMovie(temp, req);
    if (req.independent && audit.video.keyframes !== req.frames)
      fail("delivery_invalid", "A picture depends on a different presentation.", {}, 4);
    return {
      command: [...command, resolve(req.out)], manifest, audit, frames: audit.video.decoded,
      samples: audit.audio?.decoded ?? 0, duration: clock.duration,
    };
  });
}
