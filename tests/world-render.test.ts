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
