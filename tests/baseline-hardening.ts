/** Run from the repository root with node --env-file=.env --import tsx tests/baseline-hardening.ts.
 * Deliberately separate from unit tests: real Groq speech, pinned local models,
 * 300 source frames, two profiled exports and five 2s stress cases. */
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {cpSync,existsSync,mkdirSync,mkdtempSync,writeFileSync} from "node:fs";
import {resolve,join,basename} from "node:path";
import {execute,type Request} from "../src/backend.js";
import {readProject} from "../src/project.js";
import {Gpu} from "../src/renderer/browser.js";
import {visionTask} from "../src/observations.js";
import {Session} from "../src/evaluation.js";
import {prepareVision} from "../src/vision/index.js";
import sharp from "sharp";
import {auditMovie} from "../src/delivery/index.js";
import {profileAuthor} from "./baseline-author.js";
import {profileRender,beforeRender} from "./baseline-render.js";
import {playback} from "./playback.js";

const root=resolve("scratch/baseline_audit");
mkdirSync(root,{recursive:true});
const before={
  revision:"87062d6",cold:104355,cached:4728,matte:33633,face:37148,depth:31116,
  render:beforeRender,author:{coldMs:172.017,warmMs:52.68,applyMs:175.22,patchMs:103.20},
  cli:{file:true,rawStdin:false,silentMetricPatches:2},
  visual:{drift3s:22.5009,drift10s:30.4694,scaleError:13.1894,alphaDark:545,darkWall:5517,flatDark:4,
    heldOut:.161962,jitter:.378929,near:60,far:60,lightDelta95:1.85853}
};
const size:[number,number]=[1080,1920],fps:[number,number]=[30,1];
const full:[string,string]=["0s","10s"],range:[string,string]=["0s","2s"];
const source=`talk = footage("portrait",src=[0s,10s],gain=-6)
person = isolate_subject(talk,ref=talk.start)
face = track_person(talk,part="head",ref=talk.start)
room = reconstruct(talk,ref=talk.start,subject=person)`;

async function call(dir:string,req:Request){
  const start=performance.now(),r=await execute(dir,req);
  const ms=Math.round(performance.now()-start);
  console.log(basename(dir),req.op,ms,r.state);
  assert(r.ok,JSON.stringify(r.diagnostics));
  return {ms,rev:r.rev!,result:r.result as Record<string,any>};
}
async function benchmark(dir:string,targets:string[]){
  await call(dir,{op:"create",format:{size,range:full,fps},assets:{portrait:{path:"_test/sample video to edit (3).mp4"}}});
  await call(dir,{op:"apply",base:0,source});
  const req:Request={op:"prepare",base:1,range:full,targets,
    ...targets.includes("speech:talk")?{allowRemote:["speech"],language:"en"}:{}};
  const first=await call(dir,req),again=await call(dir,{...req,base:first.rev});
  for(const [run,hit] of [[first,false],[again,true]] as const){
    assert.deepEqual(run.result.tasks.map((t:{target:string})=>t.target),targets);
    for(const task of run.result.tasks){
      assert.equal(task.cached,hit);
      assert.deepEqual(task.gaps,[]);
    }
  }
  assert.equal(again.rev,first.rev);
  return {cold:first.ms,cached:again.ms};
}

