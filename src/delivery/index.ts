import { readFile, stat, mkdtemp, rm } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { checkAbort, fail } from "../errors.js";
import { sha } from "../io.js";
import { createReadStream } from "node:fs";
import type {Underlay} from "../media/overlay.js";
import { tag709, set709 } from "../media/integrity.js";
import { auditMovie, checkAudioInput } from "./audit.js";
import { deliveryClock, dimensions, type ChunkRequest, type MuxRequest, type MovieSpec } from "./clock.js";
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

export interface Segment {
  path:string;
  cached:boolean;
  start:number;
  end:number;
}
interface Export extends MovieSpec {
  out:string;
  segments:Segment[];
  gop:number;
  underlay?:Underlay;
  pictures:AsyncIterable<Buffer>;
  soundtrack?:{path:string;cached:boolean};
  lossless?:boolean;
  verify?:boolean;
}

const ffmpeg=["ffmpeg","-nostdin","-v","error","-xerror","-y"];

// Feed the encoder only dirty, whole GOPs in presentation order. A closed
// GOP starts with its own parameter sets and IDR, with no look-behind.
export async function exportMovie(req:Export, staging:string, profile?:Record<string,number>){
  const {videoScale,movieScale,stride,final,rate,duration,width,height}=deliveryClock(req);
  const {signal,segments,soundtrack,underlay:u}=req;
  const dirty=segments.filter(c=>!c.cached);
  const expected=dirty.reduce((n,c)=>n+c.end-c.start,0);
  async function* input(){
    let n=0;
    for await(const picture of req.pictures){
      if(picture.length!==(u?4*u.ink[0]*u.ink[1]:width*height*3/2))fail("delivery_invalid","Expected a complete planar YUV420p frame.",{},4);
      yield picture;
      n++;
    }
    if(n!==expected)fail("frame_underrun","Unexpected picture count.",{observed:n,required:expected},4);
  }
  const raw=(size:readonly number[],format:string,path:string)=>["-f","rawvideo","-pixel_format",format,
    "-video_size",size.join("x"),"-framerate",rate.join("/"),"-i",path];
  const inputs=u?[...raw(u.source,"yuv420p",u.file),...raw(u.ink,"rgba","pipe:0"),
    "-filter_complex","[0:v]select='"+u.indices.map(i=>"eq(n,"+i+")").join("+")+"',setpts=N,"+
      "scale="+u.scaled.join(":")+":flags=bilinear,crop="+[width,height,...u.crop].join(":")+"[base];"+
      "[1:v]scale=out_color_matrix=bt709:out_range=tv,format=yuva420p[art];"+
      "[base][art]overlay="+u.offset.join(":")+":shortest=1,"+set709+",setsar=1"]:
    [...raw(req.size,"yuv420p","pipe:0"),"-vf",set709+",setsar=1"];
  const encode=[...ffmpeg,...inputs,"-an","-fps_mode","passthrough",
    "-c:v","libx264","-preset","ultrafast","-bf","0","-g",String(req.gop),
    ...req.lossless?["-qp","0"]:["-crf","18"],
    "-x264-params","colorprim=bt709:transfer=bt709:colormatrix=bt709:open-gop=0:scenecut=0:repeat-headers=1",
    // Only keyframes split. One millisecond is shorter than any supported frame.
    "-f","segment","-segment_time","0.001","-segment_format","h264",join(staging,"%d.h264")];
  if(req.verify&&req.audio)await checkAudioInput(req.audio,req.samples,signal);
  const started=performance.now();
  const jobs=[];
  if(expected)jobs.push(mediaCommand(encode,{input:input(),signal}));
  if(req.audio&&soundtrack&&!soundtrack.cached)
    jobs.push(mediaCommand([...ffmpeg,"-i",req.audio,"-vn","-c:a","aac","-ar","48000","-b:a","320k",
      "-movie_timescale","48000","-use_editlist","1",soundtrack.path],{signal}));
  const failed=(await Promise.allSettled(jobs)).find(x=>x.status==="rejected");
  if(failed)throw failed.reason;
  if(expected&&(!(await stat(dirty.at(-1)!.path)).size||await stat(join(staging,dirty.length+".h264")).catch(()=>null)))
    fail("delivery_invalid","Encoder segment boundaries disagree with the presentation clock.",{},4);
  const encoded=performance.now();
  // The elementary streams carry no inherited timestamps. Rebuild all
  // presentation times and the fractional terminal duration exactly once.
  const retime="time_base=1/"+videoScale+":prescale=1:pts=N*"+stride+":dts=N*"+stride+
    ":duration=if(eq(N\\,"+(req.frames-1)+")\\,"+final+"\\,"+stride+")";
  const command=[...ffmpeg,"-framerate",rate.join("/"),"-f","h264","-i","pipe:0",
    ...soundtrack?["-i",soundtrack.path]:[],"-map","0:v:0",...soundtrack?["-map","1:a:0"]:[],
    "-map_metadata","-1","-c","copy","-bsf:v","setts="+retime,...tag709,
    "-video_track_timescale",String(videoScale),"-movie_timescale",String(movieScale),
    "-use_editlist","1","-movflags","+faststart+write_colr","-f","mp4"];
  async function* video(){
    for(const c of segments)yield* createReadStream(c.path,{signal,highWaterMark:512*1024});
  }
  return publish(req.out,signal,async temp=>{
    await mediaCommand([...command,temp],{input:video(),signal});
    const muxed=performance.now();
    const audit=req.verify?await auditMovie(temp,req):undefined;
    if(profile){
      profile.encodeWall=encoded-started;
      profile.mux=muxed-encoded;
      profile.audit=audit?performance.now()-muxed:0;
    }
    return {command:[...command,resolve(req.out)],encoder:encode,audit,
      frames:req.frames,samples:req.audio?req.samples:0,duration};
  });
}

// Low-level raw packet import exercises the same encoder and publication path.
export async function mux(req:MuxRequest){
  checkAbort(req.signal);
  deliveryClock(req);
  if(req.chunks.length!==req.frames)fail("frame_range","Expected one independent packet per presentation.");
  if(req.chunks.some(c=>aliases(c.path,req.out))||req.audio&&aliases(req.audio,req.out))
    fail("output_alias","A movie cannot overwrite a source chunk or its PCM soundtrack.");
  const digests:string[]=[];
  async function* input(){
    for(const {path,digest,produce} of req.chunks){
      const data=produce?await produce():await readFile(path);
      const actual=sha(data);
      if(digest&&digest!==actual)fail("cache_changed","A cached picture changed during delivery.",{observed:actual,required:digest},4);
      digests.push(actual);
      yield data;
    }
  }
  const dir=await mkdtemp(join(dirname(resolve(req.out)),".cue-import-"));
  try{
    const result=await exportMovie({...req,gop:req.frames,pictures:input(),
      segments:[{path:join(dir,"0.h264"),start:0,end:req.frames,cached:false}],
      soundtrack:req.audio?{path:join(dir,"audio.m4a"),cached:false}:undefined},dir);
    return {...result,digests};
  }finally{await rm(dir,{recursive:true,force:true,maxRetries:3})}
}
