/** Silent, real-time verification. The player runs in a hidden, disposable Chromium context. */
import path from "node:path";
import fs from "node:fs";
import {pathToFileURL} from "node:url";
import {chromium} from "playwright";
import {writeJSON} from "../src/io.js";

export async function playback(file:string){
  const b=await chromium.launch({headless:true,channel:"chromium",args:["--enable-gpu","--allow-file-access-from-files","--mute-audio","--disable-background-timer-throttling","--autoplay-policy=no-user-gesture-required"]});
  try{
    const page=await b.newPage({viewport:{width:640,height:1000}});
    await page.addInitScript("globalThis.__name=(fn)=>fn;");
    page.on("pageerror",e=>console.error(e.message));
    // Avoid the browser's autoplaying movie document. Begin the clock after preroll.
    await page.goto(new URL("../package.json",import.meta.url).href);
    const {strip,...result}=await page.evaluate(async url=>{
      const v=document.createElement("video");
      document.body.replaceChildren(v);
      v.muted=true;v.playbackRate=1;v.preload="auto";
      await new Promise<void>((resolve,reject)=>{
        v.onloadeddata=()=>resolve();v.onerror=()=>reject(Error(v.error?.message));v.src=url;
      });
      const w=v.videoWidth>=v.videoHeight?320:180,h=Math.round(w*v.videoHeight/v.videoWidth);
      v.width=w;v.height=h;
      const canvas=new OffscreenCanvas(w,h),g=canvas.getContext("2d",{willReadFrequently:true})!;
      const strip=document.createElement("canvas");
      strip.width=4*w;strip.height=2*h;
      const view=strip.getContext("2d")!,times:number[]=[];
      const frames:{time:number;presented:number;delta:number;mean:number}[]=[];
      let prev:Uint8ClampedArray|undefined;
      function frame(_:number,m:VideoFrameCallbackMetadata){
        g.drawImage(v,0,0,w,h);
        const rgb=g.getImageData(0,0,w,h).data;
        if(times.length<8&&m.mediaTime>=v.duration*(times.length+.4)/8){
          view.drawImage(canvas,times.length%4*w,Math.floor(times.length/4)*h);
          times.push(m.mediaTime);
        }
        let delta=0,mean=0;
        for(let k=1;k<rgb.length;k+=4){mean+=rgb[k];if(prev)delta+=Math.abs(rgb[k]-prev[k])}
        frames.push({time:m.mediaTime,presented:m.presentedFrames,mean:mean*4/rgb.length,delta:delta*4/rgb.length});
        prev=rgb;
        if(!v.ended)v.requestVideoFrameCallback(frame);
      }
      v.requestVideoFrameCallback(frame);
      const end=new Promise<void>((resolve,reject)=>{
        v.onended=()=>resolve();
        v.onerror=()=>reject(Error(v.error?.message??"Playback failed"));
        setTimeout(()=>reject(Error("Playback timed out")),Math.max(15000,3000*v.duration+5000));
      });
      const start=performance.now();await v.play();await end;
      const q=v.getVideoPlaybackQuality();
      return {duration:v.duration,elapsed:(performance.now()-start)/1000,total:q.totalVideoFrames,dropped:q.droppedVideoFrames,frames,
        times,strip:strip.toDataURL("image/png").split(",")[1]};
    },pathToFileURL(path.resolve(file)).href);
    fs.writeFileSync(file+".playback.png",Buffer.from(strip,"base64"));
    writeJSON(file+".playback.json",result);
    const {frames,...stats}=result;
    console.log({...stats,callbacks:frames.length,largestChanges:frames.sort((a,b)=>b.delta-a.delta).slice(0,3)});
  }finally{await b.close()}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await playback(process.argv[2]);


