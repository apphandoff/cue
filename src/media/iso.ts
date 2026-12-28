// ISO-BMFF sample entries. Walk box boundaries, never search compressed picture data
// for strings that happen to resemble metadata. Only headers and moov enter RAM.
import fs from "node:fs";

interface Atom { type:string; start:number; end:number }
function atom(b:Buffer,off:number,base:number,end:number):Atom{
  const n=b.readUInt32BE(off),type=b.toString("ascii",off+4,off+8);
  const start=base+(n===1?16:8);
  const next=n===1?base+Number(b.readBigUInt64BE(off+8)):n===0?end:base+n;
  if(next<start||next>end)throw new Error(`Invalid ${type} box size`);
  return {type,start,end:next};
}
function* boxes(b:Buffer,p:number,end:number):Generator<Atom>{
  while(p+8<=end){
    const box=atom(b,p,p,end);
    yield box;
    p=box.end;
  }
}
export function readAt(fd:number,pos:number,len:number){
  const b=Buffer.allocUnsafe(len);
  if(fs.readSync(fd,b,0,len,pos)!==len)throw new Error("short media read");
  return b;
}
function movieHeader(fd:number){
  const size=fs.fstatSync(fd).size;
  for(let pos=0;pos+8<=size;){
    const box=atom(readAt(fd,pos,Math.min(16,size-pos)),0,pos,size);
    if(box.type==="moov"){
      if(box.end-box.start>128*1024*1024)throw new Error("movie header exceeds 128 MiB");
      return readAt(fd,box.start,box.end-box.start);
    }
    pos=box.end;
  }
  throw new Error("missing MP4 movie header");
}
export function visualEntry(fd:number){
  const b=movieHeader(fd);
  const children=(p:Pick<Atom,"start"|"end">)=>Array.from(boxes(b,p.start,p.end));
  for(const track of children({start:0,end:b.length}).filter(c=>c.type==="trak")){
    let parent:Atom|undefined=track;
    for(const type of ["mdia","minf","stbl","stsd"]){
      if(!parent)break;
      parent=children(parent).find(c=>c.type===type);
    }
    if(!parent)continue;
    for(const entry of boxes(b,parent.start+8,parent.end)){
      if(!["avc1","avc3","hvc1","hev1"].includes(entry.type))continue;
      const fields=Array.from(boxes(b,entry.start+78,entry.end));
      const field=(name:string)=>{
        const f=fields.find(x=>x.type===name);
        return f?b.subarray(f.start,f.end):undefined;
      };
      const description=field(entry.type.startsWith("avc")?"avcC":"hvcC");
      if(!description)throw new Error(`missing decoder configuration for ${entry.type}`);
      return {description,type:entry.type,colr:field("colr")};
    }
  }
  throw new Error("no AVC or HEVC visual sample entry");
}

export interface Packet { stream_index:number; pts:number; dts:number; flags:string; pos:string; size:string; duration?:number }
export interface PacketReport {
  packets:Packet[];
  streams:Array<{index:number;codec_type:string;codec_name:string;time_base:string;start_pts?:number;[field:string]:unknown}>;
  format:Record<string,unknown>;
}
export const packetFields="packet=stream_index,pts,dts,pos,size,flags,duration";

/** Preserve the original edit list alongside the demuxer's edited presentation index. */
export function movieEdits(file:string){
  const fd=fs.openSync(file,"r");
  try{
    const buf=movieHeader(fd);
    const children=({start,end}:Pick<Atom,"start"|"end">)=>Array.from(boxes(buf,start,end));
    const root=children({start:0,end:buf.length});
    const scale=(box?:Atom)=>box&&buf.readUInt32BE(box.start+(buf[box.start]===1?20:12));
    const movieScale=scale(root.find(b=>b.type==="mvhd"));
    return root.filter(b=>b.type==="trak").flatMap(track=>{
      const list=children(track), edts=list.find(b=>b.type==="edts"),mdia=list.find(b=>b.type==="mdia");
      const edit=edts&&children(edts).find(b=>b.type==="elst");
      if(!edit||!mdia)return [];
      const mediaScale=scale(children(mdia).find(b=>b.type==="mdhd"));
      const wide=buf[edit.start]===1, count=buf.readUInt32BE(edit.start+4),step=wide?20:12;
      if(edit.start+8+step*count>edit.end)throw new Error("Truncated edit list");
      return [{movieScale,mediaScale,entries:Array.from({length:count},(_,i)=>{
        const p=edit.start+8+i*step;
        return {duration:wide?buf.readBigUInt64BE(p).toString():buf.readUInt32BE(p),
          mediaTime:wide?buf.readBigInt64BE(p+8).toString():buf.readInt32BE(p+4),
          rate:buf.readInt32BE(p+step-4)/65536};
      })}];
    });
  }finally{fs.closeSync(fd)}
}
