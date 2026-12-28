// Display order differs from decode order. Stills, matte inference and GPU
// export must all choose the same sample, including on VFR phone footage.
import fs from "node:fs";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {fileStamp} from "../file-identity.js";
import {packetFields,type PacketReport} from "./iso.js";
import {run} from "./ffprobe.js";

/** FFmpeg limits expression depth. Fold adjacent samples into intervals
 * and balance the sum so hundreds of joins still need one decode pass. */
export function sampleSelection(indices:number[],base=0){
  const terms:string[]=[];
  for(let i=0;i<indices.length;){
    const lo=indices[i++]-base;
    while(i<indices.length&&indices[i]===indices[i-1]+1)i++;
    const hi=indices[i-1]-base;
    terms.push(lo===hi?`eq(n,${lo})`:`between(n,${lo},${hi})`);
  }
  while(terms.length>1){
    const count=terms.length;
    for(let i=0;i<count;i+=2)terms[i/2]=i+1===count?terms[i]:`(${terms[i]}+${terms[i+1]})`;
    terms.length=Math.ceil(count/2);
  }
  return "select='"+(terms[0]??"0")+"'";
}

async function probeSamples(file:string){
  const r=await run("ffprobe",["-v","error","-select_streams","v:0","-show_packets","-show_entries",
    packetFields+":stream=codec_name,width,height,start_pts,time_base,pix_fmt,avg_frame_rate,color_space,color_primaries:stream_side_data=rotation","-of","json",file]);
  return r.stdout;
}

type IndexStore={dir:string;digest:string};
async function load(file:string,store?:IndexStore){
  const dest=store&&path.join(store.dir,"display-v1-"+store.digest);
  const sha=(b:Buffer)=>createHash("sha256").update(b).digest();
  let data:Buffer|undefined;
  if(dest)try{
    const blob=fs.readFileSync(dest),payload=blob.subarray(32);
    if(sha(payload).equals(blob.subarray(0,32)))data=payload;
  }catch{ /* First use or incomplete index. */ }
  if(!data){
    data=await probeSamples(file);
    if(dest){
      fs.mkdirSync(path.dirname(dest),{recursive:true});
      const tmp=dest+"."+randomUUID();
      fs.writeFileSync(tmp,Buffer.concat([sha(data),data]));
      fs.renameSync(tmp,dest);
    }
  }
  const {packets,streams}=JSON.parse(data.toString()) as PacketReport;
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
  const rotation=(s.side_data_list as {rotation:number}[]|undefined)?.find(s=>s.rotation)?.rotation??0;
  const [w,h]=rotation%180?[Number(s.height),Number(s.width)]:[Number(s.width),Number(s.height)];
  return {packets,s,order,nearest,seek,rotation,w,h};
}
const indexes=new Map<string,ReturnType<typeof load>>();
export function sampleClock(file:string,store?:IndexStore){
  const key=file+":"+fileStamp(file);
  let reading=indexes.get(key);
  if(!reading){
    reading=load(file,store);
    if(indexes.size>=64)indexes.delete(indexes.keys().next().value!);
    indexes.set(key,reading);
    reading.catch(()=>indexes.delete(key));
  }
  return reading;
}
