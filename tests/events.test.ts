import assert from "node:assert/strict";
import test from "node:test";
import {applyDirect,type GraphMutation} from "../src/direct.js";
import {distribution} from "../src/distribution.js";
import {Session} from "../src/evaluation.js";
import {stable} from "../src/io.js";
import {newProject} from "../src/project.js";
import {validate} from "../src/validate.js";

const graph=(add:GraphMutation["add"])=>applyDirect(newProject({range:["0f","30f"]}),{add}).project;
const dots={id:"dots",type:"shape",geometry:"ellipse",size:[8,8],fill:"#888888",
  rotation:{each:{last:20,first:15,middle:10}},scale:{each:{first:1,last:2,middle:3}}};
const hit={id:"hit",type:"event",at:"1f",peak:"4f",release:"12f"};
const fade={id:"fade",target:"dots.opacity",event:"hit",offset:"1f",stagger:"2f",ease:"linear",
  keys:[{at:"0f",value:0},{at:"on_peak",value:1},{at:"on_release",value:0}]};
const pulse={id:"pulse",target:"dots.first.scale",event:"hit",
  keys:[{at:"0f",value:1},{at:"on_peak+1f",value:3},{at:"on_release",value:1}]};

test("event phase edits drive both channels, preserving offsets, rank and the original graph",()=>{
  const p=graph([dots,hit,fade,pulse]),old=new Session(".",p);
  assert.deepEqual(validate(old),[]);
  assert.deepEqual(old.time("hit.peak+1f"),[1,5]);
  assert.deepEqual(old.time("hit.release"),[13,30]);
  const at6=old.at([1,5]);
  assert.deepEqual(["last","first","middle"].map(k=>at6.visual("dots__"+k).opacity),[1,.5,0]);
  assert.equal(at6.visual("dots__first").scale,3);
  const patch=(value:string)=>new Session(".",applyDirect(p,{set:[{path:"hit.peak",value}]}).project);
  const edited=patch("8f");
  assert.deepEqual(validate(edited),[]);
  assert.equal(edited.at([1,5]).visual("dots__last").opacity,.5);
  assert.equal(edited.at([1,3]).visual("dots__first").scale,3);
  assert.equal(at6.visual("dots__last").opacity,1);
  for(const t of ["-1f","13f"])assert.throws(()=>validate(patch(t)),{code:"event_order"});
  assert.throws(()=>validate(patch("11f")),{code:"key_order"});
});

test("scalar defaults and local writes survive patch replay, reordering and fanout",()=>{
  const empty=newProject({range:["0f","30f"]});
  const {project:p,patch}=applyDirect(empty,{add:[dots,fade,hit]});
  assert.deepEqual(applyDirect(empty,JSON.parse(stable(patch))).project,p);
  const override=applyDirect(p,{set:[{path:"dots.first.fill",value:"#888888"}]}).project;
  const next=applyDirect(override,{set:[{path:"dots.fill",value:"#ffffff"}]}).project;
  const collection=next.nodes.dots;
  assert(collection.type==="collection");
  assert.deepEqual(collection.slots.map(x=>x.key),["last","first","middle"]);
  const slots=collection.slots.slice().reverse().map(({key,ref})=>({key,ref}));
  const sorted=applyDirect(next,{set:[{path:"dots.slots",value:slots},{path:"dots.defaults.fill",value:"#000000"}]}).project;
  const e=new Session(".",sorted).at([1,5]);
  assert.equal(e.visual("dots__middle").opacity,1);
  assert.equal(e.visual("dots__middle").scale,3);
  assert.equal(e.visual("dots__last").opacity,0);
  assert.equal(e.visual("dots__first").rotation,15);
  assert.equal((e.visual("dots__first") as {fill:string}).fill,"#888888");
  assert.equal((e.visual("dots__middle") as {fill:string}).fill,"#000000");
  assert.throws(()=>graph([{...dots,scale:{each:{last:2}}}]),{code:"each_mismatch"});
  assert.throws(()=>applyDirect(p,{set:[{path:"dots.last.opacity",value:.5}]}),{code:"driven_field"});
});

test("distribution math uses declared slot rank and arc length without baking positions",()=>{
  const slots=["c","b","a"].map(key=>({key,ref:key}));
  const members=slots.map(({ref})=>({type:"shape",id:ref,geometry:"rect",size:[4,4]}));
  const base=[...members,{id:"row",type:"collection",slots,defaults:{fill:"#777777"}}];
  function at(params:object,ref="b"){
    const p=graph([...base,{type:"distribute_collection",id:"layout",items:"row",...params}]);
    const e=new Session(".",p).at([0,1]),member=e.visual(ref);
    assert.equal(member.position,undefined);
    return distribution(e,member)!;
  }
  assert.deepEqual(at({rule:"line",start:[1,2],step:[3,4]}).position,[4,6,0]);
  assert.deepEqual(at({rule:"grid",columns:2,cell:[8,12]},"a").position,[0,12,0]);
  const path=at({rule:"path",path:"M 0 0 L 2 0 L 2 6",facing:"tangent"});
  assert.deepEqual(path.position,[2,2,0]);assert.equal(path.angle,90);
  const ellipse=at({rule:"ellipse",rx:5,ry:8,tilt:90,sweep:270});
  assert(Math.hypot(ellipse.position[0],ellipse.position[1],ellipse.position[2]-8)<1e-10);
  const orbit=at({rule:"orbit",rx:4,ry:2,rz:8,center:[1,2,3],sweep:270,facing:"camera"});
  assert(Math.hypot(orbit.position[0]-1,orbit.position[1],orbit.position[2]-11)<1e-10);
  assert.equal(orbit.facing,"camera");
  assert.throws(()=>at({rule:"line",step:[0,0],facing:"tangent"}),{code:"tangent_undefined"});
  assert.throws(()=>at({rule:"grid",columns:0,cell:[4,4]}),{code:"object_invalid"});
});

test("crossings require depth and a matte, spatial fan-out requires a camera",()=>{
  const card={type:"shape",geometry:"rect",id:"card",size:[1,1]};
  for(const [scene,subject,code] of [["missing","missing","depth_required"],["room","missing","matte_required"]]){
    const p=graph([{...card,depth_occlusion:{scene,subject,band:.03}},
      {type:"reconstruct",id:"room",clip:"video"}]);
    assert.throws(()=>validate(new Session(".",p)),{code});
  }
  const p=graph([dots,{id:"spin",target:"dots.yaw",keys:[{at:"0f",value:1},{at:"5f",value:5}]}]);
  assert.throws(()=>validate(new Session(".",p)),{code:"camera_required"});
});