const motion=(id:string,target:string,a:number|number[],b:number|number[])=>({id,target,ease:"linear",keys:[{at:"0s",value:a},{at:"59f",value:b}]});
const effect={target:"talk",scene:"room"};
const cases:[
  string,NonNullable<Request['add']>
][]=[
 ["clean",[]],
 ["01_behind_hair_1080p",[460,1030].map((y,i)=>({type:"text",id:"ink"+i,text:"HH",position:[540,y],size:690,fill:"#ffffff",behind:"person"}))],
 ["02_depth_crossing_1080p",[
  {type:"group",mode:"unbound",id:"stage",at_depth:{track:"face",scene:"room"},depth_occlusion:{subject:"person",scene:"room",band:.035},until:"2s"},
  {type:"shape",geometry:"rect",id:"dots",parent:"stage",size:[.073,.065],rotation:{each:{a:0,b:0,c:0,d:0,e:0,f:0,g:0,h:0}},fill:"#00ff00"},
  {type:"distribute_collection",id:"orbit",items:"dots",rule:"orbit",center:[0,0,0],rx:.202,ry:.069,rz:.28,facing:"camera",phase:0},
  motion("spin","orbit.phase",0,180)]],
 ["03_world_light_1080p",[{...effect,id:"lamp",type:"world_light",pos:[-.3,-.15,.5],color:"#ffb97c",reach:.4,power:.55,softness:.08,shadows:"visible"},motion("move","lamp.pos",[-.35,-.15,.5],[.35,-.15,.5])]],
 ["04_depth_blur_1080p",[{...effect,id:"lens",type:"depth_blur",gain:50,limit:32,focus:1.43},motion("pull","lens.focus",1.43,3.8)]]
];
async function stress(project:string){
  const times:Record<string,number>={};
  const exports:string[]=[];
  const rev=readProject(project).rev;
  async function movie(dir:string,rev:number,name:string){
    // Preserve exact, synchronized references for the seam tests. The
    // files opened by the user and the player use ordinary delivery.
    if(!name.startsWith("05_")){
      const out=join(project,name+".mp4");
      const witness=await call(dir,{op:"render",kind:"mp4",range,out,rev,lossless:true,verify:true});
      assert.equal(witness.result.audit.video.maxDriftTicks,0);
      if(name==="clean")return;
    }
    const out=join(root,name+".mp4");
    const {ms,result}=await call(dir,{op:"render",kind:"mp4",range,out,rev});
    assert.equal(result.frames,60);
    assert.equal(result.audit,undefined);
    assert.equal(result.reused,0);
    const audit=await auditMovie(out,{size,fps,frames:60,duration:[2,1],samples:result.samples,audio:result.audio?.path});
    assert.equal(audit.video.maxDriftTicks,0);
    times[name]=ms;
    exports.push(out);
  }
  try{
    for(const [name,add] of cases){
      // All cases use exactly the same prepared observations at revision 2.
      const dir=join(project,name);
      for(const key of ["HEAD","revisions","blobs","vision"])
        cpSync(join(project,key),join(dir,key),{recursive:true});
      const next=add.length?(await call(dir,{op:"apply",base:rev,add})).rev:rev;
      await movie(dir,next,name);
    }
    const dir=join(project,"roof");
    await call(dir,{op:"create",format:{size,fps,range},assets:{raw:{path:"_test/sample video to edit (1).mp4"}}});
    const corners=[[324,93],[427,91],[392,132],[320,137]].map(([x,y])=>[x/960,y/540]);
    await call(dir,{op:"apply",base:0,add:[
      {id:"shot",type:"video",asset:"raw",src:range,audio:false,width:1920*16/9,position:[940,960]},
      {id:"roof",type:"track",part:"plane",corners,clip:"shot"},
      ...([["mark",1,"#ff0000"],["center",.5,"#00ff00"]] as const).map(([id,scale,fill])=>
        ({id,type:"shape",geometry:"rect",size:[100,50],pin:{track:"roof"},scale,fill}))
    ]});
    const roof=await call(dir,{op:"prepare",base:1,range,targets:["roof"]});
    times.pinPrepare=roof.ms;
    await movie(dir,roof.rev,"05_surface_pin_1080p");
    times.pinTotal=roof.ms+times["05_surface_pin_1080p"];
    console.log({pinTotal:times.pinTotal});
  }finally{await Gpu.shutdown()}
  return {times,exports};
}

async function run(){
  const project=mkdtempSync(join(root,"run-"));
  console.log(project);
  const prep=await benchmark(project,["speech:talk","person","face","room"]);
  const author=await profileAuthor();
  console.log(author);
  const matte=await benchmark(join(project,"matte"),["person"]);
  // Reuse the original CPU witness when present. Otherwise regenerate from
  // the same registered bytes with an explicit CPU-only interpreter.
  let cpu=join(root,"before");
  const python=process.platform==="win32"?["py","-3.11"]:["python3"];
  if(!existsSync(join(cpu,"prep.json"))){
    cpu=join(project,"cpu");
    const p=readProject(project),n=p.nodes.person;
    assert(n.type==="matte");
    const {request}=visionTask(new Session(project,p),n,p.format.range);
    await prepareVision(request,{dir:join(cpu,"vision"),python});
  }
  const render=await profileRender(project);
  console.table(render);
  const {times,exports}=await stress(project);
  const visual=JSON.parse(execFileSync(python[0],[...python.slice(1),"tests/baseline-pixels.py",project,cpu],
    {encoding:"utf8",windowsHide:true}));
  const after={...prep,matte:matte.cold,visual,author,render,times};
  console.log({before,after});
  writeFileSync(join(root,"results.json"),JSON.stringify({before,after,project},null,2));
  for(const file of exports){
    await playback(file);
    await sharp(file+".playback.png").jpeg({quality:95,chromaSubsampling:"4:4:4"}).toFile(file+".playback.jpg");
  }
  assert(prep.cold<30000&&prep.cached<1000,JSON.stringify(prep));
  assert(matte.cold<before.matte);
  assert(author.applyMs<100);
  assert(render[1].total<=6000,JSON.stringify(render[1]));
  assert(times.pinTotal<5000,JSON.stringify(times));
}
await run();
