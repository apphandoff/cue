/** Silent, real-time verification. The player runs in a hidden, disposable Chromium context. */
import path from "node:path";
import {pathToFileURL} from "node:url";
import {chromium} from "playwright";
import {writeJSON} from "../src/io.js";

export async function playback(file:string){
  const b=await chromium.launch({headless:true,channel:"chromium",args:["--enable-gpu","--allow-file-access-from-files","--mute-audio","--disable-background-timer-throttling","--autoplay-policy=no-user-gesture-required"]});
  try{
    const page=await b.newPage({viewport:{width:640,height:1000}});
    await page.addInitScript("globalThis.__name=(fn)=>fn;");
    page.on("pageerror",e=>console.error(e.message));
    await page.goto(pathToFileURL(path.resolve(file)).href);
    const result=await page.evaluate(async()=>{
      const v=document.querySelector("video")!;
      if(!v)throw Error("Browser cannot open this movie.");
      v.muted=true;v.pause();v.currentTime=0;v.playbackRate=1;
      const canvas=new OffscreenCanvas(144,256),g=canvas.getContext("2d",{willReadFrequently:true})!;
      const frames:{time:number;presented:number;delta:number;mean:number}[]=[];
      let prev:Uint8ClampedArray|undefined;
      function frame(_:number,m:VideoFrameCallbackMetadata){
        g.drawImage(v,0,0,144,256);
        const rgb=g.getImageData(0,0,144,256).data;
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
      return {duration:v.duration,elapsed:(performance.now()-start)/1000,total:q.totalVideoFrames,dropped:q.droppedVideoFrames,frames};
    });
    writeJSON(file+".playback.json",result);
    const {frames,...stats}=result;
    console.log({...stats,callbacks:frames.length,largestChanges:frames.sort((a,b)=>b.delta-a.delta).slice(0,3)});
  }finally{await b.close()}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await playback(process.argv[2]);


