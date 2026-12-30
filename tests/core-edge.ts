/** Replay on a fresh copy of the locked edit. tsx tests/core-edge.ts core-witness-<run> [--png] */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {client} from "./client.js";

const run=process.argv[2];
assert.match(run,/^core-witness-[\w-]+$/);
const locks="_test/runs/core-build-locks";
const read=(name:string)=>JSON.parse(fs.readFileSync(path.join(locks,name+".json"),"utf8"));
const edit=(name:string)=>{
  const project=client(run,name);
  assert.ok(!fs.existsSync(project.root),"Use a new run");
  fs.cpSync(path.join(locks,name,"edit"),project.root,{recursive:true});
  return project;
};
const park=edit("park"),desk=edit("desk");
for(const [name,p] of [["desk",desk],["park",park]] as const){
  const req=read(name),expected=read(name+".reply");
  const reply=await p.send(name+"-lock",req,3);
  assert.equal(reply.state,"rejected");
  assert.equal(reply.rev,req.base);
  const got=reply.diagnostics[0],want=expected.diagnostics[0];
  for(const key of ["code","node","requestId","project"] as const)assert.deepEqual(got[key],want[key]);
  const hit=got.observed as Record<string,unknown>;
  assert.deepEqual(hit.sourceBox,want.observed.sourceBox);
  assert.deepEqual(hit.outputBox,want.observed.outputBox);
  const after=await p.send(name+"-head",{op:"inspect"},0,true);
  assert.equal(after.rev,req.base);
  for(const {id} of req.add)assert.ok(!after.result.nodes[id]);
}

const {file,send,save}=desk;
const band=(id:string,[x,y,r,b]:number[],fill:string,at:string,until:string)=>({
  id,type:"shape",geometry:"rect",position:[(x+r)/2,(y+b)/2],size:[r-x,b-y],behind:"speaker",at,until,fill
});
async function refusals(base:number){
  const gap=await send("loss-"+base,{op:"apply",base,add:[
    band("lost",[180,980,400,1160],"#FFFFFF","130f","131f")
  ]},3);
  assert.equal(gap.diagnostics[0].code,"matte_gap");
  assert.equal(gap.diagnostics[0].observed,"identity_lost");
  assert.deepEqual(gap.diagnostics[0].project,[[13,3],[13,3]]);
  const unknown=await send("chair-"+base,{op:"apply",base,add:[
    band("mesh",[180,980,400,1160],"#FFFFFF","136f","153f")
  ]},3);
  assert.equal(unknown.diagnostics[0].code,"background_unsupported");
  assert.equal(unknown.diagnostics[0].node,"mesh");
  const head=await send("head-"+base,{op:"inspect"},0,true);
  assert.equal(head.rev,base);
  assert.ok(!head.result.nodes.lost&&!head.result.nodes.mesh);
}
await refusals(13);

// Separate supported control across side flyaways and both moving fingers.
// Never substitute this for a replay of the locked title, stripe or mesh.
const boxes={hair:[220,550,850,684],fingers:[180,1088,400,1152]};
const first=133,end=142;
async function control(base:number){
  const dark=await send("dark",{op:"apply",base,add:Object.entries(boxes).map(
    ([id,box])=>band(id,box,"#000000",first+"f",end+"f"))});
  const light=await send("light",{op:"apply",base:dark.rev!,set:Object.keys(boxes).map(
    id=>({path:id+".fill",value:"#FFFFFF"}))});
  assert.equal(dark.state,"ready");
  assert.equal(light.state,"ready");
  const revisions={clean:base,dark:dark.rev!,light:light.rev!};
  save("control.json",{first,end,boxes,revisions});
  for(let frame=first;frame<end;frame++){
    const at=frame+"f";
    const {result:obs}=await send("sample-"+frame,{op:"measure",rev:base,what:"track",id:"speaker",at});
    const {result:source}=await send("source-"+frame,{op:"measure",rev:base,what:"source",id:"talk",at});
    assert.deepEqual(obs.source,source.sample);
    assert.equal(obs.pts,1000*(450+frame));
    assert.deepEqual(source.matrix,[1080,0,0,0,0,1920,0,0,0,0,1,0,0,0,0,1]);
    if(process.argv.includes("--png"))for(const [id,rev] of Object.entries(revisions)){
      const key=id+"-"+frame;
      await send(key,{op:"render",rev,kind:"png",at,out:file(key+".png"),transfer:"srgb"});
    }
  }
}
await control(13);
