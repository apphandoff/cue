import assert from "node:assert/strict";
import test from "node:test";
import {newProject} from "../src/project.js";
import {applyDirect} from "../src/direct.js";
import {Session} from "../src/evaluation.js";

test("layered motion retains its base, applies replace first and composes in order",()=>{
  const pulse={target:"dot.scale",keys:[{at:"0s",value:0},{at:"1s",value:1}],ease:{hermite:[2,0]}};
  const p=applyDirect(newProject({range:["0s","1s"]}),{add:[
    {type:"shape",id:"dot",geometry:"rect",size:[8,8],scale:2},
    {...pulse,id:"lift",mode:"add"},
    {...pulse,id:"ratio",mode:"multiply",ease:"hermite"}
  ]}).project;
  const at=(project:typeof p)=>new Session(".",project).at([1,2]).visual("dot").scale;
  assert.equal(at(p),(2+.75)*.5);
  assert.equal(at(applyDirect(p,{set:[{path:"dot.scale",value:4}]}).project),(4+.75)*.5);
  assert.equal(at(applyDirect(p,{add:[{...pulse,id:"base",keys:[{at:"0s",value:3},{at:"1s",value:5}],ease:"linear"}]}).project),(4+.75)*.5);
});
