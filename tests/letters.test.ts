import assert from "node:assert/strict";
import test from "node:test";
import {newProject} from "../src/project.js";
import {applyDirect,type GraphMutation} from "../src/direct.js";
import {Session} from "../src/evaluation.js";
import {resolveFont} from "../src/ink/index.js";
import {measure} from "../src/queries.js";
import {Picture} from "../src/picture.js";
import {pieces} from "../src/geometry.js";
import {validate} from "../src/validate.js";

const project=newProject({range:["0f","30f"],size:[400,300]},"body");
project.fonts.body=await resolveFont({fontPackage:"@fontsource/anton"});
project.fonts.alt=await resolveFont({fontPackage:"@fontsource-variable/fraunces"});
const title={type:"text",id:"title",text:"e\u0301 office",position:[200,150],size:32};
const row={type:"distribute_collection",id:"row",items:"title.words",rule:"line",start:[-60,0],step:[120,0]};
const session=(add:GraphMutation["add"],set?:GraphMutation["set"])=>new Session(".",applyDirect(project,{add,set}).project);
const box=async(s:Session,id:string)=>(await measure(s,{id,what:"box"})).box as {center:number[];width:number};

test("word placement uses shaped ink centers, preserving ligatures, spans and local overrides",async()=>{
  const spans=[{range:[0,8],fill:"#0000ff"},{range:[0,1],font:"alt",fill:"#ff0000"}];
  const s=session([{...title,spans},row],[{path:"title.word[1].position",value:[5,3]}]);
  assert.deepEqual(validate(s),[]);
  const l=s.layout("title");
  assert.equal(l.chars.length,8);
  assert.equal(l.glyphs[0].font,"alt");
  assert.equal(l.glyphs[3].text,"ffi");
  assert.deepEqual((await box(s,"title.word[0]")).center,[140,150]);
  const second=await box(s,"title.word[1]");
  assert.deepEqual(second.center,[265,153]);
  assert(Math.abs(second.width-l.words[1].box.width)<1e-8);
  const ink=new Picture(s).frame([0,1]).plan.exposures[0].layers[0];
  assert(ink.op==="stack"&&ink.layers[0].op==="draw");
  assert.deepEqual(ink.layers[0].paint.top,[1,0,0,1]);
  assert.equal((await measure(s,{path:"title.char[2].fill"})).value,"#0000ff");
  const revised=new Session(".",applyDirect(s.p,{set:[
    {path:"row.step",value:[100,0]},{path:"title.word[1].fill",value:"#00ff00"}
  ]}).project);
  assert.deepEqual((await box(revised,"title.word[1]")).center,[245,153]);
  assert.equal((await measure(revised,{path:"title.char[2].fill"})).value,"#00ff00");
});

test("char layout counts logical graphemes including spaces and rejects split clusters",async()=>{
  const chars={...row,items:"title.chars",step:[60,0]};
  const s=session([{...title,text:"e\u0301 A"},chars]);
  assert.deepEqual((await box(s,"title.char[2]")).center,[260,150]);
  assert.throws(()=>session([title,chars]),{code:"shared_cluster"});
  assert.throws(()=>session([{...title,text:"..."},row]),{code:"selection_empty"});
  const orbit={type:"distribute_collection",id:"orbit",items:"title.words",rule:"orbit",rx:40,ry:10,rz:50,phase:90,facing:"camera"};
  const camera=session([{type:"camera",id:"lens",focal:250},{...title,camera:"lens",position:[0,0],z:300},orbit]);
  const e=camera.at([0,1]),glyphs=pieces(e,e.visual("title"));
  assert.equal(glyphs[0].matrix[15],350);
  assert.equal(glyphs.at(-1)!.matrix[15],250);
});

test("trim drives the actual stroke mesh by arc length and accepts empty subintervals",()=>{
  const line={type:"shape",id:"line",geometry:"M 0 0 L 100 0",stroke:"#ff0000",weight:6,fill:"none"};
  const s=session([line,{id:"draw",target:"line.trim",ease:"linear",keys:[
    {at:"0f",value:[0,0]},{at:"20f",value:[0,1]}
  ]}]);
  const picture=new Picture(s);
  assert.equal(picture.frame([0,1]).meshes.size,0);
  const [mesh]=picture.frame([1,3]).meshes.values();
  const xs=mesh.positions.filter((_,i)=>i%3===0);
  assert.equal(Math.min(...xs),-50);
  assert.equal(Math.max(...xs),0);
  assert.throws(()=>session([{...line,trim:[.8,.2]}]),{code:"object_invalid"});
});
