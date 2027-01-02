import {fork} from "node:child_process";
import {randomUUID,createHash} from "node:crypto";
import {mkdirSync,readFileSync,readdirSync,statSync,writeFileSync,unlinkSync} from "node:fs";
import {connect,createServer,type Socket} from "node:net";
import {homedir,tmpdir} from "node:os";
import {join,dirname} from "node:path";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import type {Request,Reply,ExecuteOptions} from "../backend.js";
import {checkAbort} from "../errors.js";

// Short-lived, user-local renderer. Only a render request can cross this
// socket. An idle device holds no graph, project lock or remote credentials.
const file=fileURLToPath(import.meta.url);
function rendezvous(){
  const root=dirname(dirname(file));
  const id=createHash("sha256").update(JSON.stringify([root,process.cwd(),process.execPath,process.env.PATH,
    process.env.CUE_CHROMIUM_PATH,process.env.CUE_ANGLE_BACKEND]));
  // A checkout or shader edit must never reuse an old process.
  for(const name of readdirSync(root,{recursive:true,encoding:"utf8"}))
    if(/\.[jt]s$/.test(name))id.update(name).update(String(statSync(join(root,name)).mtimeMs));
  const dir=join(homedir(),".cache","cue");
  mkdirSync(dir,{recursive:true,mode:0o700});
  return join(dir,id.digest("hex").slice(0,32));
}
function open(address:string){
  return new Promise<Socket>((resolve,reject)=>{
    const socket=connect(address);
    socket.once("error",reject);
    socket.once("connect",()=>resolve(socket));
  });
}
async function acquire(){
  const path=rendezvous();
  try{
    const {address,token}=JSON.parse(readFileSync(path,"utf8"));
    return {socket:await open(address),token};
  }catch{/* expired or first lease */}
  const address=process.platform==="win32"?"\\\\.\\pipe\\cue-"+randomUUID():join(tmpdir(),"cue-"+randomUUID());
  const child=fork(file,[address,path],{execArgv:file.endsWith(".ts")?["--import","tsx"]:[],
    detached:true,windowsHide:true,stdio:["ignore","ignore","ignore","ipc"],env:{...process.env,GROQ_API_KEY:undefined}});
  const token=await new Promise<string>((resolve,reject)=>{
    child.once("error",reject);
    child.once("exit",()=>reject(Error("Could not start the render worker.")));
    child.once("message",resolve);
  });
  child.disconnect();child.unref();
  return {socket:await open(address),token};
}
export async function renderCli(dir:string,request:Request,{signal,onProgress}:ExecuteOptions){
  const {socket,token}=await acquire();
  const stop=()=>socket.destroy();
  signal?.addEventListener("abort",stop,{once:true});
  try{
    checkAbort(signal);
    socket.write(JSON.stringify({dir,request,token})+"\n");
    for await(const line of createInterface({input:socket})){
      const message=JSON.parse(line);
      if(message.reply)return message.reply as Reply;
      onProgress?.(message.event);
    }
    checkAbort(signal);
    throw Error("The render worker closed before returning a result.");
  }finally{signal?.removeEventListener("abort",stop);socket.destroy()}
}

async function serve(address:string,path:string){
  const [{execute},{Gpu}]=await Promise.all([import("../backend.js"),import("./browser.js")]);
  const token=randomUUID(),lease=JSON.stringify({address,token});
  Gpu.idleMs=60000;
  let active=0,timer:NodeJS.Timeout;
  function idle(){
    if(!active)timer=setTimeout(async()=>{
      server.close();
      try{if(readFileSync(path,"utf8")===lease)unlinkSync(path)}catch{}
      await Gpu.shutdown();
    },Gpu.idleMs);
  }
  const server=createServer(socket=>{
    active++;clearTimeout(timer);
    const task=new AbortController();
    socket.on("error",()=>socket.destroy());
    socket.once("close",()=>{task.abort();active--;idle()});
    socket.setTimeout(5000,()=>socket.destroy());
    const lines=createInterface({input:socket});
    lines.once("line",async line=>{
      lines.close();socket.setTimeout(0);
      try{
        const {dir,request,token:provided}=JSON.parse(line);
        if(provided!==token||typeof dir!=="string"||request?.op!=="render")return socket.destroy();
        const reply=await execute(dir,request,{signal:task.signal,
          onProgress:event=>socket.write(JSON.stringify({event})+"\n")});
        socket.end(JSON.stringify({reply})+"\n");
      }catch{socket.destroy()}
    });
  });
  server.listen(address,()=>{
    writeFileSync(path,lease,{mode:0o600});
    idle();
    process.send?.(token);
  });
}
if(process.argv[1]===file&&process.send)await serve(process.argv[2],process.argv[3]);
