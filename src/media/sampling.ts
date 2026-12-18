// Display order differs from decode order. Stills, matte inference and GPU
// export must all choose the same sample, including on VFR phone footage.
import fs from "node:fs";
import {packetFields,type PacketReport} from "./iso.js";
import {run} from "./ffprobe.js";

async function load(file:string){
  const r=await run("ffprobe",["-v","error","-select_streams","v:0","-show_packets","-show_entries",
    packetFields+":stream=codec_name,width,height,start_pts,time_base,pix_fmt,avg_frame_rate,color_space,color_primaries:stream_side_data=rotation","-of","json",file]);
  const {packets,streams}=JSON.parse(r.stdout.toString()) as PacketReport;
  const s=streams[0];
  if(!s||!packets?.length)throw new Error("empty video "+file);
  const [num,den]=s.time_base.split("/").map(Number);
  const [n,d]=String(s.avg_frame_rate).split("/").map(Number);
  const order=packets.map((p,i)=>({i,t:Number.isFinite(p.pts)?(p.pts-(s.start_pts??0))*num*1000/den:i*1000/(n/d||30)}))
    .filter(o=>!packets[o.i].flags.includes("D"))
    .sort((a,b)=>a.t-b.t);
  if(!order.length)throw new Error("no presentable video samples in "+file);
  const nearest=(ms:number)=>{
    let l=0,r=order.length-1;
    while(l<r){
      const m=(l+r)>>1;
      if((order[m].t+order[m+1].t)/2<=ms)l=m+1;else r=m;
    }
    return l;
  };
  const seek=(index:number)=>Math.max(0,order[index].t/1000-.0001).toFixed(6);
  return {packets,s,order,nearest,seek};
}
const indexes=new Map<string,ReturnType<typeof load>>();
export function sampleClock(file:string){
  const st=fs.statSync(file,{bigint:true});
  const key=[file,st.size,st.mtimeNs,st.ctimeNs].join("/");
  let reading=indexes.get(key);
  if(!reading){
    reading=load(file);
    if(indexes.size>=64)indexes.delete(indexes.keys().next().value!);
    indexes.set(key,reading);
    reading.catch(()=>indexes.delete(key));
  }
  return reading;
}
