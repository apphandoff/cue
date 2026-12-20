// A chunk is one closed CFR GOP without edit lists or reordered pictures.
// Write each access unit straight into mdat. Only sizes and parameter sets
// survive the socket callback. The final stream-copy mux adds audio and VUI.
import fs from "node:fs";
const ascii=(s:string)=>Buffer.from(s,"ascii");
const words=(...ns:number[])=>{
  const b=Buffer.alloc(ns.length*4);
  ns.forEach((n,i)=>b.writeUInt32BE(n,4*i));
  return b;
};
const half=(n:number)=>Buffer.from([n>>8,n&255]);
function box(type:string,...parts:Buffer[]){
  const n=parts.reduce((size,p)=>size+p.length,8);
  return Buffer.concat([words(n),ascii(type),...parts],n);
}
const full=(name:string,...parts:Buffer[])=>box(name,words(0),...parts);
const identity=words(65536,0,0,0,65536,0,0,0,1<<30);
const ftyp=box("ftyp",ascii("isom"),words(512),ascii("isomiso2avc1mp41"));

function* units(data:Buffer){
  let start=-1;
  for(let x=data.indexOf(marker);x>=0;x=data.indexOf(marker,start)){
    const end=data[x-1]===0?x-1:x;
    if(start>=0&&end>start)yield data.subarray(start,end);
    start=x+3;
  }
  if(start===-1)throw Error("expected Annex B access unit");
  if(start<data.length)yield data.subarray(start);
}
const marker=Buffer.from([0,0,1]);

export class AvcGop{
  private sizes:number[]=[];
  private sync:number[]=[];
  private sps?:Buffer;
  private pps?:Buffer;
  private bytes=8;
  constructor(private fd:number,private width:number,private height:number,private fps:number){
    this.write(Buffer.concat([ftyp,words(0),ascii("mdat")]));
  }
  private write(b:Buffer){
    for(let i=0;i<b.length;){
      const n=fs.writeSync(this.fd,b,i,b.length-i);
      if(!n)throw Error("short MP4 chunk write");
      i+=n;
    }
  }
  push(b:Buffer){
    let idr=false,size=0;
    const sample:Buffer[]=[];
    for(const nal of units(b)){
      const type=nal[0]&31;
      if(type===7||type===8){
        const name=type===7?"sps":"pps";
        if(this[name]&&!this[name].equals(nal))throw Error("configuration changed inside GOP");
        this[name]??=Buffer.from(nal);
        continue;
      }
      if(type===5)idr=true;
      size+=nal.length+4;sample.push(words(nal.length),nal);
    }
    if(!this.sizes.length&&!idr)throw Error("chunk did not begin on an IDR");
    if(idr)this.sync.push(this.sizes.length+1);
    this.write(Buffer.concat(sample,size));this.bytes+=size;
    this.sizes.push(size);
  }
  finish(){
    const {sps,pps,width:w,height:h,sizes}=this;
    if(!sps||!pps||!sizes.length)throw Error("incomplete AVC chunk");
    const n=sizes.length,tick=1000,clock=Math.round(this.fps*tick),duration=n*tick;
    const avcc=box("avcC",Buffer.from([1,sps[1],sps[2],sps[3],255,225]),half(sps.length),sps,
      Buffer.from([1]),half(pps.length),pps);
    const entry=box("avc1",words(0,1),Buffer.alloc(16),half(w),half(h),words(72<<16,72<<16,0),
      half(1),Buffer.alloc(32),half(24),half(65535),avcc,
      box("colr",ascii("nclx"),half(1),half(1),half(1),Buffer.from([0])));
    const stbl=box("stbl",full("stsd",words(1),entry),full("stts",words(1,n,tick)),
      full("stss",words(this.sync.length,...this.sync)),full("stsc",words(1,1,n,1)),
      full("stsz",words(0,n,...sizes)),full("stco",words(1,ftyp.length+8)));
    const minf=box("minf",box("vmhd",words(1,0,0)),box("dinf",full("dref",words(1),box("url ",words(1)))),stbl);
    const mdia=box("mdia",full("mdhd",words(0,0,clock,duration),half(0x55c4),half(0)),
      full("hdlr",words(0),ascii("vide"),Buffer.alloc(12),ascii("VideoHandler\0")),minf);
    const tkhd=box("tkhd",words(3,0,0,1,0,duration,0,0,0,0),identity,words(w*65536,h*65536));
    const mvhd=full("mvhd",words(0,0,clock,duration,65536,1<<24,0,0),identity,Buffer.alloc(24),words(2));
    this.write(box("moov",mvhd,box("trak",tkhd,mdia)));
    if(fs.writeSync(this.fd,words(this.bytes),0,4,ftyp.length)!==4)throw Error("short mdat patch");
  }
}
