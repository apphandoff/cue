import assert from "node:assert/strict";
import test from "node:test";
import {applyDirect,type GraphMutation} from "../src/direct.js";
import {newProject} from "../src/project.js";
import {Session} from "../src/evaluation.js";
import {Picture} from "../src/picture.js";
import {boundsAt} from "../src/geometry.js";
import {Gpu} from "../src/renderer/browser.js";
import {validate} from "../src/validate.js";

const eye={id:"eye",type:"camera",focal:80};
const solid={id:"box",type:"shape",geometry:"rect",size:[32,32],fill:"#ff0000",camera:"eye",yaw:45,z:80,extrusion:32};
function scene(...add:NonNullable<GraphMutation["add"]>){
  const {project}=applyDirect(newProject({size:[96,64],range:["0s","1s"]}),{add});
  return new Session(".",project);
}

test("the full solid participates in camera bounds and near-plane checks",()=>{
  const s=scene(eye,solid,{id:"grow",target:"box.extrusion",ease:"linear",mode:"add",
    keys:[{at:"0s",value:0},{at:"1s",value:16}]});
  const e=s.at([1,2]),v=e.visual("box");
  assert("extrusion" in v&&v.extrusion===40);
  assert(boundsAt(e,v).right>80);
  assert.throws(()=>validate(scene({...solid,camera:undefined,yaw:undefined,z:undefined})),{code:"camera_required"});
  assert.throws(()=>validate(scene(eye,{...solid,yaw:180,z:22})),{code:"behind_camera"});
});

test("MSAA tests the front and side against a crossing plane in either draw order",async()=>{
  const gpu=await Gpu.open();
  const plane={...solid,id:"plane",yaw:0,z:78,size:[128,96],extrusion:0,fill:"#0000ff"};
  async function render(...add:NonNullable<GraphMutation["add"]>){
    const {meshes,plan}=new Picture(scene(eye,...add)).frame([0,1]);
    for(const [key,data] of meshes)gpu.mesh(key,data);
    const pixels=await gpu.draw(plan,"srgb");
    gpu.release([],Array.from(meshes.keys()));
    return (x:number,c=0)=>pixels[4*(96*32+x)+c];
  }
  try{
    for(const order of [[solid,plane],[plane,solid]]){
      const pixel=await render(...order);
      assert.equal(pixel(45,2),255);
      assert.equal(pixel(52),255);
      assert(pixel(65)>130&&pixel(65)<230&&pixel(65,2)===0);
      assert.equal(pixel(72,2),255);
    }
    // The back face cannot add a second 50% layer under the front.
    const pixel=await render({...solid,opacity:.5},plane);
    assert(Math.abs(pixel(52)-188)<=1&&Math.abs(pixel(52,2)-188)<=1);
    assert(Math.abs(pixel(65,2)-188)<=1);
    assert.equal(pixel(72,2),255);
  }finally{await gpu.close()}
});
