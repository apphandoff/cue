import { hevcSets } from "./hevc.js";
import fs from "node:fs";
import {run} from "./ffprobe.js";
import {packetFields,visualEntry,readAt,type PacketReport,type Packet} from "./iso.js";

export const set709="setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709";
export const tag709=["-color_range","tv","-color_primaries","bt709","-color_trc","bt709","-colorspace","bt709"];
export const vui709=(codec:string)=>codec+"_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0";

/** ITU-T H.264 ``7.3.2.1.1, E.1.1. Read the actual SPS, independently
 * of the demuxer's merged color fields. Includes embedded SPS at GOP starts. */
export interface ColorTag { primaries:number; transfer:number; matrix:number; full_range:boolean }
export function spsColor(nal:Buffer):ColorTag{
  if((nal[0]&31)!==7)throw new Error("expected H.264 SPS");
  const bytes:number[]=[];
  for(let i=1;i<nal.length;i++){
    if(nal[i]===3&&nal[i-1]===0&&nal[i-2]===0)continue; // emulation-prevention
    bytes.push(nal[i]);
  }
  let p=0;
  function bits(n=1){
    if(p+n>bytes.length*8)throw new Error("truncated H.264 SPS");
    let v=0;
    while(n--){v=v*2+((bytes[p>>3]>>(7-(p&7)))&1);p++}
    return v;
  }
  function ue(){
    let n=0;
    while(!bits())if(++n>31)throw new Error("invalid Exp-Golomb code");
    return 2**n-1+bits(n);
  }
  const se=()=>{const n=ue();return n%2?(n+1)/2:-n/2;};
  const profile=bits(8);
  bits(16);ue();
  if([100,110,122,244,44,83,86,118,128,138,139,134,135,144].includes(profile)){
    const chroma=ue();
    if(chroma===3)bits();
    ue();ue();bits();
    if(bits())for(let i=0;i<(chroma===3?12:8);i++)if(bits()){
      let last=8,next=8;
      for(let j=0;j<(i<6?16:64);j++){
        if(next!==0)next=(last+se()+256)%256;
        if(next!==0)last=next;
      }
    }
  }
  ue();
  const poc=ue();
  if(poc===0)ue();
  if(poc===1){bits();se();se();const n=ue();for(let i=0;i<n;i++)se();}
  ue();bits();ue();ue();
  if(!bits())bits();
  bits();
  if(bits()){ue();ue();ue();ue();}
  if(!bits())throw new Error("missing SPS VUI");
  if(bits()&&bits(8)===255)bits(32);
  if(bits())bits();
  if(!bits())throw new Error("missing VUI video_signal_type");
  bits(3);
  const full_range=!!bits();
  if(!bits())throw new Error("missing VUI colour_description");
  return {primaries:bits(8),transfer:bits(8),matrix:bits(8),full_range};
}

export function packetOrder(packets:Packet[],name:string){
  let badPts=0,badDts=0,first=-1;
  for(let i=0;i<packets.length;i++){
    const a=packets[i],b=packets[i-1];
    if(!Number.isSafeInteger(a.pts)||(i&&a.pts<=b.pts))badPts++;
    if(!Number.isSafeInteger(a.dts)||(i&&a.dts<=b.dts))badDts++;
    if(first<0&&(badPts||badDts))first=i;
  }
  return {stream:name,packets:packets.length,nonmonotonic_pts:badPts,nonmonotonic_dts:badDts,first_error:first};
}

