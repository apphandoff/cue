import assert from "node:assert/strict";
import test from "node:test";
import {applyDirect,type GraphMutation} from "../src/direct.js";
import {Session} from "../src/evaluation.js";
import {explain} from "../src/explain.js";
import {resolveFont} from "../src/ink/index.js";
import {newProject} from "../src/project.js";
import {validate} from "../src/validate.js";

function graph(add:GraphMutation["add"]){
  const p=applyDirect(newProject({range:["0s","1s"],size:[320,180]}),{add}).project;
  return new Session(".",p);
}
const member={id:"dot",type:"shape",geometry:"rect",size:[8,8]};
const move={id:"move",target:"dot.position.y",keys:[{at:"0s",value:10},{at:"1s",value:50}],ease:"linear"};
const relation={id:"right",type:"property_relationship",target:"dot.position.x",expression:"40"};

test("explain follows the renderer's replacement, additive and relationship order through a parent",()=>{
  const s=graph([{id:"frame",type:"group",position:[170,110]}, {...member,parent:"frame"},
    {...move,id:"lift",mode:"add"},move,relation,
    {...relation,id:"gain",target:"dot.position.y",mode:"multiply",expression:"0.5"}]);
  assert.deepEqual(validate(s),[]);
  const before=structuredClone(s.p),t=explain(s,"dot.position","15f");
  assert.deepEqual(t.base,[160,90]);
  assert.deepEqual(t.drivers.map(d=>[d.order,d.id,d.mode,d.value,d.result]),[
    [0,"move","replace",30,[160,30]], [2,"lift","add",30,[40,60]]]);
  assert.deepEqual(t.relationships.map(d=>[d.order,d.id,d.mode,d.value,d.result]),[
    [1,"right","replace",40,[40,30]], [3,"gain","multiply",.5,[40,30]]]);
  assert.deepEqual(t.final,[40,30]);
  assert.deepEqual(t.final,s.at([1,2]).visual("dot").position);
  assert(t.transform&&"parent" in t.transform);
  assert.equal(t.transform.parent,"frame");
  assert.deepEqual(t.transform.matrix.slice(12),[50,50,0,1]);
  assert.deepEqual(t.evidence,{});
  const y=explain(s,"dot.position.y","15f");
  assert.equal(y.base,90);
  assert.deepEqual(y.drivers.map(d=>[d.value,d.result]),[[30,30],[30,60]]);
  assert.deepEqual(y.relationships.map(d=>d.id),["gain"]);
  assert.equal(y.final,30);
  assert.deepEqual(s.p,before);
});

test("staggered component motion preserves the other axis and explains one evaluated collection slot",()=>{
  const s=graph([{...member,position:{each:{b:[2,4],a:[8,1]}}},{...move,stagger:"3f"},
    {type:"field",id:"touch",items:"dot",expression:"i+1"},
    {...relation,target:"dot.position.y",mode:"add",expression:"touch"}]);
  assert.deepEqual(validate(s),[]);
  const a=explain(s,"dot.a.position.y","15f");
  assert.equal(a.base,1);
  assert.equal(a.drivers[0].value,26);
  assert.equal(a.relationships[0].slot,"a");
  assert.equal(a.relationships[0].value,2);
  assert.equal(a.final,28);
  assert.deepEqual(s.at([1,2]).visual("dot__a").position,[8,28]);
  assert.deepEqual(s.at([1,2]).visual("dot__b").position,[2,31]);
});

test("whole-vector replacements conflict with component writers while separate axes coexist",()=>{
  const whole={...move,id:"pair",target:"dot.position",keys:[{at:"0s",value:[1,2]},{at:"1s",value:[2,3]}]};
  for(const list of [[move,whole],[whole,move],[relation,whole],[move,{...relation,target:move.target}]]){
    assert.throws(()=>graph([member,...list]),{code:"multiple_writers"});
  }
  assert.throws(()=>graph([member,{...whole,target:"dot.position.x"}]),{code:"key_invalid"});
  assert.throws(()=>explain(graph([member]),"dot.position.z","0s"),{code:"value_shape"});
  assert.throws(()=>explain(graph([member]),"dot.invalid","0s"),{code:"path_invalid"});
});

test("camera z and fitted path width evaluate and explain from their actual bases",()=>{
  const s=graph([{id:"cam",type:"camera"},
    {id:"path",type:"shape",geometry:"M0 0 L12 2 L4 4 Z",camera:"cam",z:100},
    {...move,target:"cam.position.z"},{...move,id:"fit",target:"path.width",mode:"add"}]);
  assert.deepEqual(validate(s),[]);
  const cam=explain(s,"cam.position.z","15f");
  assert.equal(cam.base,0);
  assert.equal(cam.final,30);
  const t=explain(s,"path.width","15f");
  assert.equal(t.base,12);
  assert.equal(t.final,42);
  assert.equal(t.transform!.matrix[15],70);
  assert.equal(explain(s,"move.keys[1].value","15f").base,50);
});

test("text target fan-out explains the correct staggered word and its inherited paint",async()=>{
  const p=newProject({range:["0s","1s"]},"body");
  p.fonts.body=await resolveFont({fontPackage:"@fontsource/anton"});
  const targets=["title.word[0].position.y","title.word[1].position.y"];
  const s=new Session(".",applyDirect(p,{add:[
    {type:"text",id:"title",text:"One two",fill:"#abcdef"},
    {...move,target:targets[0],targets,stagger:"3f"}
  ],set:[{path:"title.word[1].rotation",value:3}]}).project);
  assert.deepEqual(validate(s),[]);
  const word=explain(s,targets[1],"15f");
  assert.equal(word.final,26);
  assert.equal(explain(s,targets[0],"15f").final,30);
  assert.equal(explain(s,"title.word[1].fill","15f").final,"#abcdef");
  assert(word.transform&&"glyphs" in word.transform);
  assert.equal(word.transform.glyphs?.length,3);
});
