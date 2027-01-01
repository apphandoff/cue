/** Silent, real-time verification. The player runs in a hidden, disposable Chromium context. */
import path from "node:path";
import fs from "node:fs";
import {execFileSync} from "node:child_process";
import {pathToFileURL} from "node:url";
import {chromium} from "playwright";
import {fileDigest,writeJSON} from "../src/io.js";

export async function playback(file:string,remeasure=true):Promise<void>{
  const digest=await fileDigest(file);
  const probe=JSON.parse(execFileSync("ffprobe",["-v","error","-select_streams","v:0",
    "-show_entries","frame=pts:stream=time_base","-of","json",file],{encoding:"utf8",windowsHide:true}));
  const [num,den]=probe.streams[0].time_base.split("/").map(Number);
  const pts:number[]=probe.frames.map(({pts}:{pts:number})=>pts*num/den);
  // Use Chromium's software display clock in the headless player. A physical
  // display going idle can otherwise throttle the hidden compositor below the
  // movie frame rate. This does not change the WebGL renderer or the file.
  // A 60 Hz software display can coalesce callbacks at 50 fps. Give the
  // compositor headroom while preserving the video clock and all PTS checks.
  const fast=pts.length>1&&pts[1]-pts[0]<1/40;
  const flags=fast?["--disable-frame-rate-limit","--disable-gpu-vsync"]:[];
  const b=await chromium.launch({headless:true,channel:"chromium",args:[...flags,"--disable-gpu","--allow-file-access-from-files","--mute-audio","--disable-background-timer-throttling","--autoplay-policy=no-user-gesture-required"]});
  try{
    const page=await b.newPage({viewport:fast?{width:360,height:320}:{width:640,height:1000}});
    await page.addInitScript("globalThis.__name=(fn)=>fn;");
    page.on("pageerror",e=>console.error(e.message));
    // Avoid the browser's autoplaying movie document. Begin the clock after preroll.
    await page.goto(new URL("../package.json",import.meta.url).href);
    const {strip,...result}=await page.evaluate(async ({url,fast})=>{
      const v=document.createElement("video");
      document.body.replaceChildren(v);
      v.muted=true;v.playbackRate=1;v.preload="auto";
      // The paused poster frame is already a presentation. Subscribe before assigning src.
      const first=await new Promise<VideoFrameCallbackMetadata>((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error("Playback preroll timed out")),15000);
        v.onerror=()=>reject(Error(v.error?.message??"Playback failed"));
        v.requestVideoFrameCallback((_,m)=>{clearTimeout(timer);resolve(m)});
        v.src=url;
      });
      if(!Number.isFinite(v.duration)||v.duration<=0)throw Error("Invalid playback duration");
      const w=v.videoWidth>=v.videoHeight?(fast?240:320):180,h=Math.round(w*v.videoHeight/v.videoWidth);
      v.width=w;v.height=h;
      const canvas=new OffscreenCanvas(w,h),g=canvas.getContext("2d")!;
      const read=new OffscreenCanvas(w,h).getContext("2d",{willReadFrequently:true})!;
      const frames:{time:number;presented:number;displayMs:number;delta:number;mean:number}[]=[];
      const images:ImageBitmap[]=[];
      let callback=0;
      function frame(_:number,m:VideoFrameCallbackMetadata){
        callback=v.requestVideoFrameCallback(frame);
        g.drawImage(v,0,0,w,h);
        images.push(canvas.transferToImageBitmap());
        frames.push({time:m.mediaTime,presented:m.presentedFrames,displayMs:m.expectedDisplayTime,mean:0,delta:0});
      }
      frame(0,first);
      // Finish initializing the graphics pipeline before starting the media clock.
      read.drawImage(images[0],0,0);
      read.getImageData(0,0,w,h);
      // Software decode may deliver a poster at HAVE_METADATA, before there
      // is enough buffered media to start a timed local playback.
      if(v.readyState<v.HAVE_ENOUGH_DATA)await new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error("Playback buffering timed out")),15000);
        v.oncanplaythrough=()=>{clearTimeout(timer);resolve()};
        v.onerror=()=>{clearTimeout(timer);reject(Error(v.error?.message??"Playback failed"))};
      });
      await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
      let waits=0,pauses=0;
      v.onwaiting=()=>waits++;
      v.onpause=()=>{if(!v.ended)pauses++};
      const end=new Promise<void>((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error("Playback timed out")),v.duration*1000+5000);
        v.onended=()=>{clearTimeout(timer);resolve()};
        v.onerror=()=>reject(Error(v.error?.message??"Playback failed"));
      });
      if(fast){
        const ready=performance.now()+250;
        while(performance.now()<ready)await new Promise(requestAnimationFrame);
      }
      const start=performance.now();
      await Promise.all([v.play(),end]);
      const elapsed=(performance.now()-start)/1000,q=v.getVideoPlaybackQuality();
      // A partial last frame can be presented just before ended, with its callback
      // still pending on the next display refresh. Do not charge this to playback.
      if(frames.length<q.totalVideoFrames)await new Promise(resolve=>setTimeout(resolve,100));
      v.cancelVideoFrameCallback(callback);
      // Preserve the negative first timestamp of the paused preroll.
      for(const f of frames)f.displayMs-=start;

      // Read the captured presentations only after playback. A synchronous pixel
      // read inside the callback can block the compositor for longer than one frame.
      const strip=document.createElement("canvas");
      strip.width=4*w;strip.height=2*h;
      const view=strip.getContext("2d")!,times:number[]=[];
      let prev:Uint8ClampedArray|undefined;
      for(const [i,m] of frames.entries()){
        read.drawImage(images[i],0,0);
        images[i].close();
        const rgb=read.getImageData(0,0,w,h).data;
        if(times.length<8&&m.time>=v.duration*(times.length+.4)/8){
          view.drawImage(read.canvas,times.length%4*w,Math.floor(times.length/4)*h);
          times.push(m.time);
        }
        let delta=0,mean=0;
        for(let k=1;k<rgb.length;k+=4){mean+=rgb[k];if(prev)delta+=Math.abs(rgb[k]-prev[k])}
        m.mean=mean*4/rgb.length;m.delta=delta*4/rgb.length;
        prev=rgb;
      }
      return {duration:v.duration,elapsed,total:q.totalVideoFrames,dropped:q.droppedVideoFrames,waits,pauses,
        muted:v.muted,rate:v.playbackRate,display:"software",frames,times,strip:strip.toDataURL("image/png").split(",")[1]};
    },{url:pathToFileURL(path.resolve(file)).href,fast}).catch(error=>{
      writeJSON(file+".playback.json",{ok:false,error:String(error)});
      throw error;
    });
    fs.writeFileSync(file+".playback.png",Buffer.from(strip,"base64"));
    const {frames,...stats}=result;
    const {duration,elapsed,total,dropped,waits,pauses,muted,rate}=stats;
    // Distinguish a missing/wrong presentation from a slow host refresh.
    // The paused first presentation has no scheduled playback interval.
    const intervals=frames.slice(2).map((f,i)=>({frame:i+2,time:f.time,
      displayMs:f.displayMs-frames[i+1].displayMs,mediaMs:1000*(f.time-frames[i+1].time)}));
    const clock={
      probed:pts.length,
      maxPtsErrorUs:frames.length===pts.length
        ?frames.reduce((err,f,i)=>Math.max(err,1e6*Math.abs(f.time-pts[i])),0):null,
      longestDisplayMs:intervals.reduce((m,s)=>Math.max(m,s.displayMs),0),
      longIntervals:intervals.filter(s=>s.displayMs>s.mediaMs*1.5+1)
    };
    // Allow for browser startup and the ended event (about 40-55 ms locally).
    const complete=muted&&rate===1&&!waits&&!pauses&&!dropped&&Math.abs(elapsed-duration)<=0.2&&
      digest===await fileDigest(file)&&total===pts.length&&total>0;
    // Chromium may present two frames between JS callbacks. Only repeat the
    // measurement if the compositor presented every frame and all observed
    // timestamps match. Require a complete, uninterrupted run on the same file.
    if(fast&&remeasure&&complete&&frames.length<total&&frames.at(-1)?.presented===total&&
      frames.every(f=>Math.abs(f.time-pts[f.presented-1])<=1e-6)){
      console.warn("Coalesced video callbacks, measuring playback once more.",{callbacks:frames.length,total});
      writeJSON(file+".coalesced.json",{...result,digest,clock,ok:false});
      await b.close();
      return playback(file,false);
    }
    const ok=complete&&clock.maxPtsErrorUs!==null&&clock.maxPtsErrorUs<=1&&
      frames.length===total&&frames.every((f,i)=>f.presented===i+1&&(!i||frames[i-1].time<f.time));
    writeJSON(file+".playback.json",{...result,digest,clock,ok});
    console.log({...stats,clock,ok,callbacks:frames.length,largestChanges:frames.sort((a,b)=>b.delta-a.delta).slice(0,3)});
    if(!ok)throw Error("Incomplete or non-real-time playback. See "+file+".playback.json");
  }finally{if(b.isConnected())await b.close()}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await playback(process.argv[2]);
