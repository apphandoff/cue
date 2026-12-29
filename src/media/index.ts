import path from "node:path";
import fs from "node:fs";
import sharp from "sharp";
import {cmp, sub, add, mul, div, rat, min, tick, value, type Rat, type Range} from "../clock.js";
import {fail} from "../errors.js";
import {fileDigest, hash, readJSON, writeJSON} from "../io.js";
import {packetFields,type Packet, movieEdits} from "./iso.js";
import {run} from "./ffprobe.js";

export type Pair=[number,number];
interface ColorTags {
  transfer:string; primaries:string; range:string; matrix:string; chroma:string;
}
export interface Color extends ColorTags {
  assumption?:{fields:Partial<ColorTags>;provenance:string;recorded?:ColorTags};
}
export interface AssetInput {
  path?:string; color?:Partial<ColorTags>&{provenance?:string};
  videoStream?:number;audioStream?:number;
}
export interface Stream {
  index:number;codec:string;timeBase:Pair;startPTS:number;endPTS:number;
}
export interface Video extends Stream {
  size:Pair; displaySize:Pair; rotation:number; displayMatrix?:string; aspect:Pair; pixFmt:string;
  declaredFrames?:number; presentable:number; discarded:number; frameRate:Pair; color:Color;
  indexDigest:string;
}
export interface Audio extends Stream {
  channels:number;sampleRate:number;skip:number;discardPadding:number;origin:number;
}
export interface MediaAsset {
  id:string;path:string;digest:string;kind:"video"|"audio"|"image";origin:Rat;
  video?: Video; audio?:Audio; image?:{size:Pair;orientation:number;space:string;depth:string;icc?:string};
  edits?:ReturnType<typeof movieEdits>;
}
export interface Frame {pts:number;endPTS:number;packet:number;keyPacket:number}
export interface DisplayIndex {packets:Packet[];frames:Frame[]}
export interface SampleRef {
  asset:string;assetDigest:string;stream:number;displayID:number;pts:number;timeBase:Pair;
  rotation:number;size:Pair;key:string;
}
interface ProbeStream {
  index:number;codec_type:string;codec_name:string;time_base:string;start_pts?:number;duration_ts?:number;
  width:number;height:number;pix_fmt:string;r_frame_rate:string;sample_aspect_ratio?:string;
  color_primaries?:string;color_range?:string;color_transfer?:string;color_space?:string;chroma_location?:string;
  side_data_list?:{rotation?:number;displaymatrix?:string}[];tags?:{rotate?:string};disposition?:{attached_pic?:number};
  nb_frames?:string;channels:number;sample_rate:string;
}
type ProbePacket=Packet&{side_data_list?:{skip_samples?:number;discard_padding?:number}[]};
const IMAGE=/\.(png|jpe?g|webp|gif|avif|svg|tiff?|bmp)$/i;

function ratio(s:string):Pair{
  const [n,d]=s.split(/[/:]/).map(Number);
  if(!Number.isSafeInteger(n)||!Number.isSafeInteger(d)||n<=0||d<=0)
    fail("timing_missing","Invalid media clock.",{observed:s},3);
  return [n,d];
}
function stream(s:ProbeStream,packets:Packet[]):Stream{
  if(!packets.length||packets.some(p=>!Number.isSafeInteger(p.pts)))
    fail("timing_missing","No verified presentation timestamp for a packet.",{observed:{stream:s.index}},3);
  const startPTS=s.start_pts??packets.find(p=>!p.flags.includes("D"))?.pts;
  if(startPTS==null)fail("timing_missing","Empty stream.",{observed:s.index},3);
  const endPTS=s.duration_ts!=null?startPTS+s.duration_ts:packets.reduce((end,p)=>Math.max(end,p.pts+(p.duration??0)),startPTS);
  if(!(endPTS>startPTS))fail("timing_missing","Stream has no positive duration.",{},3);
  return {index:s.index,codec:s.codec_name,timeBase:ratio(s.time_base),startPTS,endPTS};
}
export const instant=(s:Stream,pts:number)=>mul(rat(pts),s.timeBase);
export const streamRange=(a:MediaAsset,s:Stream):Range=>[sub(instant(s,s.startPTS),a.origin),sub(instant(s,s.endPTS),a.origin)];

/** A track's duration can include an empty edit or encoder priming. Never expose
 * an audio-only trim past the last sample. Padding may already be reflected in
 * packet.duration, so resolve ambiguous tails from decoded timing metadata. */
