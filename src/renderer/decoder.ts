// Chromium-side decoder. A GPU VideoFrame lives only through its last use.
// Backpressure is tied to actual display requests, not just decodeQueueSize
// (the hardware decoder can accept many more packets than it has surfaces).
import type {DecodeJob} from "./types.js";

export interface Picture {
  crop?:DecodeJob["crop"];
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
  private next=0;
  private flushed=false;
  private reader?:ReadableStreamDefaultReader<Uint8Array>;
  private reading?:Promise<void>;
  private controller=new AbortController();
  private remain=new Uint8Array(0) as Uint8Array;
  private rawIndex=0;
  private samples:number[];
  private offset=0;
  private high=0;
  private cropRotation=0;
  private closing=false;
  private releaseAt=new Map<number,number>();
  private demand=new Map<number,number>();
  private detachedSamples=new Set<number>();
  private detached?:OffscreenCanvas;
  private present=0;
  readonly firstUse=Infinity;
  private readonly lastUse=-Infinity;
  mode="raw";
  constructor(private job:DecodeJob){
    const starts=new Map<number,number>();
    for(const use of job.uses){
      this.firstUse=Math.min(this.firstUse,use.first);
      this.lastUse=Math.max(this.lastUse,use.last);
      starts.set(use.index,Math.min(use.first,starts.get(use.index)??Infinity));
      this.demand.set(use.first,Math.max(use.index,this.demand.get(use.first)??0));
      this.releaseAt.set(use.index,Math.max(this.releaseAt.get(use.index)??0,use.last));
    }
    this.samples=[...starts.keys()].sort((a,b)=>a-b);
    // The decision to release a decoder surface must never depend on how
    // quickly the hardware happens to emit callbacks. Identify reverse
    // playback, long freezes and echoes from the sample schedule alone.
    let latest=Infinity;
    for(let i=this.samples.length-1;i>=0;i--){
      const index=this.samples[i];
      latest=Math.min(latest,starts.get(index)!);
      if(this.releaseAt.get(index)!-latest>8)this.detachedSamples.add(index);
    }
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
            if(i===undefined||!this.releaseAt.has(i)||this.closing){f.close();return;}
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
    const response=await fetch(this.job.raw,{signal:this.controller.signal});
    if(!response.ok||!response.body)throw new Error("could not start FFmpeg source stream");
    this.reader=response.body.getReader();
    this.rawIndex=0;
  }
  private retain(i:number,frame:VideoFrame){
    if(this.seen.has(i)||this.closing||(this.releaseAt.get(i)??-1)<this.present){frame.close();return;}
    this.seen.add(i);
    this.buffer.set(i,{image:frame,rotation:this.cropRotation,crop:this.hw?undefined:this.job.crop});
    // With reverse, loop and delayed clone sources release the decoder
    // surface early. Avoid starving NVDEC while retaining the exact pixels.
    if(this.hw&&this.detachedSamples.has(i)){
      const width=frame.displayWidth,height=frame.displayHeight;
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
      this.retain(i,new VideoFrame(buf,init));
    }
  }
  get hardwareCandidate(){return !!this.job.config;}
  // Read a bounded window independently of painting and video encoder waits.
  // One reader per lane also handles ping-pong and delayed-echo requests.
  prefetch(){
    if(this.hw||this.closing||this.reading||this.error||this.rawIndex>=this.samples.length)return;
    const target=this.samples[Math.min(this.rawIndex+2,this.samples.length-1)];
    this.reading=this.rawUntil(target).catch(e=>{this.error=e;}).finally(()=>{this.reading=undefined;});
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
      this.error=undefined;
      this.mode="raw";
    }
    while(!this.hw&&!this.buffer.has(index)&&!this.error){
      this.prefetch();
      if(!this.reading)break;
      await this.reading;
    }
    if(this.error)throw this.error;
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
    else if(this.hw&&!this.closing&&this.buffer.size<8){
      const next=this.demand.get(this.present);
      if(next!==undefined)this.fill(next);
    }
    else if(!this.hw&&i>=this.firstUse&&this.buffer.size<=2)this.prefetch();
  }
  close(){
    this.closing=true;
    this.controller.abort();
    if(this.hw&&this.hw.state!=="closed")this.hw.close();
    this.bytes=undefined;
    this.reader?.cancel().catch(()=>{});
    for(const f of this.buffer.values())f.image.close();
    this.buffer.clear();
  }
}

export class DecodeBatch {
  private wait={hw_wait:0,raw_wait:0};
  private decoders:Decoder[]=[];
  private urls=new Map<string,{decoder:Decoder;index:number}>();
  constructor(jobs:DecodeJob[]){
    for(const j of jobs){
      const decoder=new Decoder(j);
      this.decoders.push(decoder);
      for(const use of j.uses)this.urls.set(use.url,{decoder,index:use.index});
    }
  }
  async open(){
    for(const d of this.decoders.filter(d=>!d.hardwareCandidate).sort((a,b)=>a.firstUse-b.firstUse).slice(0,2))d.prefetch();
    await Promise.all(this.decoders.map(d=>d.open()));
  }
  /** Resolve a presentation instant. Independent sources may overlap, but
   * a single decoder has exactly one waiter and only one reader on its pipe.
   * Multiple references to one sample all receive the same VideoFrame. */
  async pictures(requests:{url:string;apply:(picture:Picture)=>void}[]){
    const groups=new Map<Decoder,Map<number,((pic:Picture)=>void)[]>>();
    for(const {url,apply} of requests){
      const item=this.urls.get(url);
      if(!item)throw new Error("no decoder for "+url);
      const {decoder,index}=item;
      let jobs=groups.get(decoder);
      if(!jobs)groups.set(decoder,jobs=new Map());
      let refs=jobs.get(index);
      if(!refs)jobs.set(index,refs=[]);
      refs.push(apply);
    }
    await Promise.all([...groups].map(async([decoder,jobs])=>{
      const start=performance.now();
      for(const [index,refs] of jobs){
        const pic=await decoder.get(index);
        for(const apply of refs)apply(pic);
      }
      // Accumulated per-source wait time. Parallel waits can overlap.
      this.wait[decoder.mode==="raw"?"raw_wait":"hw_wait"]+=performance.now()-start;
    }));
  }
  advance(index:number){for(const d of this.decoders)d.advance(index);}
  stats(){return {...this.wait,video_decoders:this.decoders.length,webcodecs:this.decoders.filter(d=>d.mode==="webcodecs").length};}
  close(){for(const d of this.decoders)d.close();}
}
