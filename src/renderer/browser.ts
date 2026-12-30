import http from "node:http";
import {once} from "node:events";
import {randomUUID} from "node:crypto";
import {basename} from "node:path";
import {fileURLToPath} from "node:url";
import type {Browser} from "playwright";
import {WebSocketServer,type WebSocket} from "ws";
import {build} from "esbuild";
import {checkAbort,fail,CueError} from "../errors.js";
import type {DeviceInfo,GpuCommand,Mesh,FramePlan} from "./plan.js";
import type {Picture} from "../media/decode.js";

let scripts:Promise<Map<string,string>>|undefined;
function bundle(){
  const entries=["device","packet"].map(k=>fileURLToPath(new URL("./"+k+".ts",import.meta.url)));
  return scripts??=build({entryPoints:entries,outdir:".",bundle:true,write:false,target:"es2022",
    platform:"browser",format:"iife"}).then(b=>new Map(b.outputFiles.map(f=>[basename(f.path),f.text])));
}
function deferred<T>(){
  let resolve!:(v:T)=>void,reject!:(e:Error)=>void;
  const promise=new Promise<T>((r,j)=>{resolve=r;reject=j});
  return {resolve,reject,promise};
}
export class Gpu {
  private server?:http.Server;
  private ws?:WebSocketServer;
  private sendTo?:WebSocket;
  private browser?:Browser;
  private init=deferred<DeviceInfo>();
  private serial=0;
  private pending=new Map<number,ReturnType<typeof deferred<Buffer>>>();
  private error?:Error;
  private closed=false;
  private abort=()=>this.stop(new CueError({code:"cancelled",message:"Rendering cancelled.",severity:"error"},130));
  private constructor(private signal?:AbortSignal){this.init.promise.catch(()=>{})}
  info!:DeviceInfo;
  static async open(signal?:AbortSignal){
    checkAbort(signal);
    const instance=new Gpu(signal);
    try{
      await instance.start();return instance;
    }catch(e){
      await instance.close();checkAbort(signal);
      fail("device_unavailable","Headless WebGL2 could not start.",{observed:(e as Error).message,repair:"Check the Chromium installation and support for floating-point framebuffers."},3);
    }
  }
  private stop(error:Error){
    if(this.closed||this.error)return;
    this.error=error;this.init.reject(error);
    for(const request of this.pending.values())request.reject(error);
    this.pending.clear();
  }
  private async start(){
    const [source,{chromium}]=await Promise.all([bundle(),import("playwright")]);
    const token="/"+randomUUID();
    this.server=http.createServer((req,res)=>{
      if(req.url===token+"/packet.js"){
        res.writeHead(200,{"content-type":"text/javascript","cache-control":"no-store"});
        res.end(source.get("packet.js"));return;
      }
      if(req.url!==token){res.writeHead(404);res.end();return}
      res.writeHead(200,{"content-type":"text/html","cache-control":"no-store","referrer-policy":"no-referrer"});
      res.end("<!doctype html><script>"+source.get("device.js")+"</script>");
    });
    this.server.listen(0,"127.0.0.1");
    await once(this.server,"listening");
    const address=this.server.address() as {port:number};
    const origin="http://127.0.0.1:"+address.port;
    this.ws=new WebSocketServer({server:this.server,path:token,perMessageDeflate:false,maxPayload:512*1024*1024,
      verifyClient:(info:{origin:string})=>info.origin===origin&&!this.sendTo});
    this.ws.on("connection",ws=>{
      this.sendTo=ws;
      ws.on("message",(data,binary)=>{
        if(binary){
          const packet=data as Buffer;
          const serial=packet.length>=4?packet.readUInt32BE(0):-1;
          const task=this.pending.get(serial);
          if(!task){this.stop(Error("Unrequested picture packet"));return}
          this.pending.delete(serial);
          task.resolve(packet.subarray(4));
          return;
        }
        const msg=JSON.parse(data.toString());
        if(msg.error)this.stop(Error(msg.error));else this.init.resolve(msg);
      });
      ws.on("error",e=>this.stop(e));
      ws.on("close",()=>this.stop(Error("GPU transport closed")));
    });
    const exe=process.env.CUE_CHROMIUM_PATH;
    const angle=process.env.CUE_ANGLE_BACKEND??(process.platform==="win32"?"d3d11":undefined);
    this.browser=await chromium.launch({headless:true,executablePath:exe,channel:exe?undefined:"chromium",
      args:["--enable-gpu","--ignore-gpu-blocklist","--force_high_performance_gpu","--disable-renderer-backgrounding",
        "--disable-background-timer-throttling","--disable-gpu-vsync",...(angle?["--use-angle="+angle]:[])]});
    this.browser.once("disconnected",()=>this.stop(Error("Rendering process disconnected")));
    this.signal?.addEventListener("abort",this.abort,{once:true});
    checkAbort(this.signal);
    const timeout=setTimeout(()=>this.stop(Error("WebGL initialization timed out")),30000);
    try{
      // A managed Page enables Network events, duplicating every source and
      // picture as base64 over the debugging pipe. Only launch the target.
      // The private device socket owns readiness, errors and disconnection.
      const control=await this.browser.newBrowserCDPSession();
      try{await control.send("Target.createTarget",{url:origin+token})}
      finally{await control.detach()}
      this.info=await this.init.promise;
    }finally{clearTimeout(timeout)}
  }
  private send(cmd:GpuCommand,raw?:Buffer){
    checkAbort(this.signal);
    if(this.error)throw this.error;
    if(!this.sendTo||this.sendTo.readyState!==1)throw Error("GPU connection unavailable");
    this.sendTo.send(JSON.stringify(cmd));
    if(raw)this.sendTo.send(raw,{binary:true});
  }
  source({plane,data}:Picture){this.send({op:"source",plane},data)}
  mesh(key:string,{positions,normals}:Mesh){
    const bytes=(a:Float32Array)=>Buffer.from(a.buffer,a.byteOffset,a.byteLength);
    this.send({op:"mesh",key,vertices:positions.length/3},Buffer.concat([bytes(positions),bytes(normals)]));
  }
  release(sources:string[],meshes:string[]){if(sources.length||meshes.length)this.send({op:"release",sources,meshes})}
  draw(plan:FramePlan,transfer:"srgb"|"bt709"){
    const serial=this.serial++;
    const task=deferred<Buffer>();
    this.send({op:"frame",serial,plan,transfer});
    this.pending.set(serial,task);
    const timeout=setTimeout(()=>this.stop(Error("GPU readback timed out")),90000);
    const packet=task.promise.finally(()=>clearTimeout(timeout));
    // A sibling may fail before the consumer reaches this slot in draw order.
    packet.catch(()=>{});
    return packet;
  }
  async close(){
    if(this.closed)return;
    this.stop(Error("Rendering device closed"));
    this.closed=true;
    this.signal?.removeEventListener("abort",this.abort);
    this.sendTo?.terminate();this.ws?.close();
    this.server?.closeAllConnections();this.server?.close();
    await this.browser?.close();
  }
}