async function audioEnd(file:string,info:Stream,last:ProbePacket,rate:number,padding:number,signal?:AbortSignal){
  const ticks=(samples:number)=>tick(rat(samples,rate),[info.timeBase[1],info.timeBase[0]]);
  const packetEnd=last.duration?last.pts+last.duration:info.endPTS;
  let end=Math.min(info.endPTS,packetEnd);
  if(padding&&packetEnd-ticks(padding)<end){
    const readTail=async(seek:number)=>{
      const probe=await run("ffprobe",["-v","error","-select_streams",String(info.index),
        ...(seek>0?["-read_intervals",seek+"%"]:[]),"-show_frames","-show_entries","frame=pts,nb_samples","-of","json",file],{signal});
      const {frames}=JSON.parse(probe.stdout.toString()) as {frames?:{pts:number;nb_samples:number}[]};
      return frames?.at(-1);
    };
    // An indexed seek can return no audio frames on an edited MOV.
    const seek=Math.floor(value(instant(info,last.pts)))-1;
    const tail=await readTail(seek)??(seek>0?await readTail(0):undefined);
    if(!tail||!Number.isSafeInteger(tail.pts)||!Number.isSafeInteger(tail.nb_samples)||tail.nb_samples<=0)
      fail("timing_missing","Cannot verify the last audio sample.",{observed:info.index},3);
    end=Math.min(end,tail.pts+ticks(tail.nb_samples));
  }
  if(end<=info.startPTS)fail("timing_missing","No presentable audio samples.",{observed:info.index},3);
  return end;
}
export function displayIndex(info:Stream,packets:Packet[]):DisplayIndex {
  let keyPacket=0;
  const frames=packets.map((p,packet)=>{
    if(p.flags.includes("K"))keyPacket=packet;
    return {pts:p.pts,endPTS:info.endPTS,packet,keyPacket};
  }).filter(f=>!packets[f.packet].flags.includes("D")&&f.pts<info.endPTS)
    .sort((a,b)=>a.pts-b.pts||a.packet-b.packet);
  if(!frames.length)fail("timing_missing","No presentable frames.",{},3);
  // Packet duration in decode order can belong to a different picture (phone B frames).
  // Use consecutive presentation starts inside one continuous decoding interval.
  for(let i=0;i<frames.length-1;i++){
    const f=frames[i],p=packets[f.packet],next=frames[i+1].pts;
    f.endPTS=next;
    if(p.duration&&next>f.pts+p.duration+1){
      const a=packets[f.packet+1];
      if(a&&a.dts>p.dts+p.duration+1)f.endPTS=f.pts+p.duration;
    }
  }
  return {packets,frames};
}
const indexes=new Map<string,DisplayIndex>();
function remember(key:string,index:DisplayIndex){
  if(indexes.size>=32)indexes.delete(indexes.keys().next().value!);
  indexes.set(key,index);return index;
}
export function indexPath(dir:string,digest:string){return path.join(dir,"blobs",digest+".json")}
export function getIndex(dir:string,v:Video):DisplayIndex{
  const known=indexes.get(v.indexDigest);
  if(known)return known;
  const data=readJSON<DisplayIndex>(indexPath(dir,v.indexDigest));
  if(hash(data)!==v.indexDigest)fail("index_changed","The saved presentation index does not match its digest.",{},3);
  return remember(v.indexDigest,data);
}
function interpretation(s:ProbeStream,input:AssetInput):Color {
  const {provenance,...fields}=input.color??{};
  if(Object.keys(fields).length&&!provenance?.trim())
    fail("color_provenance","Document the source color interpretation.",{repair:"Supply color.provenance alongside the assumed fields."});
  const recorded={range:s.color_range??"unknown",primaries:s.color_primaries??"unknown",transfer:s.color_transfer??"unknown",
    matrix:s.color_space??"unknown",chroma:s.chroma_location??"unknown"};
  return Object.keys(fields).length?{...recorded,...fields,assumption:{fields,provenance:provenance!,recorded}}:recorded;
}
export function requireColor(v:Video,asset:string) {
  const c=v.color;
  if([c.transfer,c.assumption?.recorded?.transfer].some(t=>t==="arib-std-b67"||t==="smpte2084"))
    fail("color_unsupported","HLG and PQ footage requires conversion to SDR.",{node:asset,observed:c,
      repair:"Register a tone-mapped SDR source. Overriding a tag does not convert HDR samples."},3);
  if(c.transfer==="unknown"||c.transfer==="unspecified")
    fail("transfer_unknown","The recorded transfer curve is unknown.",{node:asset,observed:c,repair:"Register a new alias with an explicit color.transfer and color.provenance."},3);
  if(!["bt709","iec61966-2-1","srgb","linear","bt2020-10","bt2020-12","smpte170m"].includes(c.transfer)||
    !["tv","pc"].includes(c.range)||!["bt709","bt2020","smpte170m","bt470bg"].includes(c.primaries)||
    !["bt709","bt2020nc","smpte170m","bt470bg"].includes(c.matrix))
    fail("color_unsupported","Incomplete or unsupported color interpretation.",{node:asset,observed:c,repair:"Register the correct range, primaries, matrix and transfer with provenance."},3);
}
export function sampleAt(dir:string,a:MediaAsset,t:Rat):SampleRef{
  if(a.image)return {asset:a.id,assetDigest:a.digest,stream:0,displayID:0,pts:0,timeBase:[1,1],size:a.image.size,rotation:0,key:a.digest};
  const v=a.video;
  if(!v)fail("stream_missing","This source has no video.",{node:a.id});
  const {frames}=getIndex(dir,v);
  const pts=div(add(t,a.origin),v.timeBase);
  let l=0,r=frames.length;
  while(l<r){const m=(l+r)>>1;if(cmp(rat(frames[m].pts),pts)<=0)l=m+1;else r=m}
  const displayID=l-1,f=frames[displayID];
  if(!f||cmp(pts,rat(v.startPTS))<0||cmp(pts,rat(f.endPTS))>=0)
    fail("source_gap","No displayed picture covers the requested source instant.",{
      node:a.id,source:{asset:a.id,ticks:pts,timeBase:v.timeBase},observed:{previous:f?.pts,next:frames[l]?.pts},
      repair:"Shorten the map or explicitly hold an available picture."},3);
  return {asset:a.id,assetDigest:a.digest,stream:v.index,displayID,pts:f.pts,timeBase:v.timeBase,
    size:v.displaySize,rotation:v.rotation,key:hash([a.digest,v.index,displayID,v.color,v.rotation])};
}
export async function importMedia(dir:string,id:string,file:string,input:AssetInput={},signal?:AbortSignal):Promise<MediaAsset>{
  const digest=await fileDigest(file,signal);
  if(IMAGE.test(file)){
    const m=await sharp(file).metadata();
    if((m.pages??1)>1)fail("animated_image","Register animated material as video.",{node:id},3);
    const {width,height}=m.autoOrient;
    return {id,digest,kind:"image",origin:[0,1],path:file,image:{size:[width,height],orientation:m.orientation??1,depth:m.depth,space:m.space,
      icc:m.icc&&hash(m.icc.toString("base64"))}};
  }
  const report=await run("ffprobe",["-v","error","-show_streams","-show_packets","-show_entries",
    packetFields+":packet_side_data=skip_samples,discard_padding:stream:stream_side_data:stream_tags=rotate","-of","json",file],{signal});
  const {streams,packets}=JSON.parse(report.stdout.toString()) as {streams:ProbeStream[],packets:ProbePacket[]};
  const v=streams.find(s=>s.codec_type==="video"&&!s.disposition?.attached_pic&&(input.videoStream==null||s.index===input.videoStream));
  const a=streams.find(s=>s.codec_type==="audio"&&(input.audioStream==null||s.index===input.audioStream));
  if((!v&&!a)||(!v&&input.videoStream!=null)||(!a&&input.audioStream!=null))
    fail("stream_missing","No matching media stream.",{node:id,observed:streams.map(s=>[s.index,s.codec_type])},3);
  const result:MediaAsset={id,digest,kind:v?"video":"audio",path:file,origin:[0,1]};
  if(/\.(mp4|mov|m4v|m4a)$/i.test(file))result.edits=movieEdits(file);
  if(v){
    const vp=packets.filter(p=>p.stream_index===v.index),info=stream(v,vp);
    const side=v.side_data_list?.find(x=>x.rotation!=null);
    const rotation=side?.rotation??Number(v.tags?.rotate??0);
    if(rotation%90!==0)fail("orientation_unsupported","Display matrix is not a quarter turn.",{node:id,observed:rotation},3);
    const aspect:Pair=v.sample_aspect_ratio&&v.sample_aspect_ratio!=="N/A"&&v.sample_aspect_ratio!=="0:1"?ratio(v.sample_aspect_ratio):[1,1];
    const w=v.width*aspect[0]/aspect[1],h=v.height;
    const index=displayIndex(info,vp),indexDigest=hash(index);
    const dest=indexPath(dir,indexDigest);
    if(!fs.existsSync(dest))writeJSON(dest,index);
    remember(indexDigest,index);
    result.video={...info,rotation,displayMatrix:side?.displaymatrix,size:[v.width,v.height],
      displaySize:rotation%180?[h,w]:[w,h],aspect,pixFmt:v.pix_fmt,
      declaredFrames:v.nb_frames?Number(v.nb_frames):undefined,discarded:vp.filter(p=>p.flags.includes("D")).length,
      presentable:index.frames.length,frameRate:ratio(v.r_frame_rate),indexDigest,color:interpretation(v,input)};
    result.origin=instant(info,info.startPTS);
  }
  if(a){
    const ap=packets.filter(p=>p.stream_index===a.index),info=stream(a,ap);
    let i=ap.length-1;
    while(i>=0&&ap[i].flags.includes("D"))i--;
    const last=ap[i];
    if(!last)fail("timing_missing","No presentable audio packets.",{node:id},3);
    const sampleRate=Number(a.sample_rate),discardPadding=last.side_data_list?.find(s=>s.discard_padding)?.discard_padding??0;
    info.endPTS=await audioEnd(file,info,last,sampleRate,discardPadding,signal);
    const at=instant(info,info.startPTS);
    result.origin=v?min(at,result.origin):at;
    result.audio={...info,channels:a.channels,sampleRate,discardPadding,
      skip:ap[0]?.side_data_list?.find(s=>s.skip_samples)?.skip_samples??0,
      origin:tick(sub(at,result.origin))};
  }
  return result;
}
