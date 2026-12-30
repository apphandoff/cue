/** Use the public backend on exact, pre-existing desk pins.
 * node --import tsx tests/ownership.ts core-ownership-<name> */
import {strict as assert} from "node:assert";
import fs from "node:fs";
import path from "node:path";
import {client} from "./client.js";
import type {Request} from "../src/backend.js";

const name=process.argv[2],before=process.argv.includes("--before");
assert.match(name,/^core-ownership-[\w-]+$/);
const runs="_test/runs/",old=runs+"core-owner-probe/",historical=runs+"core-witness-motion-2/";
const json=(f:string)=>JSON.parse(fs.readFileSync(f,"utf8"));
const marker=json(runs+"director-ownership/marker2.json"),big=json(historical+"requests/dark.json");
const scope=["133f","142f"] as [string,string];

function fork(label:string,dir:string,rev:number){
  const c=client(name+"/"+label);
  assert.ok(!fs.existsSync(c.root));
  fs.mkdirSync(c.root+"/revisions",{recursive:true});
  for(const folder of ["blobs","vision"])
    fs.cpSync(path.join(dir,folder),path.join(c.root,folder),{recursive:true});
  for(let i=0;i<=rev;i++)fs.copyFileSync(dir+"/revisions/"+i+".json",c.root+"/revisions/"+i+".json");
  fs.copyFileSync(c.root+"/revisions/"+rev+".json",c.root+"/HEAD");
  return c;
}
const locked=fork("person",old+"base/edit",15);
const {send,root,file,save}=locked;
const start=fs.readFileSync(root+"/HEAD");
const summary:any[]=[];
async function check(label:string,request:Request,status:number,after=3){
  const r=await send(label,request,before?status:after,true);
  const d=r.diagnostics[0],hit=d?.observed as any;
  if(!before&&after===3){
    assert.equal(d.code,"background_unsupported");
    assert.equal(d.requestId,"speaker");
    assert.equal(hit.reason,"ownership_unresolved");
    assert.equal(r.rev,15);
    assert.deepEqual(fs.readFileSync(root+"/HEAD"),start);
    assert.equal(d.support?.refinement,undefined);
    assert.deepEqual(d.support?.valid,[]);
    assert.equal(d.support?.failures[0].count,label.startsWith("whole")?9:1);
    const [x,y,w,h]=hit.sourceBox;
    if(label==="marker2"||label==="one-pixel")assert(x<231&&x+w>221&&y<1138&&y+h>1124);
  }
  summary.push({label,status:r.exitCode,rev:r.rev,code:d?.code,hit});
  return r;
}
const paint=marker.add[0];
const original=await check("marker2",marker,0);
if(before){
  for(const [key,rev] of [["before",15],["breach",16]] as const)
    await send(key,{op:"render",rev,kind:"png",at:"136f",out:file(key+".png")},0,true);
  assert.deepEqual(fs.readFileSync(file("breach.png")),fs.readFileSync(runs+"director-ownership/marker.png"));
}
let base=original.rev!;
for(const [label,change] of [
  ["one-pixel",{size:[1,1],position:[224.5,1131.5],fill:"#1620AE"}],
  ["ellipse",{geometry:"ellipse",fill:"#E93C6A",size:[6,9],position:[225,1131]}],
  ["under-arm",{geometry:"rect",size:[2,4],position:[222,1144],fill:"#000000"}],
  ["thin",{size:[6,1],position:[225,1128.5],fill:"#9D7980",rotation:28}],
] as const){
  const r=await check(label,{op:"apply",base,add:[{...paint,...change,id:label.replaceAll("-","")}]},0);
  base=r.rev!;
}
for(const [key,fill] of [["whole-black","#000000"],["whole-white","#FFFFFF"]]){
  const bad=await check(key,{op:"apply",base,add:big.add.map((n:any)=>({...n,fill}))},3);
  assert.equal(bad.diagnostics[0].node,"fingers");
  assert.equal(bad.diagnostics[0].support!.failures[0].count,9);
}
if(!before){
  const prior=await send("reopen",{op:"inspect"},0,true);
  assert.equal(prior.rev,15);assert(!prior.result.nodes.marker);
  const context=await send("source-window",{op:"measure",what:"context",rev:15,id:"talk",range:scope},0,true);
  assert(Buffer.byteLength(JSON.stringify(context))<8192);
  const detail=await send("detail",{op:"measure",what:"context",rev:15,id:"talk",at:"136f"},0,true);
  assert(detail.result.subjects.speaker.samples[0].unsupported.some((z:any)=>z.reason==="ownership_unresolved"));
}
save("summary.json",summary);
