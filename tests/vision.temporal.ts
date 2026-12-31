/** Branch the original desk study and replay its isolated hairline gap.
 * Run with node --import tsx tests/vision.temporal.ts after the desk control.
 * The rejection at PTS 111000 can use observed foreground at PTS 110000
 * and 112000 plus independent, eroded clean background on each frame. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {inflateSync} from "node:zlib";
import {client} from "./client.js";

const run=process.argv[2]??"core-edge-hair-"+Date.now();
assert.match(run,/^core-edge-[\w-]+$/);
const {root,send,save,file}=client(run);
assert.ok(!fs.existsSync(path.join(root,"HEAD")),"Use an empty run directory.");
const control="_test/runs/desk",req=(name:string)=>JSON.parse(fs.readFileSync(
  path.join(control,"requests",name+".json"),"utf8"));
// Branch the accepted revision. A new preparation would run today's matte
// provider, losing the original hairline failure this replay must preserve.
const pin=req("09-person.reply");
const work=path.join(root,"vision"),source=path.join(control,"edit");
fs.mkdirSync(path.join(root,"revisions"),{recursive:true});
for(let i=0;i<=pin.rev;i++){
  const pointer=path.join("revisions",i+".json");
  fs.copyFileSync(path.join(source,pointer),path.join(root,pointer));
}
fs.copyFileSync(path.join(source,"revisions",pin.rev+".json"),path.join(root,"HEAD"));
for(const dir of ["blobs","vision"])fs.cpSync(path.join(source,dir),path.join(root,dir),{recursive:true});
const old=pin.result.artifacts[0];
const prepared=await send("01-existing",{op:"inspect"});
assert.equal(prepared.rev,pin.rev);
const sample=async(label:string,rev:number,at="24f")=>(await send(label,
  {op:"measure",id:"speaker",what:"track",at,rev})).result;
const before=await sample("04-before",prepared.rev!);
assert.equal(before.pts,111000);
assert.equal(before.artifact,old);
const stripe={id:"stripe",type:"shape",geometry:"rect",size:[900,180],position:[540,556],
  behind:"speaker",fill:"#111A36",at:"22f",until:"27f"};
const rejected=await send("05-blocked",{op:"apply",base:prepared.rev!,add:[stripe]},3);
assert.equal(rejected.rev,prepared.rev);
assert.equal(rejected.diagnostics[0].code,"background_unsupported");
assert.deepEqual((rejected.diagnostics[0].observed as any).sourceBox,[442,601,2,1]);

const prepare={op:"prepare" as const,targets:["speaker"],edges:"temporal" as const,range:["22f","27f"] as [string,string]};
const recovered=await send("06-derive",{...prepare,base:prepared.rev!});
const task=recovered.result.tasks[0];
assert.equal(task.temporalEdges.parent,old);
assert.equal(task.temporalEdges.version,2);
assert.equal(task.temporalEdges.paired,5);
assert.equal(task.temporalEdges.changed,5);
assert.notEqual(task.digest,old);
const again=await send("07-reopen",{...prepare,base:recovered.rev!},0,true);
assert.equal(again.result.tasks[0].cached,true);
assert.equal(again.rev,recovered.rev);
const after=await sample("08-after",recovered.rev!);
assert.deepEqual(after.source,before.source);
assert.deepEqual(after.support.temporalEdges.pts,[110000,112000]);
assert.deepEqual(await sample("09-still-pinned",prepared.rev!),before);
assert.equal((await sample("10-earlier",recovered.rev!,"21f")).artifact,old);
assert.equal((await sample("10-outside",recovered.rev!,"27f")).artifact,old);

const read=(s:typeof before,slot:string)=>inflateSync(fs.readFileSync(path.join(work,s.planes[slot].path)));
const v0=read(before,"validity"),v1=read(after,"validity"),a=read(before,"matte"),b=read(after,"matte");
assert.equal(before.planes.confidence.digest,after.planes.confidence.digest);
const changed=[];
let refit=0,strands=0,overRange=0;
for(let i=0;i<v0.length;i++) {
  const moved=a.readUInt32LE(8*i)!==b.readUInt32LE(8*i)||a.readUInt32LE(8*i+4)!==b.readUInt32LE(8*i+4);
  const alpha=b.readUInt16LE(8*i+6);
  if(v0[i]){
    assert.equal(v1[i],alpha===0x3c00?128:255);
    if(moved){
      refit++;
      if(a.readUInt16LE(8*i+6)===0)strands++;
      if(v0[i]===128){overRange++;assert.equal(alpha,0)}
    }
    continue;
  }
  if(!v1[i]){assert(!moved);continue}
  assert.equal(v1[i],255);
  assert.ok(alpha>0&&alpha<0x3c00);
  changed.push([i%1080,Math.floor(i/1080)]);
}
assert.equal(changed.length,after.support.temporalEdges.recovered);
assert.deepEqual({refit,overRange,strands},{refit:after.support.temporalEdges.refit,
  overRange:after.support.temporalEdges.overRange,strands:after.support.temporalEdges.strands});
assert.ok(refit>0&&strands>0&&overRange>0);
for(const [x,y] of [[458,538],[456,540],[389,604]]){
  const p=8*(1080*y+x);
  assert.ok(a.readUInt16LE(p+6)>=0x3b00);
  assert.equal(b.readBigUInt64LE(p),0n);
}
for(const x of [442,443])assert.equal(v1[601*1080+x],255);
assert.ok(after.support.temporalEdges.maxError<=2e-6);
const dark=await send("11-identical-stripe",{op:"apply",base:recovered.rev!,add:[stripe]});
const light=await send("12-contrast",{op:"apply",base:dark.rev!,set:[{path:"stripe.fill",value:"#F5F7E8"}]});
save("witness.json",{parent:old,derived:task.digest,sourcePTS:after.pts,changed,...after.support.temporalEdges,
  dark:dark.rev,light:light.rev});
for(const [label,pin] of [["clean",prepared],["dark",dark],["light",light]] as const){
  await send("13-"+label,{op:"render",rev:pin.rev!,kind:"mp4",range:prepare.range,cache:"off",out:file(label+".mp4")},0,true);
  await send("14-"+label,{op:"render",rev:pin.rev!,kind:"png",at:"24f",out:file(label+".png")},0,true);
}
