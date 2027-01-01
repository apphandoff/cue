import assert from "node:assert/strict";
import test from "node:test";
import {applyDirect,type GraphMutation} from "../src/direct.js";
import {Session} from "../src/evaluation.js";
import {type Box,resolveFont} from "../src/ink/index.js";
import {geometryCall} from "../src/measure-geometry.js";
import {newProject} from "../src/project.js";

function scene(add:GraphMutation["add"],p=newProject({size:[200,100],range:["0s","1s"]})){
  const e=new Session(".",applyDirect(p,{add}).project).at([1,2]);
  return (name:string,...args:unknown[])=>geometryCall(e,name,args);
}
const rect={type:"shape",geometry:"rect",size:[20,10]};
function close(actual:unknown,expected:number[]){
  assert(Array.isArray(actual));assert.equal(actual.length,expected.length);
  for(const [i,x] of expected.entries())assert(Math.abs(actual[i]-x)<1e-8,actual+" vs "+expected);
}

test("box uses authored local layout until given an explicit sample time",()=>{
  const call=scene([
    {id:"g",type:"group",mode:"canvas",position:[130,60],size:[100,50],scale:2},
    {id:"a",...rect,parent:"g",position:[45,22],blur:10},
    {id:"move",target:"a.position",ease:"linear",keys:[{at:"0s",value:[50,25]},{at:"1s",value:[90,45]}]},
    {id:"b",...rect,position:[185,80]}
  ]);
  const local=call("box","a") as Box,screen=call("box","a","500ms") as Box;
  assert.deepEqual(local,{left:35,top:17,right:55,bottom:27,width:20,height:10,center:[45,22]});
  assert.deepEqual(screen,{left:150,top:70,right:190,bottom:90,width:40,height:20,center:[170,80]});
  assert.equal(call("overlap","a","b"),150);
  assert.equal(call("overlap",screen,call("box","b")),150);
  assert.equal(call("distance","a","b"),15);
  assert.equal(call("distance",[0,0,0],[3,4,12]),13);
  assert.throws(()=>call("distance",local.center,screen.center),{code:"basis_mismatch"});
  assert.throws(()=>call("overlap",local,screen),{code:"basis_mismatch"});
  assert.throws(()=>call("box","a","1s"),{code:"object_inactive"});
});

test("base layout is independent of a spatial camera and projected box uses optical depth",()=>{
  const call=scene([
    {id:"cam",type:"camera",focal:100},
    {id:"stage",type:"group",mode:"unbound",camera:"cam",z:10},
    {id:"card",type:"shape",geometry:"rect",size:[2,1],position:[1,2],parent:"stage"}
  ]);
  assert.deepEqual(call("box","card"),{left:0,top:1.5,right:2,bottom:2.5,width:2,height:1,center:[1,2]});
  assert.deepEqual(call("box","card","0s"),{left:100,top:65,right:120,bottom:75,width:20,height:10,center:[110,70]});
});

test("text part ink and baselines are measured in the selected space",async()=>{
  const p=newProject({range:["0s","1s"]},"display");
  p.fonts.display=await resolveFont({fontPackage:"@fontsource/anton",weight:400});
  const call=scene([{id:"title",type:"text",text:"SHOW",position:[110,40],width:100},
    {id:"rise",target:"title.char[0].position",keys:[{at:"0s",value:[0,0]},{at:"1s",value:[0,-20]}]}],p);
  const local=call("box","title.glyph[0]") as Box & {baseline:number};
  const half=call("box","title.char[0]",[1,2]) as Box & {baseline:number};
  assert(local.baseline>local.top);
  assert.equal(half.baseline,local.baseline-10);
  close(half.center,[local.center[0],local.center[1]-10]);
  assert((call("box","title.char[0:2]") as Box).width>local.width);
  assert((call("length","title.glyph[0].outline") as number)>local.width*2);
});

test("path reads share arc tables with ink, including endpoints and singular tangents",()=>{
  const call=scene([{id:"a",...rect}]);
  const cubic="M 0 0 C 0 10 10 10 10 0";
  assert(Math.abs((call("length",cubic) as number)-20)<1e-9);
  close(call("point",cubic,.5),[5,7.5]);
  close(call("tangent",cubic,.5),[1,0]);
  assert.equal(call("length","a.outline"),60);
  assert.throws(()=>call("tangent","M0 0 L0 0",0),{code:"tangent_undefined"});
  assert.throws(()=>call("point",cubic,2),{code:"fraction_invalid"});
});

test("projection round trips translated and rotated cameras at optical Z",()=>{
  const call=scene([{id:"cam",type:"camera",focal:100,position:[3,4,5],yaw:90},
    {id:"zoom",target:"cam.focal",keys:[{at:"0s",value:100},{at:"1s",value:200}]}]);
  const xyz=[13,5,3];
  close(call("project","cam",xyz,"0s"),[120,60]);
  close(call("unproject","cam",[120,60],10,"0s"),xyz);
  close(call("project","cam",xyz),[130,65]);
  close(call("unproject","cam",[130,65],10),xyz);
  assert.throws(()=>call("project","cam",[0,0,0]),{code:"behind_camera"});
  assert.throws(()=>call("unproject","cam",[0,0],0),{code:"depth_invalid"});
  assert.throws(()=>call("unproject","cam",[0,0]),{code:"query_invalid"});
});