export function bitstreamSps(fd:number,avcc:Buffer,packets:Packet[]){
  const unitBytes=1+(avcc[4]&3),out:ColorTag[]=[];
  for(let i=0,k=6;i<(avcc[5]&31);i++){
    const n=avcc.readUInt16BE(k);
    out.push(spsColor(avcc.subarray(k+2,k+2+n)));
    k+=n+2;
  }
  if(!out.length)throw new Error("no decoder SPS in avcC");
  // avc3 / FFmpeg concat may repeat or change parameter sets in-band.
  for(const packet of packets)if(packet.flags.includes("K")){
    const b=readAt(fd,Number(packet.pos),Number(packet.size));
    for(let k=0;k<b.length;){
      const n=b.readUIntBE(k,unitBytes);
      k+=unitBytes;
      if(!n||k+n>b.length)throw new Error("invalid AVC sample length");
      if((b[k]&31)===7)out.push(spsColor(b.subarray(k,k+n)));
      k+=n;
    }
  }
  return out;
}
export async function packetReport(file:string,decode=false):Promise<PacketReport>{
  const metadata=run("ffprobe",["-v","error","-show_packets","-show_streams","-show_format","-show_entries",packetFields+":stream:format","-of","json",file]);
  const [info,frames]=await Promise.all([metadata,decode?decodeComplete(file):undefined]);
  if(info.stderr.trim())throw Error("invalid packet structure: "+info.stderr.slice(-400));
  const report=JSON.parse(info.stdout.toString()) as PacketReport;
  const v=report.streams.find(s=>s.codec_type==="video");
  if(v&&frames!==undefined)v.nb_read_frames=frames;
  return report;
}
async function decodeComplete(file:string,hardware=process.platform==="win32"):Promise<number>{
  const device=hardware?["-hwaccel","d3d11va","-hwaccel_output_format","d3d11"]:["-threads","8"];
  const result=await run("ffmpeg",["-v","error","-nostats","-xerror","-err_detect","explode",...device,
    "-i",file,"-map","0:v:0","-an","-fps_mode","passthrough","-progress","pipe:1","-f","null","-"],{allowFail:hardware});
  if(hardware&&result.code&&/device creation failed|no device available|unsupported (format|codec)|failed setup for format|does not support|failed to create.*device/i.test(result.stderr))
    return decodeComplete(file,false);
  const report=result.stdout.toString();
  const n=Number([...report.matchAll(/^frame=(\d+)/gm)].at(-1)?.[1]);
  if(result.code||result.stderr.trim()||!report.includes("progress=end")||!n)
    throw Error("full video decode failed: "+result.stderr.slice(-400));
  return n;
}
const is709=(c:ColorTag)=>c.primaries===1&&c.transfer===1&&c.matrix===1&&!c.full_range;
export async function colorTagAndPtsCheck(file:string,report?:PacketReport){
  const {streams,packets}=report??await packetReport(file);
  const errors:string[]=[];
  const order=streams.filter(s=>["audio","video"].includes(s.codec_type)).map(s=>packetOrder(packets.filter(p=>p.stream_index===s.index),s.codec_type));
  for(const o of order){
    if(o.first_error!==-1)errors.push(`${o.stream} PTS/DTS not strictly increasing at packet ${o.first_error}`);
    if(!o.packets)errors.push(`no ${o.stream} packets`);
  }
  const v=streams.find(s=>s.codec_type==="video");
  if(!v)errors.push("missing video");
  if(v&&!["h264","hevc"].includes(v.codec_name))errors.push("expected an H.264 or HEVC MP4");
  if(v&&(v.color_primaries!=="bt709"||v.color_transfer!=="bt709"||v.color_space!=="bt709"||v.color_range!=="tv"))errors.push("ffprobe does not report limited-range BT.709");
  const video=packets.filter(p=>p.stream_index===v?.index);
  let maxDrift=0;
  if(v){
    const [num,den]=String(v.time_base).split("/").map(Number);
    const [rate,div]=String(v.r_frame_rate).split("/").map(Number);
    const ticks=den*div/(num*rate);
    if(!Number.isFinite(ticks)||ticks<=0)errors.push("invalid video clock");
    else for(const [i,p] of video.entries()){
      maxDrift=Math.max(maxDrift,Math.abs(p.pts-i*ticks),Math.abs(p.dts-i*ticks));
      if(i&&p.duration!==undefined&&Math.abs(p.duration-ticks)>1)errors.push("video duration drift at "+i);
    }
    if(maxDrift>.500001)errors.push("video timestamp drift of "+maxDrift+" ticks");
  }
  let container:ColorTag|undefined,kind:string|undefined,vui:ColorTag[]=[];
  const fd=fs.openSync(file,"r");
  try{
    const {description,colr}=visualEntry(fd);
    if(v?.codec_name==="h264"){
      vui=bitstreamSps(fd,description,video);
      if(vui.some(c=>!is709(c)))errors.push("H.264 SPS VUI is not limited-range BT.709");
    }else if(v?.codec_name==="hevc"){
      vui=hevcSets(fd,description,video);
      if(vui.some(c=>!is709(c)))errors.push("HEVC SPS VUI is not limited-range BT.709");
    }
    kind=colr?.toString("ascii",0,4);
    if(!colr||kind!=="nclx"||colr.length<11)errors.push("missing colr/nclx in video sample entry");
    else{
      container={primaries:colr.readUInt16BE(4),transfer:colr.readUInt16BE(6),matrix:colr.readUInt16BE(8),full_range:!!(colr[10]&128)};
      if(!is709(container))errors.push("container colr/nclx is not limited-range BT.709");
      if(vui.some(c=>JSON.stringify(c)!==JSON.stringify(container)))errors.push(v?.codec_name==="hevc"?"container vs HEVC VUI mismatch":"container vs H.264 VUI mismatch");
    }
  }catch(e){errors.push((e as Error).message);}
  finally{fs.closeSync(fd);}
  return {ok:!errors.length,codec:v?.codec_name,kind,container,vui:vui[0],sps_count:vui.length,
    max_drift_ticks:maxDrift,keyframes:video.filter(p=>p.flags.includes("K")).length,order,errors};
}
