import { expect,it,afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { callTool,shutdown } from "../src/tools.js";
import { run } from "../src/media/ffprobe.js";
import type { exportVideo } from "../src/media/export.js";

const project=path.resolve("scratch/world-render");
afterAll(shutdown);
it("keeps a kinetic title over a camera cut and delivers a responsive lit stage",async()=>{
  await callTool("project_init",{path:project,overwrite:true,resolution:[540,960],fps:30});
  await callTool("apply_edits",{project,measure:false,ops:[
    {op:"add_shot",id:"opening",duration_ms:1000},
    {op:"add_shot",id:"rest",duration_ms:1400},
    {op:"text_and_captions",id:"title",shot_id:"opening",content:"Friction",font_size:94,font_weight:760,
      color:"#270819",x:0,y:320,max_width:540,alignment:"center",ink_bounds_align:true,fixed_slot_layout:true},
    {op:"world",room:{cyclorama:["#fdf2e5","#caabaa"]}},
    {op:"cause",id:"strike",trigger:"word",impact_ms:400,mass:3},
    {op:"entity",item_id:"title",end_ms:2200,birth:{cause:"strike",accent:"#fe4328"},material:"paper",
      path:[{at_ms:250,xy:[.54,.38]},{at_ms:1800,xy:[.46,.43]}]},
    {op:"quiet",start_ms:1800,end_ms:2400},
  ]});
  const result=await callTool("export_video",{project,output_path:"world.mp4",workers:1,refresh_cache:true}) as Awaited<ReturnType<typeof exportVideo>>;
  expect(result.verify.ok).toBe(true);
  expect(fs.statSync(result.path).size).toBeGreaterThan(1000);
  const repeat=await callTool("export_video",{project,output_path:"repeat.mp4",workers:1,refresh_cache:true}) as Awaited<ReturnType<typeof exportVideo>>;
  expect(repeat.chunk_render_cache.hits).toBe(0);
  expect(fs.readFileSync(repeat.path).equals(fs.readFileSync(result.path))).toBe(true);
  const {stdout}=await run("ffmpeg",["-v","error","-i",result.path,"-vf","scale=90:160:flags=area,format=gray","-f","rawvideo","-"]);
  const pixels=(i:number)=>stdout.subarray(i*14400,(i+1)*14400);
  const ink=(i:number)=>pixels(i).filter(v=>v<95).length;
  expect(ink(0)).toBe(0);
  expect(ink(29)).toBeGreaterThan(45);
  expect(Math.abs(ink(30)-ink(29))).toBeLessThan(20);
  expect(ink(63)).toBeGreaterThan(45);
  expect(ink(68)).toBe(0);
  expect(pixels(0)[6680]-pixels(0)[0]).toBeGreaterThan(10);
},90000);

it("locks native ink to projected landmarks and clears the second line on both the ruler and the master",async()=>{
  const root=project+"-ink";
  await callTool("project_init",{path:root,overwrite:true,resolution:[640,360],fps:30});
  const caption={op:"text_and_captions",shot_id:"eye",font_family:"Inter",font_weight:820,alignment:"left",
    auto_clear_stack:{group:"title",min_gap_px:13}};
  await callTool("apply_edits",{project:root,measure:false,ops:[
    {op:"add_shot",id:"eye",duration_ms:1000},
    {op:"world",camera:[{at_ms:0,scale:1.15,xy:[0,0]}]},
    {...caption,id:"first",content:"H",font_size:88,color:"#f00000",track:{attach:[.48,.37]}},
    {...caption,id:"second",content:"steady light",color:"#0025ff",font_size:38,x:200,y:250,
      word_timings:[[0,450],[450,1000]],inactive_word_opacity:1,reveal_words:true,track:{attach:[.48,.4]}},
  ]});
  type Box={x:number;y:number;w:number;h:number};
  const {items}=await callTool("measure_frame",{project:root,shot_id:"eye",time_ms:700}) as {items:{id:string;ink_bounds:Box}[]};
  const red=items.find(i=>i.id==="first")!.ink_bounds,blue=items.find(i=>i.id==="second")!.ink_bounds;
  expect(red.x+red.w/2).toBeCloseTo(320-.02*640*1.15,1);
  expect(red.y+red.h/2).toBeCloseTo(180-.13*360*1.15,1);
  expect(blue.y-red.y-red.h).toBeCloseTo(13,1);
  const result=await callTool("export_video",{project:root,output_path:"ink.mp4",refresh_cache:true}) as Awaited<ReturnType<typeof exportVideo>>;
  const {stdout}=await run("ffmpeg",["-v","error","-i",result.path,"-vf","select=eq(n\\,5)+eq(n\\,25),format=rgb24","-fps_mode","passthrough","-f","rawvideo","-"]);
  const readBounds=(frame:number,channel:number)=>{
    let x=640,y=360,right=0,bottom=0;
    for(let i=0;i<640*360;i++){
      const p=(frame*640*360+i)*3;
      if(stdout[p+channel]-stdout[p+2-channel]<105)continue;
      const u=i%640,v=Math.floor(i/640);
      x=Math.min(x,u);y=Math.min(y,v);right=Math.max(right,u);bottom=Math.max(bottom,v);
    }
    return {x,y,right,bottom};
  };
  const first=readBounds(0,0),early=readBounds(0,2),late=readBounds(1,2);
  expect(Math.abs(first.x-red.x)).toBeLessThan(3);
  expect(Math.abs(early.y-blue.y)).toBeLessThan(3);
  expect(early.y-first.bottom).toBeGreaterThanOrEqual(12);
  expect(Math.abs(early.x-late.x)).toBeLessThan(2);
  expect(Math.abs(early.y-late.y)).toBeLessThan(2);
  expect(late.right).toBeGreaterThan(early.right+50);
},90000);
