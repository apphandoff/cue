// Chromium-side decoder. A GPU VideoFrame lives only through its last use.
// Backpressure is tied to actual display requests, not just decodeQueueSize
// (the hardware decoder can accept many more packets than it has surfaces).
import type {DecodeJob} from "./types.js";

export interface Picture {
  image: VideoFrame|ImageBitmap;
  rotation:number;
}
class Decoder {
  private hw?:VideoDecoder;
  private bytes?:Uint8Array;
  private error?:Error;
  private buffer=new Map<number,Picture>();
  private wait?:()=>void;
  private seen=new Set<number>();
  private needed=new Set<number>();
  private next=0;
  private flushed=false;
  private reader?:ReadableStreamDefaultReader<Uint8Array>;
  private remain=new Uint8Array(0) as Uint8Array;
  private rawIndex=0;
  private samples:number[];
  private offset=0;
  private high=0;
  private cropRotation=0;
  private closing=false;
  private releaseAt=new Map<number,number>();
  private detached?:OffscreenCanvas;
  private present=0;
  mode="raw";
  constructor(private job:DecodeJob){
    for(const use of job.uses){
      this.needed.add(use.index);
      this.releaseAt.set(use.index,Math.max(this.releaseAt.get(use.index)??0,use.last));
    }
    this.samples=[...this.needed].sort((a,b)=>a-b);
  }
  private wake(){this.wait?.();this.wait=undefined;}
  async open(){
    const j=this.job,c=j.config;
    if(c&&typeof VideoDecoder!=="undefined"&&j.units[0]?.key){
      const config:VideoDecoderConfig={codec:c.codec,codedWidth:c.width,codedHeight:c.height,
        description:Uint8Array.from(atob(c.description),s=>s.charCodeAt(0)),hardwareAcceleration:"prefer-hardware"};
      if((await VideoDecoder.isConfigSupported(config)).supported){
        const size=Math.max(...j.units.map(u=>u.offset+u.size));
        const response=await fetch(j.url,{headers:{Range:`bytes=${j.offset}-${j.offset+size-1}`}});
        if(response.status!==206)throw new Error("missing video byte range");
        this.bytes=new Uint8Array(await response.arrayBuffer());
        if(this.bytes.length!==size)throw new Error("incomplete video byte range");
        const times=new Map(j.units.map(u=>[u.pts,u.index]));
        this.cropRotation=c.rotation;
        this.hw=new VideoDecoder({
          output:f=>{
            const i=times.get(f.timestamp);
            if(i===undefined||!this.needed.has(i)||this.closing){f.close();return;}
            this.retain(i,f);
            this.wake();
          },
          error:e=>{this.error=e;this.wake();}
        });
        this.hw.configure(config);
        this.mode="webcodecs";
        this.fill(j.first);
        return;
      }
    }
    // Open software pipes on demand so later shots do not occupy HTTP connections.
  }
  private async openRaw(){
    this.mode="raw";
    this.cropRotation=0;
    const response=await fetch(this.job.raw);
    if(!response.ok||!response.body)throw new Error("could not start FFmpeg source stream");
    this.reader=response.body.getReader();
    this.rawIndex=0;
  }
  private retain(i:number,frame:VideoFrame){
    if(this.seen.has(i)||this.closing||(this.releaseAt.get(i)??-1)<this.present){frame.close();return;}
    this.seen.add(i);
    this.buffer.set(i,{image:frame,rotation:this.cropRotation});
    // With reverse, loop and delayed clone sources release the decoder
    // surface early. Avoid starving NVDEC while retaining the exact pixels.
    if(this.hw&&((this.releaseAt.get(i)??0)>this.present+12||this.buffer.size>9)){
      const max=Math.max(this.job.width,this.job.height);
      const scale=Math.min(1,max/Math.max(frame.displayWidth,frame.displayHeight));
      const width=Math.round(frame.displayWidth*scale),height=Math.round(frame.displayHeight*scale);
      const cv=this.detached??=new OffscreenCanvas(width,height);
      const g=cv.getContext("2d")!;
      g.clearRect(0,0,width,height);
      g.drawImage(frame,0,0,width,height);
      this.buffer.set(i,{image:cv.transferToImageBitmap(),rotation:this.cropRotation});
      frame.close();
    }
  }
  private async rawUntil(index:number){
    if(!this.reader)await this.openRaw();
    const {width,height,format}=this.job;
    while(this.rawIndex<this.samples.length&&this.samples[this.rawIndex]<=index){
      const buf=new Uint8Array(width*height*(format==="I420"?1.5:4));
      for(let at=0;at<buf.length;){
        if(!this.remain.length){
          const r=await this.reader!.read();
          if(r.done)throw new Error(`FFmpeg ended before source frame ${this.samples[this.rawIndex]}`);
          this.remain=r.value;
        }
        const n=Math.min(buf.length-at,this.remain.length);
        buf.set(this.remain.subarray(0,n),at);
        this.remain=this.remain.subarray(n);
        at+=n;
      }
      const i=this.samples[this.rawIndex++];
      const init:VideoFrameBufferInit & {transfer:ArrayBuffer[]}={format,codedWidth:width,codedHeight:height,
        colorSpace:format==="I420"?{primaries:"bt709",matrix:"bt709",transfer:"bt709",fullRange:false}:undefined,
        transfer:[buf.buffer],timestamp:i};
      if(this.needed.has(i))this.retain(i,new VideoFrame(buf,init));
    }
  }
  private fill(index:number){
    if(!this.hw||this.error||this.flushed)return;
    const j=this.job;
    const target=Math.max(this.high,index+4);
    this.high=target;
    // Feed all pre-trim dependencies, then only a few frames of look-ahead.
    while(this.next<j.units.length){
      const u=j.units[this.next];
      if(u.index>=0&&u.index>target&&this.next>this.offset+5)break;
      this.hw.decode(new EncodedVideoChunk({type:u.key?"key":"delta",timestamp:u.pts,
        data:this.bytes!.subarray(u.offset,u.offset+u.size)}));
      this.next++;
    }
    if(this.next===j.units.length){
      this.flushed=true;
      this.hw.flush().catch(e=>{this.error=e;}).finally(()=>{this.ended=true;this.wake();});
    }
  }
  private ended=false;
  async get(index:number){
    if(this.hw&&!this.error){
      this.fill(index);
      while(!this.buffer.has(index)&&!this.error&&!this.ended){
        if(this.hw.decodeQueueSize<2&&!this.flushed){
          this.offset=this.next;
          this.fill(this.high);
        }
        if(!this.buffer.has(index)&&!this.error&&!this.ended){
          const hw=this.hw;
          await new Promise<void>(resolve=>{
            const timer=setTimeout(()=>{this.error=new Error("decoder surface timeout at "+index);this.wake();},3000);
            this.wait=()=>{clearTimeout(timer);resolve();};
            if(!this.flushed&&hw.decodeQueueSize)hw.addEventListener("dequeue",()=>this.wake(),{once:true});
          });
        }
      }
      if(!this.buffer.has(index)&&!this.error)this.error=new Error("missing decoded frame "+index);
    }
    if(this.error&&this.hw){
      console.warn("using FFmpeg decoder: "+this.error.message);
      if(this.hw.state!=="closed")this.hw.close();
      this.hw=undefined;
      await this.openRaw();
    }
    if(!this.hw&&!this.buffer.has(index))await this.rawUntil(index);
    const value=this.buffer.get(index);
    if(!value)throw new Error(`no source sample ${index}`);
    return value;
  }
  advance(i:number){
    this.present=i+1;
    for(const [k,v] of this.buffer)if(this.releaseAt.get(k)!<=i){
      v.image.close();this.buffer.delete(k);
    }
    if(!this.closing&&this.releaseAt.size&&i>=this.lastUse)this.close();
  }
  private get lastUse(){return Math.max(...this.releaseAt.values());}
  close(){
    this.closing=true;
    if(this.hw&&this.hw.state!=="closed")this.hw.close();
    this.bytes=undefined;
    this.reader?.cancel().catch(()=>{});
    for(const f of this.buffer.values())f.image.close();
    this.buffer.clear();
  }
}

export class DecodeBatch {
  private decoders:Decoder[]=[];
  private urls=new Map<string,{decoder:Decoder;index:number}>();
  constructor(jobs:DecodeJob[]){
    for(const j of jobs){
      const decoder=new Decoder(j);
      this.decoders.push(decoder);
      for(const use of j.uses)this.urls.set(use.url,{decoder,index:use.index});
    }
  }
  async open(){await Promise.all(this.decoders.map(d=>d.open()));}
  async picture(url:string){
    const item=this.urls.get(url);
    if(!item)throw new Error("no decoder for "+url);
    return item.decoder.get(item.index);
  }
  advance(index:number){for(const d of this.decoders)d.advance(index);}
  stats(){return {video_decoders:this.decoders.length,webcodecs:this.decoders.filter(d=>d.mode==="webcodecs").length};}
  close(){for(const d of this.decoders)d.close();}
}
