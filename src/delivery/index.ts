import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { checkAbort, fail } from "../errors.js";
import { sha } from "../io.js";
import { tag709, set709 } from "../media/integrity.js";
import { auditMovie, checkAudioInput } from "./audit.js";
import { deliveryClock, dimensions, type ChunkRequest, type MuxRequest } from "./clock.js";
import { mediaCommand, publish } from "./process.js";

export type { ChunkRequest, MovieSpec, MuxRequest } from "./clock.js";
export { auditMovie } from "./audit.js";

export function checkPicture(data: Buffer, [w,h]: readonly [number, number]) {
  if (data.length !== 4*w*h)
    fail("picture_invalid", "Expected a complete RGBA8 frame.", {required:4*w*h,observed:data.length}, 4);
}

async function* packets(request: ChunkRequest) {
  let count = 0;
  for await (const packet of request.pictures) {
    checkAbort(request.signal);
    if (++count > request.frames) fail("frame_overrun", "More pictures arrived than requested.",
      { observed: count, required: request.frames }, 4);
    checkPicture(packet, request.size);
    yield packet;
  }
  if (count !== request.frames) fail("frame_underrun", "Incomplete picture sequence.",
    { observed: count, required: request.frames }, 4);
}

/** Cache at the delivery pixel format, before temporal prediction. A single
 * field change can reuse every unaffected frame, even inside the same GOP. */
export async function stagePictures(req: ChunkRequest) {
  const { width, height, rate } = dimensions(req);
  const graph = [
    "scale=in_range=full:out_color_matrix=bt709:out_range=tv:flags=bicubic+accurate_rnd+full_chroma_inp:sws_dither=ed",
    "format=yuv420p", set709, "setsar=1",
  ].join(",");
  await mediaCommand([
    "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-y",
    "-f", "rawvideo", "-pixel_format", "rgba", "-video_size", width+"x"+height,
    "-framerate", rate.join("/"), "-i", "pipe:0",
    "-map", "0:v:0", "-an", "-vf", graph, "-fps_mode", "passthrough",
    "-c:v", "rawvideo", "-f", "image2", "-start_number", "0", join(req.out, "%08d.yuv"),
  ], { input: packets(req), signal: req.signal });
}

function aliases(path: string, other: string) {
  const normalized = (p: string) => process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p);
  return normalized(path) === normalized(other);
}

/** Rebuild every PTS, DTS and terminal duration from the presentation clock. */
export async function mux(req: MuxRequest, profile?:Record<string,number>) {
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
    "-f", "rawvideo", "-pixel_format", "yuv420p", "-video_size", req.size.join("x"),
    "-framerate", rate.join("/"), "-i", "pipe:0",
    ...(req.audio ? ["-i", resolve(req.audio)] : []), "-map", "0:v:0",
    ...(req.audio ? ["-map", "1:a:0", "-c:a", "aac", "-ar", "48000", "-b:a", "320k"] : ["-an"]),
    "-map_metadata", "-1", "-fps_mode", "passthrough", "-vf", set709+",setsar=1",
    "-c:v", "libx264", "-preset", "ultrafast", "-bf", "0", "-qp", "0",
    "-x264-params", "colorprim=bt709:transfer=bt709:colormatrix=bt709:open-gop=0:scenecut=0",
    "-bsf:v", "setts=" + retime, ...tag709,
    "-video_track_timescale", String(videoScale), "-movie_timescale", String(movieScale),
    "-use_editlist", "1", "-movflags", "+faststart+write_colr", "-f", "mp4",
  ];
  return publish(req.out, req.signal, async temp => {
    const digests:string[]=[];
    async function* packets() {
      for (const {path,digest,produce} of req.chunks) {
        checkAbort(req.signal);
        const data=produce?await produce():await readFile(path),actual=sha(data);
        if(data.length!==clock.width*clock.height*3/2)
          fail("delivery_invalid","Expected a single YUV420p frame.",{observed:data.length},4);
        if(digest&&digest!==actual)
          fail("cache_changed","A cached picture changed during delivery.",{observed:actual,required:digest},4);
        digests.push(actual);
        yield data;
      }
    }
    const started=performance.now();
    await mediaCommand([...command, temp], { signal: req.signal, input: packets() });
    const encoded=performance.now();
    const audit = await auditMovie(temp, req);
    if(profile){
      profile.encodeWall=encoded-started;
      profile.encode=profile.encodeWall-(profile.stage??0);
      profile.audit=performance.now()-encoded;
    }
    return {
      command: [...command, resolve(req.out)], digests, audit, frames: audit.video.decoded,
      samples: audit.audio?.decoded ?? 0, duration: clock.duration,
    };
  });
}
