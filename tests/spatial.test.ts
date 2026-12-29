import assert from "node:assert/strict";
import test from "node:test";
import {applyDirect,type GraphMutation} from "../src/direct.js";
import {newProject} from "../src/project.js";
import {Session} from "../src/evaluation.js";
import {Picture} from "../src/picture.js";
import {CueError} from "../src/errors.js";
import type {Layer} from "../src/renderer/plan.js";

const rect={type:"shape",geometry:"rectangle",size:[180,160]};
const face={...rect,camera:"eye",z:240};
function plan(...nodes:NonNullable<GraphMutation["add"]>) {
  const edit=newProject({size:[240,180],range:["0f","1f"]});
  const {project}=applyDirect(edit,{add:[{type:"camera",id:"eye",focal:240},...nodes]});
  return new Picture(new Session(".",project)).frame([0,1]).plan.exposures[0].layers;
}
test("unbound children interleave at their own depths and flat overlays delimit camera spaces",()=>{
  const layers=plan(
    {id:"rig",type:"group",mode:"unbound",camera:"eye",z:200},
    {...rect,id:"near",parent:"rig",z:10},
    {...rect,id:"far",parent:"rig",z:70},
    {...face,id:"middle"}, {...face,id:"tie"},
    {...rect,id:"overlay"}, {...face,id:"next",z:800});
  assert.deepEqual(layers.map(l=>l.id),["far","middle","tie","near","overlay","next"]);
  assert.ok(layers.every(l=>l.op==="draw"));
});
test("a graded multi-depth group keeps its internal order and reports ambiguous interleaving",()=>{
  const group={id:"rig",type:"group",mode:"unbound",camera:"eye",z:200,grade:{contrast:1.2}};
  const near={...rect,id:"near",parent:"rig",z:10},far={...rect,id:"far",parent:"rig",z:70};
  const [layer]=plan(group,near,far);
  assert.equal(layer.op,"stack");
  assert.deepEqual(layer.layers.map(x=>x.id),["far","near"]);
  assert.throws(()=>plan(group,near,far,{...face,id:"middle"}),e=>
    e instanceof CueError && e.code==="depth_isolation" && e.diagnostic.node==="rig");
});
test("tilted cards stay on the direct path when only their infinite planes intersect",()=>{
  const layers=plan(
    {...face,id:"red",size:[24,40],yaw:30,z:230},
    {...face,id:"blue",size:[24,40],yaw:-30,z:260});
  assert.deepEqual(layers.map(l=>[l.op,l.id]),[["draw","blue"],["draw","red"]]);
});

function covers(l:Layer,x:number,y:number) {
  if(l.op!=="clip")return true;
  const poly=l.polygon;
  return poly.every(([a,b],i)=>{
    const [c,d]=poly[(i+1)%poly.length];
    return (c-a)*(y/180-b)>(d-b)*(x/240-a);
  });
}
test("three intersecting translucent planes give all six painter orders, once per surface",()=>{
  const layers=plan(
    {...face,id:"red",yaw:30,opacity:.5,blur:1},
    {...face,id:"blue",yaw:-30,opacity:.5},
    {...face,id:"green",tilt:30,opacity:.5});
  const orders=new Set<string>();
  for(const x of [-35,-9,9,35])for(const y of [-22,0,22]) {
    // From the viewing ray, inverse depth varies with x, -x, and -y.
    const expected=Object.entries({red:x,blue:-x,green:-y}).sort((a,b)=>a[1]-b[1]).map(([id])=>id);
    const visible=layers.filter(l=>covers(l,120+x,90+y)).map(l=>l.id);
    assert.deepEqual(visible,expected);
    orders.add(visible.join());
  }
  assert.equal(orders.size,6);
});
