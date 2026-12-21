import {afterAll,beforeAll,describe,expect,it} from "vitest";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import {callTool,shutdown} from "../src/tools.js";
import {run} from "../src/media/ffprobe.js";
import {renderGlobalPng} from "../src/renderer/filmstrip.js";
import {readProject} from "../src/store.js";

const project=path.resolve("scratch/studio-export-test");
const tool=(action:string,options:Record<string,unknown>)=>callTool("project_and_export",{project,action,...options});
beforeAll(async()=>{
  await callTool("project_init",{path:project,overwrite:true,resolution:"1080x1350"});
  await tool("canvas",{resolution:[768,256],color_space:"bt709",fps:24});
  await callTool("apply_edits",{project,measure:false,ops:[
    {op:"add_shot",id:"panel",duration_ms:750},
    {op:"cards_shapes_and_graphics",shot_id:"panel",id:"art",x:102,y:35,width:580,height:176,
      graphic:{type:"basic_shapes",shape:"diamond",fill:"$accent"}},
    {op:"in_out_animations",item_id:"art",move:"slide",duration_ms:200},
    {op:"text_and_captions",shot_id:"panel",content:"PANORAMA",font_size:108,max_width:768,alignment:"center",color:"$ink",y:75},
    {op:"audio_and_sfx",action:"sfx_place",sfx:"pop",start_ms:180},
  ]});
},60_000);
afterAll(shutdown);
describe("panoramic panels and studio exports",()=>{
  it("removes NV12 row padding without shifting chroma on narrow panels",async()=>{
    const root=path.join(project,"narrow");
    await callTool("project_init",{path:root,overwrite:true,resolution:[322,242],fps:24});
    await callTool("apply_edits",{project:root,measure:false,ops:[
      {op:"add_shot",id:"red",duration_ms:375},
      {op:"cards_shapes_and_graphics",shot_id:"red",x:0,y:0,width:322,height:242,
        graphic:{type:"basic_shapes",shape:"rectangle",fill:"#e03040"}},
    ]});
    const result=await callTool("export_video",{project:root,output_path:"odd.mp4",hardware_accel:false}) as {path:string};
    const {stdout}=await run("ffmpeg",["-v","error","-i",result.path,"-pix_fmt","rgb24","-f","rawvideo","-"]);
    expect(stdout.length).toBe(322*242*3*9);
    for(let i=0;i<9;i++)for(const y of [15,120,225]){
      const offset=((i*242+y)*322+161)*3;
      for(const [k,v] of [224,48,64].entries())expect(Math.abs(stdout[offset+k]-v)).toBeLessThan(8);
    }
  },60_000);
  it("reassembles all PNG pixels without a seam",async()=>{
    const png=await renderGlobalPng(project,readProject(project),450);
    const {panels}=await tool("export_slices",{format:"png",output_dir:"slices",count:3,time_ms:450}) as {panels:{path:string;x:number}[]};
    expect(panels.map(p=>p.x)).toEqual([0,256,512]);
    for(const p of panels){
      const expected=await sharp(png).extract({left:p.x,top:0,width:256,height:256}).raw().toBuffer();
      const got=await sharp(p.path).raw().toBuffer();
      expect(got.equals(expected)).toBe(true);
    }
  },40_000);
  it("exports panel MP4s with shared audio",async()=>{
    const result=await tool("export_slices",{format:"mp4",output_dir:"slices",count:3}) as {verify:{ok:boolean;audio_codec:string}[]};
    expect(result.verify).toHaveLength(3);
    for(const v of result.verify)expect(v).toMatchObject({ok:true,width:256,height:256,audio_codec:"aac"});
  },90_000);
  for(const [codec,vcodec] of Object.entries({h264:"h264",h265:"hevc",prores:"prores",alpha_webm:"vp9"})){
    it("encodes "+codec+" and verifies its stream",async()=>{
      const result=await tool("export_video",{codec,output_path:"demo-"+codec,workers:1,
        ...(codec==="prores"?{}:{crf:21,audio_bitrate:"160k"}),
        ...(codec==="h264"?{hardware_accel:false,faststart:false}:{})}) as {path:string;verify:{ok:boolean}};
      expect(result.verify).toMatchObject({ok:true,frames:18,video_codec:vcodec});
      if(codec==="h264"||codec==="h265"){
        const buf=fs.readFileSync(result.path);
        expect(buf.indexOf("moov")<buf.indexOf("mdat")).toBe(codec!=="h264");
      }
      if(codec==="alpha_webm"){
        const {stdout}=await run("ffmpeg",["-v","error","-c:v","libvpx-vp9","-i",result.path,"-vf","alphaextract","-f","rawvideo","-frames:v","1","-"]);
        expect(Math.min(...stdout.subarray(0,256))).toBeLessThan(5);
        expect(stdout.some(v=>v>245)).toBe(true);
      }
    },90_000);
  }
});
