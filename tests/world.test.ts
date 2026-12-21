import {it,expect} from "vitest";
import {applyOps} from "../src/ops.js";
import {ProjectSchema} from "../src/schema.js";
import {timeline} from "../src/renderer/world.js";
import {sceneAtGlobal,type MediaCtx} from "../src/renderer/scene.js";
import {curve,differential} from "../src/renderer/trajectory.js";
import {worldSchema} from "../src/world.js";

const media:MediaCtx={url:f=>f,asset:f=>f,dims:()=>({w:1,h:1}),videoFrame:()=>""};
const p=ProjectSchema.parse({version:"0.3",stage:{width:640,height:960,fps:30},shots:[
  {id:"a",duration_ms:1000,items:["one","echo"].map(id=>({id,type:"shape",kind:"rectangle",x:20,y:10,w:100,h:80,fill:"#eee",start_ms:0,end_ms:1000}))},
  {id:"b",duration_ms:1000,items:[{id:"two",type:"shape",kind:"ellipse",x:0,y:0,w:50,h:30,start_ms:0,end_ms:1000}]},
]});
const path=[{at_ms:0,xy:[.2,.4]},{at_ms:1000,xy:[.5,.4],tangent:[.2,0]},{at_ms:2000,xy:[.8,.4]}];
it("retains position, velocity and a word-to-eye attachment in the new view",async()=>{
  const {project}=await applyOps(p,[
    {op:"entity",item_id:"one",end_ms:1900,path,anchors:{eye_line:[.5,.2]}},
    {op:"entity",item_id:"echo",end_ms:1900,attach:{item_id:"one",anchor:"eye_line",own:"baseline"}},
    {op:"entity",item_id:"two",carry:{from:"one",anchor:"center",release_ms:380}},
  ]);
  const w=timeline(project);
  const state=w.state("one",1000);
  expect(state.velocity[0]).toBeCloseTo(128,1);
  expect(w.state("echo",1000).pose.y+80).toBeCloseTo(state.pose.y+16);
  expect(w.state("two",1000).pose.x+25).toBeCloseTo(state.pose.x+50);
  expect(w.state("two",1000).velocity[0]).toBeCloseTo(state.velocity[0],1);
  const view=sceneAtGlobal({project,media,direct:true},1100).shots[0];
  const pl=view.plates.find(p=>p.nodes[0].k==="one")!;
  expect(pl.nodes[0].projection![6]).toBeCloseTo(w.state("one",1100).pose.x);
  expect(pl.mb!.length).toBeGreaterThan(1);
  expect(view.key).toBe("b");
});
it("makes the same exposure on a seek, arrests automatic camera reactions in quiet and keeps live motion",async()=>{
  const {project}=await applyOps(p,[
    {op:"world",camera:path,room:{cyclorama:["#eeeeee","#cccccc"]}},
    {op:"quiet",start_ms:650,end_ms:900},
    {op:"cause",trigger:"gesture",id:"clap",impact_ms:500,mass:4},
    {op:"entity",item_id:"one",birth:{cause:"clap",accent:"#f00"},material:"paper"},
    {op:"trajectory_stack",cause:"clap",items:["echo"],from:[0,0],via:[.65,.9],to:[.5,.3]},
  ]);
  const a=timeline(project),cam=(t:number)=>a.camera(project.shots[0],t,t);
  expect(a.impulse(534).pulse).toBeGreaterThan(0);
  expect(a.impulse(678).pulse).toBe(0);
  expect(cam(655)).toEqual(cam(860));
  const at=(t:number)=>sceneAtGlobal({project,media,direct:true},t);
  const first=at(534);
  expect(first.shots[0].bg.kind).toBe("room");
  expect(first.shots[0].plates.some(p=>p.fx.some(f=>f.type==="worldLight"))).toBe(true);
  expect(a.state("echo",350).pose.opacity).toBe(0);
  at(789);expect(at(534)).toEqual(first);
});
it("rejects dependency cycles, missing triggers and duplicate clocks",async()=>{
  await expect(applyOps(p,[{op:"world",tracks:["one","echo"].map((item_id,i)=>({item_id,attach:{item_id:i?"one":"echo",anchor:"head"}}))}])).rejects.toThrow(/cyclic/);
  await expect(applyOps(p,[{op:"entity",item_id:"one",birth:{cause:"absent"}}])).rejects.toThrow(/missing cause/);
  await expect(applyOps(p,[{op:"world",camera:[path[0],path[0]]}])).rejects.toThrow(/strictly/);
});
it("resolves subframe tangents and acceleration independently of sample side",()=>{
  const line=worldSchema.parse({camera:path}).camera!;
  for(const side of [-1,0,1] as const){
    expect(differential(t=>curve(line,t).xy,1000,side).velocity[0]).toBeCloseTo(.2,3);
    expect(differential(t=>[(t/1000)**2],320,side).acceleration[0]).toBeCloseTo(2);
  }
});

it("keeps the actor's eye line in frame through a lens change without pixel pan keys",async()=>{
  const {project}=await applyOps(p,[
    {op:"entity",item_id:"one",path,anchors:{eye_line:[.47,.31]}},
    {op:"world",aim:{item_id:"one",anchor:"eye_line",screen:[.5,.36]},
      camera:[{at_ms:0,xy:[0,0],scale:1},{at_ms:950,xy:[0,0],scale:3.4,rotation:12}]},
  ]);
  for(const t of [0,255,686,948]){
    const scene=sceneAtGlobal({project,media,direct:true},t);
    const m=scene.shots[0].plates.find(p=>p.nodes[0].k==="one")!.nodes[0].projection!;
    const at=(i:number)=>m[i]*47+m[i+3]*24.8+m[i+6];
    expect(at(0)/at(2)).toBeCloseTo(320,3);
    expect(at(1)/at(2)).toBeCloseTo(345.6,3);
  }
});
