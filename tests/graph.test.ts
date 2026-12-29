import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {execute,type Request} from "../src/backend.js";

function fixture(t:test.TestContext) {
  const base=path.resolve("_test","runs","graph-tests");
  fs.mkdirSync(base,{recursive:true});
  const dir=fs.mkdtempSync(path.join(base,"edit-"));
  t.after(()=>{if(path.dirname(dir)===base)fs.rmSync(dir,{recursive:true,force:true})});
  return async (r:Request,error?:string)=>{
    const reply=await execute(dir,r);
    if(error) {
      assert.equal(reply.diagnostics[0]?.code,error,JSON.stringify(reply));
      assert.equal(reply.ok,false);
    }else assert.ok(reply.ok,JSON.stringify(reply.diagnostics));
    return {...reply,result:reply.result as Record<string,any>};
  };
}
const create:Request={op:"create",format:{range:["0s","30f"],size:[540,960]},
  fonts:{poster:{fontPackage:"@fontsource/anton"}},font:"poster"};
const title={id:"title",type:"text",text:"THE BEST",width:400,at:"2f"};
test("atomic direct revisions, guards and replayable graph patch",async t=>{
  const send=fixture(t);
  await send(create);
  await send({op:"apply",add:[title]},"base_required");
  await send({op:"apply",base:0,add:[title],set:[{path:"title.extra",value:2}]},"unknown_field");
  await send({op:"apply",base:0,add:[{...title,lighting:"scene"}]},"unknown_field");
  const r=await send({op:"apply",base:0,add:[title],set:[{path:"title.fill",value:"#ffa500"}]});
  await send({op:"apply",base:0,remove:["title"]},"revision_conflict");
  await send({op:"apply",base:1,set:[{path:"title.until",value:"1f"}]},"time_window");
  await send({op:"apply",base:1,remove:["missing"]},"unknown_id");
  await send({op:"apply",base:1,set:[{path:"title.text",value:"Hi"},{path:"title.text",value:"Bye"}]},"write_conflict");
  const old=await send({op:"inspect"});
  assert.equal(old.rev,1);
  assert.equal(old.result.nodes.title.text,"THE BEST");
  const second=fixture(t);await second(create);
  await second(r.result.patch);
  assert.deepEqual((await second({op:"inspect"})).result.nodes,old.result.nodes);
  await send({op:"render",kind:"png",out:"x.png",at:"0f"},"revision_required");
  await send({op:"apply",base:1,remove:["title"]});
  assert.deepEqual((await send({op:"inspect",rev:1})).result.nodes,old.result.nodes);
  assert.deepEqual((await send({op:"inspect"})).result.nodes,{});
});
test("a copy edit keeps ink and motion on the same shaped glyph",async t=>{
  const send=fixture(t);await send(create);
  const add=[title,{id:"turn",target:"title.glyph[4].rotation",ease:"smooth",keys:[
    {at:"title.start",value:-16},{at:"title.start+8f",value:0}]}];
  await send({op:"apply",base:0,add,set:[{path:"title.glyph[4].fill",value:"#FF4100"}]});
  const snapshot=(await send({op:"inspect"})).result;
  assert.equal(snapshot.nodes.turn.target,"title.part[p1].rotation");
  const a=await send({op:"inspect",path:"title.glyph[4]",at:"6f"});
  assert.equal(a.result.text.text,"B");assert.equal(a.result.effective.rotation,-8);
  const d=await send({op:"measure",path:"title.glyph[5]",at:"3f"});
  const settled=await send({op:"measure",path:"title.glyph[5]",at:"10f"});
  assert.deepEqual(d.result.box,settled.result.box);
  await send({op:"apply",base:1,set:[{path:"title.text",value:"WORLD’S BEST"},{path:"title.at",value:"4f"}]});
  const b=await send({op:"inspect",path:"title.part[p1]",at:"8f"});
  assert.equal(b.result.text.text,"B");
  assert.equal(b.result.effective.fill,"#FF4100");
  assert.equal(b.result.effective.rotation,-8);
  assert.notEqual(a.result.part.index,b.result.part.index);
  assert.ok((await send({op:"measure",path:"title.part[p1].coverage",at:"8f"})).result.coverage.layer.mesh);
  assert.ok((await send({op:"measure",path:"title.part[p1].outline",at:"8f"})).result.outlines.length);
  await send({op:"apply",base:2,set:[{path:"title.text",value:"TIE"}]},"part_orphaned");
  assert.equal((await send({op:"inspect"})).rev,2);
});
test("camera, effects and direct motion share one frame evaluator",async t=>{
  const send=fixture(t);await send(create);
  await send({op:"apply",base:0,add:[
    {id:"eye",type:"camera",focal:500},
    {id:"plate",type:"group",mode:"plate",position:[20,40],size:[200,200],z:400,camera:"eye",grade:{contrast:1}},
    {id:"logo",type:"shape",geometry:"ellipse",size:[40,80],parent:"plate"},
    {id:"contrast",target:"plate.grade.contrast",keys:[{at:"0s",value:0.5},{at:"1s",value:1.5}]},
    {id:"move",target:"eye.position",keys:[{at:"0s",value:[0,0,0]},{at:"1s",value:[0,0,100]}]}
  ]});
  const at="15f";
  const camera=await send({op:"measure",id:"eye",at,point:[20,40,400]});
  const logo=await send({op:"measure",id:"logo",at});
  assert.deepEqual(logo.result.box.center,camera.result.xy);
  assert.ok(Math.abs(logo.result.box.width-40*500/350)<1e-6);
  const plan=await send({op:"measure",what:"plan",at});
  assert.equal(plan.result.plan.exposures[0].layers[0].filters[0].contrast,1);
  await send({op:"apply",base:1,set:[{path:"move.keys[1].at",value:"0f"}]},"key_order");
  await send({op:"apply",base:1,set:[{path:"plate.z",value:5}]},"behind_camera");
  await send({op:"apply",base:1,remove:["eye"]},"unknown_id");
});


test("removing the last channel releases its selector and ignored static writes reject",async t=>{
  const send=fixture(t);await send(create);
  const turn={id:"turn",target:"title.glyph[4].rotation",keys:[{at:"1f",value:-5},{at:"10f",value:4}]};
  await send({op:"apply",base:0,add:[title,turn]});
  await send({op:"apply",base:1,set:[{path:"title.glyph[4].rotation",value:30}]},"driven_field");
  await send({op:"apply",base:1,set:[{path:"turn.keys[1].value",value:30}]});
  assert.equal((await send({op:"measure",path:"title.glyph[4].rotation",at:"20f"})).result.value,30);
  await send({op:"apply",base:2,remove:["turn"],set:[{path:"title.text",value:"TOP TIER"}]});
  assert.deepEqual((await send({op:"inspect"})).result.parts,{});
});
test("reject recursive paint and ambiguous layout without publishing",async t=>{
  const send=fixture(t);await send(create);
  await send({op:"apply",base:0,add:[{id:"g",type:"group"},{...title,parent:"g",mask:{source:"g.coverage"}}]},"dependency_cycle");
  await send({op:"apply",base:0,add:[{id:"g",type:"group"}]},"empty_group");
  await send({op:"apply",base:0,add:[{...title,size:80}]},"fit_conflict");
  await send({op:"apply",base:0,add:[{id:"plate",type:"group",mode:"plate",size:[200,200]},
    {...title,parent:"plate"},{id:"mask",type:"shape",geometry:"ellipse",size:[50,100],mask:{source:"title.glyph[1].coverage"}}]},"basis_mismatch");
  assert.equal((await send({op:"inspect"})).rev,0);
});
