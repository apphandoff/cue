import assert from "node:assert/strict";
import test from "node:test";
import {evaluate,parseExpression,type Context} from "../src/expression.js";
import {applyDirect,type GraphMutation} from "../src/direct.js";
import {newProject} from "../src/project.js";
import {Session} from "../src/evaluation.js";
import {CueError} from "../src/errors.js";

const c:Context={t:.5,seed:42,i:1,n:3,key:"first",node:"test",position:()=>[5,3],read:()=>3};
const calc=(x:string,ctx=c)=>evaluate(parseExpression(x,"test"),ctx);
test("bounded scalar and vector math and stable slot randomness",()=>{
  assert.equal(calc("length(normalize([3,4]))"),1);
  assert.equal(calc("dot(cross(vec3(1,0,0),[0,1,0]),[0,0,2])"),2);
  assert.deepEqual(calc("lerp([0,0],p,clamp(i+n*t,0,1))"),[5,3]);
  assert.equal(calc("sin(pi/2)+cos(0)-distance(p,[5,4])"),1);
  assert.equal(calc("smoothstep(0,1,.5)"),.5);
  assert.equal(calc("random(10,key)"),calc("random(10,key)",{...c,i:2}));
  assert.notEqual(calc("random(10,key)"),calc("random(10,key)",{...c,key:"second"}));
  for(const source of ["normalize([0,0])","1/0","[1,2]+[1,2,3]","process.exit()","t=4","Math.random()"])
    assert.throws(()=>calc(source),CueError);
  const sum=(n:number,term:string):string=>n===1?term:"("+sum(n/2,term)+"+"+sum(n/2,term)+")";
  for(const source of ["(".repeat(25)+"1"+")".repeat(25),sum(256,"1"),sum(32,"sample(x.scale,t)")])
    assert.throws(()=>calc(source),{code:"expression_limit"});
});

const rect={id:"rect",type:"shape",geometry:"rect",size:[20,20],position:[20,10]};
const x={id:"x",type:"property_relationship",target:"rect.rotation",expression:"sample(rect.position.x,t)+velocity(rect.position.y,t)"};
function session(add:GraphMutation["add"]){
  return new Session(".",applyDirect(newProject({range:["0s","1s"]}),{add}).project);
}
test("same-node reads sample another property and reject time-shifted cycles with a path",()=>{
  const s=session([rect,x,{id:"move",target:"rect.position",ease:"linear",keys:[{at:"0s",value:[0,0]},{at:"1s",value:[100,20]}]}]);
  assert(Math.abs(s.at([1,2]).visual("rect").rotation!-70)<1e-8);
  assert.throws(()=>session([rect,x,{...x,id:"y",target:"rect.position",expression:"[sample(rect.rotation,t-1),0]"}]),err=>{
    assert(err instanceof CueError&&err.code==="dependency_cycle");
    assert.deepEqual(err.diagnostic.observed,["x","rect.position","y","rect.rotation","x"]);
    return true;
  });
});
