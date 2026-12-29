/** Photograph the decisions, then change one variable at a time on a disposable
 * copy. All measurements, isolated controls and deliveries go through Cue. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {execFileSync} from "node:child_process";
import {inflateSync} from "node:zlib";
import {createHash} from "node:crypto";
import sharp from "sharp";
import {client} from "./client.js";
import type {Request} from "../src/backend.js";

const run=process.argv[2],study=process.argv[3]??"visual";
for(const name of [run,study])assert.match(name,/^[\w-]+$/);
const master=client(run);
const pins=JSON.parse(fs.readFileSync(master.file("pins.json"),"utf8"));
assert.ok(["desk","kitchen","park"].includes(pins.shot));
const checks=JSON.parse(fs.readFileSync(new URL("./"+pins.shot+"/checks.json",import.meta.url),"utf8"));
const {plate,attachment,insert,headline}=checks;
const {root,file,send,save}=client(path.join(run,study));
assert.ok(!fs.existsSync(root),"Give the study a new name.");
fs.cpSync(master.root,root,{recursive:true,filter:p=>!["cache","jobs","flow-pairs"].includes(path.basename(p))});
const query=async(label:string,r:Request)=>{
  const reply=await send(label,r);
  assert.equal(reply.state,"ready",label);
  return reply.result;
};
const graph=await query("snapshot",{op:"inspect"});
const rev=pins.revised;
assert.deepEqual(graph.nodes,JSON.parse(fs.readFileSync(master.file("requests/revised-graph.reply.json"),"utf8")).result.nodes);
const [width,height]=graph.format.size;
const inspect=(id:string,i:number)=>query(id+"-"+i,{op:"inspect",id,rev,at:i+"f"});
const measure=(id:string,i:number,what:Request["what"])=>query(id+"-"+what+"-"+i,{op:"measure",rev,id,at:i+"f",what});
const still=async(label:string,revision:number,i:number)=>{
  const out=file(label+"-"+i+".png");
  const r=await query(label+"-"+i,{op:"render",kind:"png",rev:revision,at:i+"f",transfer:"bt709",out});
  assert.equal(r.frame,i);
  return sharp(out).removeAlpha().raw().toBuffer();
};
function decoded(label:string,i:number){
  return execFileSync("ffmpeg",["-nostdin","-v","error","-xerror","-i",master.file(label+".mp4"),"-an",
    "-vf","select=eq(n\\,"+i+"),scale=in_color_matrix=bt709","-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"],
    {maxBuffer:width*height*4,windowsHide:true});
}
function difference(a:Buffer,b:Buffer,k:number){
  return Math.max(Math.abs(a[k]-b[k]),Math.abs(a[k+1]-b[k+1]),Math.abs(a[k+2]-b[k+2]));
}
type Box={left:number;top:number;right:number;bottom:number;width:number;height:number;center:number[]};
function onScreen(box:Box){
  assert.ok(box.left>=0&&box.top>=0&&box.right<=width&&box.bottom<=height&&box.height>0&&box.width>0,JSON.stringify(box));
}
function changed(a:Buffer,b:Buffer,box:Box){
  onScreen(box);
  let pixels=0;
  for(let y=Math.floor(box.top);y<box.bottom;y++)for(let x=Math.floor(box.left);x<box.right;x++)
    if(difference(a,b,3*(y*width+x))>16)pixels++;
  return pixels;
}
// Colors in the graph are sRGB. These PNGs and dematrixed movie samples use
// the project's Rec.709 transfer, with chroma loss on the H.264 edges.
function inkPixels(movie:Buffer,box:Box,fill:string){
  onScreen(box);
  assert.match(fill,/^#[0-9a-f]{6}$/i);
  const rgb=[1,3,5].map(n=>{
    const x=parseInt(fill.slice(n,n+2),16)/255;
    const l=x<=.04045?x/12.92:((x+.055)/1.055)**2.4;
    return 255*(l<.018?4.5*l:1.099*l**.45-.099);
  });
  let count=0;
  for(let y=Math.floor(box.top);y<box.bottom;y++)for(let x=Math.floor(box.left);x<box.right;x++){
    const i=3*(y*width+x);
    if(rgb.every((v,k)=>Math.abs(v-movie[i+k])<18))count++;
  }
  return count;
}
type Bounds=Pick<Box,"left"|"top"|"right"|"bottom">;
async function strip(name:string,inputs:Buffer[],boxes:Bounds[],border:number){
  const left=Math.max(0,Math.floor(Math.min(...boxes.map(b=>b.left))-border));
  const top=Math.max(0,Math.floor(Math.min(...boxes.map(b=>b.top))-border));
  const w=Math.min(width,Math.ceil(Math.max(...boxes.map(b=>b.right))+border))-left;
  const h=Math.min(height,Math.ceil(Math.max(...boxes.map(b=>b.bottom))+border))-top;
  const cropped=await Promise.all(inputs.map(async(rgb,j)=>({
    input:await sharp(rgb,{raw:{width,height,channels:3}}).extract({left,top,width:w,height:h}).png().toBuffer(),
    left:(w+4)*j,top:0
  })));
  await sharp({create:{width:(w+4)*inputs.length-4,height:h,channels:3,background:"#161616"}})
    .composite(cropped).png().toFile(file(name+".png"));
}
const parity:{label:string;frame:number;meanError:number;highError:number}[]=[];
async function witness(i:number,label:"original"|"revised"="revised"){
  const stills=await still(label,pins[label],i),movie=decoded(label,i);
  assert.equal(stills.length,movie.length);
  let sum=0,large=0;
  for(let k=0;k<movie.length;k++){
    const e=Math.abs(movie[k]-stills[k]);sum+=e;if(e>20)large++;
  }
  const row={label,frame:i,meanError:sum/movie.length,highError:large/movie.length};
  parity.push(row);
  assert.ok(row.meanError<4&&row.highError<.01,JSON.stringify(row));
  return {stills,movie};
}

// Following one's own fixed camera anchor gives a perfect offset and no motion.
// Measure every presentation of the attachment after the camera transform.
const n=graph.nodes[attachment.id],{track,offset}=n.follow;
const [fpsN,fpsD]=graph.format.fps;
// Compare each public source measurement to the real, presentation-ordered
// packet clock. A nominal 30 fps assumption duplicates park's first picture.
const take=graph.assets[graph.nodes.talk.asset];
const stream=JSON.parse(execFileSync("ffprobe",["-v","error","-select_streams","v:0","-show_entries",
  "stream=time_base:packet=pts,flags","-of","json",take.path],{encoding:"utf8",windowsHide:true}));
const clock:number[]=stream.streams[0].time_base.split("/").map(Number);
const pts:number[]=stream.packets.filter((p:any)=>!p.flags.includes("D")).map((p:any)=>p.pts).sort((a:number,b:number)=>a-b);
assert.deepEqual(clock,take.video.timeBase);
assert.deepEqual(take.origin,[0,1]);
assert.equal(pts.length,take.video.presentable);
const source:Awaited<ReturnType<typeof measure>>[]=[],repeated:number[]=[],skipped:number[]=[];
let index=0;
for(let i=0;i<checks.frames;i++){
  const at=(checks.startSample*fpsN+48000*i*fpsD)*clock[1],unit=48000*fpsN*clock[0];
  assert.ok(Number.isSafeInteger(at));
  const before=index;
  while(index+1<pts.length&&pts[index+1]*unit<=at)index++;
  assert.ok(pts[index]*unit<=at);
  const timing=await measure("talk",i,"source");
  const {sample}=timing;
  assert.equal(sample.assetDigest,take.digest);
  assert.equal(sample.displayID,index);
  assert.equal(sample.pts,pts[index]);
  if(i&&index===before)repeated.push(i);
  if(i&&index>before+1)skipped.push(i);
  source.push(timing);
}
save("source.json",{fps:graph.format.fps,nominalSourceFps:take.video.frameRate,clock,repeated,skipped,
  samples:source.map(({sample},i)=>({frame:i,pts:sample.pts,display:sample.displayID}))});
assert.deepEqual(repeated,[],"Repeated source presentations in a continuous take");
assert.deepEqual(skipped,[],"Omitted source presentations in a continuous take");
const range=(await inspect(attachment.id,attachment.at)).range.map(([a,b]:number[])=>Math.ceil(fpsN*a/(fpsD*b)));
const trackSamples:{frame:number;pts:number;confidence:number;xy:number[];center:number[];box:Box;error:number}[]=[];
for(let i=range[0];i<range[1];i++){
  const t=await measure(track,i,"track");
  assert.deepEqual(t.source,source[i].sample);
  const {box}=await measure(attachment.id,i,"box");
  onScreen(box);
  const error=Math.hypot(...box.center.map((p:number,j:number)=>p-t.output[j]-offset[j]));
  assert.equal(t.pts,t.source.pts);
  assert.equal(t.displayID,t.source.displayID);
  assert.ok(error<.001&&t.confidence>0&&t.visible);
  trackSamples.push({frame:i,pts:t.pts,confidence:t.confidence,xy:t.output,center:box.center,box,error});
}
const span=(axis:number)=>Math.max(...trackSamples.map(p=>p.xy[axis]))-Math.min(...trackSamples.map(p=>p.xy[axis]));
assert.ok(Math.hypot(span(0),span(1))>width*.02);
save("follow.json",{track,offset,span:[span(0),span(1)],trackSamples});

const lock=graph.nodes.talk.lock;
const locked=[];
if(lock){
  for(const i of checks.lock.at){
    const t=await measure(lock.track,i,"track");
    const {matrix:m}=source[i];
    assert.deepEqual(t.source,source[i].sample);
    const error=Math.hypot(...t.output.map((p:number,j:number)=>p-lock.anchor[j]));
    assert.ok(error<.001&&t.confidence>0&&t.visible);
    const margin=Math.min(-m[12],-m[13],m[12]+m[0]-width,m[13]+m[5]-height);
    assert.ok(margin>=0);
    locked.push({frame:i,anchor:lock.anchor,unlocked:t.unlocked,actual:t.output,error,margin});
  }
  assert.notDeepEqual(locked[0].unlocked,locked[1].unlocked);
  const bad=await send("exposed",{op:"apply",base:rev,set:[{path:"talk.lock.anchor",value:[0,0]}]},3);
  assert.equal(bad.diagnostics[0].code,"crop_unsupported");
  assert.equal(bad.rev,rev);
}
const titles=[];
const titlePictures:Buffer[]=[];
for(const label of ["original","revised"] as const){
  const i=headline.at;
  const {movie}=await witness(i,label);
  const title=await query(label+"-title",{op:"inspect",rev:pins[label],id:"title",at:i+"f"});
  const glyph=await query(label+"-glyph",{op:"inspect",rev:pins[label],path:"title.part["+pins.part+"]",at:i+"f"});
  const accent=inkPixels(movie,glyph.box,glyph.effective.fill),body=inkPixels(movie,title.box,title.effective.fill);
  assert.notEqual(glyph.effective.fill,title.effective.fill);
  assert.ok(accent>100&&body>1000,JSON.stringify({accent,body}));
  titles.push({label,frame:i,copy:title.node.text,box:title.box,body,letter:glyph.text.text,letterBox:glyph.box,accent});
  titlePictures.push(movie);
}
await strip("revision",titlePictures,titles.map(t=>t.box),30);

// Use control pins with exactly one layer switched off. Restore the prior
// decision when changing the next one, including overlapping motion.
const noPlate=(await send("no-plate",{op:"apply",base:rev,set:[{path:plate.id+".opacity",value:0}]})).rev!;
const plateSamples=[];
for(const i of plate.at){
  const card=await inspect(plate.id,i),label=await inspect(plate.label,i);
  assert.ok(card.active&&label.active);
  onScreen(card.box);onScreen(label.box);
  const {camera,yaw,tilt,z,position}=card.effective;
  const eye=await inspect(camera,i);
  assert.ok(z>0&&label.box.width>width*.1&&label.box.height>height*.013);
  const {movie,stills}=await witness(i),absent=await still("no-plate",noPlate,i);
  const pixels=changed(stills,absent,card.box),ink=inkPixels(movie,label.box,label.effective.fill);
  assert.ok(pixels>width*height*.03&&ink>300,JSON.stringify({pixels,ink}));
  await strip("plate-"+i,[absent,movie],[card.box],22);
  plateSamples.push({frame:i,yaw,tilt,z,position,eye:eye.effective.position,box:card.box,text:label.effective.text,
    textBox:label.box,changedPixels:pixels,ink});
}
assert.notDeepEqual(plateSamples[0].eye,plateSamples[1].eye);
assert.notDeepEqual([plateSamples[0].yaw,plateSamples[0].tilt],[plateSamples[1].yaw,plateSamples[1].tilt]);
const noMark=(await send("no-mark",{op:"apply",base:noPlate,set:[
  {path:plate.id+".opacity",value:graph.nodes[plate.id].opacity??null},{path:attachment.id+".opacity",value:0}
]})).rev!;
// Require displacement while the mark is legible. A moving track during a
// scale-in from zero is insufficient evidence of a moving graphic.
const full=Math.max(...trackSamples.map(t=>t.box.width));
const readable=trackSamples.filter(t=>t.box.width>=.65*full);
let ends=[readable[0],readable[0]],travel=0;
for(const a of readable)for(const b of readable){
  const distance=Math.hypot(a.center[0]-b.center[0],a.center[1]-b.center[1]);
  if(distance>travel){travel=distance;ends=[a,b]}
}
assert.ok(travel>width*.02);
const marks=[],moving:Buffer[]=[];
for(const i of new Set([ends[0].frame,ends[1].frame,attachment.at])){
  const {box}=await inspect(attachment.id,i);
  const absent=await still("no-mark",noMark,i),actual=await witness(i);
  const visible=changed(actual.stills,absent,box),colored=inkPixels(actual.movie,box,n.fill);
  assert.ok(visible>200&&colored>80,JSON.stringify({i,visible,colored}));
  marks.push({frame:i,box,visible,colored});
  if(i===attachment.at)await strip("attachment",[absent,actual.movie],[box],Math.round(width*.12));
  if(ends.some(t=>t.frame===i))moving.push(actual.movie);
}
await strip("movement",moving,ends.map(t=>t.box),Math.round(width*.13));

// An unoccluded copy proves where the ink itself landed. Compare it with
// the real insertion and a clean plate, retaining the same crop and grade.
const front=(await send("front",{op:"apply",base:noMark,set:[
  {path:attachment.id+".opacity",value:n.opacity??null},{path:insert.id+".behind",value:null}
]})).rev!;
const motion=Object.values(graph.nodes).filter((x:any)=>x.target===insert.id+".opacity").map((x:any)=>x.id);
const clean=(await send("clean",{op:"apply",base:front,remove:motion,set:[{path:insert.id+".opacity",value:0}]})).rev!;
const crossings=[];
for(const i of insert.at){
  const person=await measure("speaker",i,"track");
  const {sample,matrix:m}=source[i];
  assert.deepEqual(sample,person.source);
  assert.ok(m[0]>0&&m[5]>0&&m[1]===0&&m[4]===0);
  const plane=person.planes.validity;
  const data=fs.readFileSync(path.join(root,"vision",plane.path));
  assert.equal(createHash("sha256").update(data).digest("hex"),plane.digest);
  const validity=inflateSync(data);
  const {stills:back,movie}=await witness(i);
  const top=await still("front",front,i),bare=await still("clean",clean,i);
  const [sw,sh]=[plane.width,plane.height];
  assert.equal(validity.length,sw*sh);
  let protectedPixels=0,leaked=0,left=0,right=0,unsupported=0,hiddenInMovie=0;
  let minX=width,maxX=-1,minY=height,maxY=-1;
  for(let k=0;k<top.length;k+=3){
    if(difference(top,bare,k)<=24)continue;
    const x=(k/3)%width,y=Math.floor(k/(3*width));
    // Include all taps of the bilinear source sample. Only assert perfect
    // protection on a fully opaque footprint, excluding the soft contour.
    const u=(x+.5-m[12])*sw/m[0]-.5,v=(y+.5-m[13])*sh/m[5]-.5;
    const l=Math.floor(u+1e-6),r=Math.ceil(u-1e-6),t=Math.floor(v+1e-6),b=Math.ceil(v-1e-6);
    assert.ok(l>=0&&r<sw&&t>=0&&b<sh);
    const taps=[validity[t*sw+l],validity[t*sw+r],validity[b*sw+l],validity[b*sw+r]];
    if(taps.includes(0))unsupported++;
    if(taps.every(value=>value===128)){
      protectedPixels++;
      if(difference(back,bare,k))leaked++;
      if(difference(movie,bare,k)<difference(movie,top,k))hiddenInMovie++;
      minX=Math.min(minX,x);maxX=Math.max(maxX,x);minY=Math.min(minY,y);maxY=Math.max(maxY,y);
    }
  }
  for(let k=0;k<movie.length;k+=3){
    const x=(k/3)%width;
    if(difference(top,bare,k)>24&&difference(movie,top,k)<difference(movie,bare,k)){
      if(x<minX)left++;if(x>maxX)right++;
    }
  }
  const row={frame:i,pts:sample.pts,provider:person.provider,protectedPixels,leaked,unsupported,hiddenInMovie,left,right,minX,maxX};
  console.log(row);
  assert.ok(!leaked&&!unsupported&&protectedPixels>100&&hiddenInMovie>.95*protectedPixels&&left>500&&right>500,JSON.stringify(row));
  await strip("crossing-"+i,[bare,movie,top],[{left:minX,top:minY,right:maxX+1,bottom:maxY+1}],Math.round(width*.105));
  crossings.push(row);
}
save("crossings.json",crossings);
save("comparison.json",{pins,timeline:{presentations:source.length,clock,repeated,skipped},titles,plateSamples,attachment:{id:attachment.id,
  track,span:[span(0),span(1)],offset,range,travel,marks,observations:trackSamples.length,
  minConfidence:Math.min(...trackSamples.map(t=>t.confidence)),maxError:Math.max(...trackSamples.map(t=>t.error))},
  locked,crossings,parity});
assert.equal((await master.send("verify-head",{op:"inspect"},0,true)).rev,pins.revised);

