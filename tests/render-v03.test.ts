import {afterAll,describe,expect,it} from "vitest";
import fs from "node:fs";
import path from "node:path";
import {callTool, shutdown} from "../src/tools.js";
import type {exportVideo} from "../src/media/export.js";
import {colorTagAndPtsCheck,packetReport} from "../src/media/integrity.js";
import {linkAsset,REPO,PODCAST} from "./proof-project.js";

type Result = Awaited<ReturnType<typeof exportVideo>>;
const root=path.join(REPO,"out","tests");
fs.mkdirSync(root,{recursive:true});
const project=fs.mkdtempSync(path.join(root,"render-"));
const cue=<T=unknown>(name:string,args:object={})=>callTool(name,{project,...args}) as Promise<T>;
const master=(take:string)=>cue<Result>("export_video",{output_path:take+".mp4",codec:"h264",workers:2});
const tag={primaries:1,transfer:1,matrix:1,full_range:false};

afterAll(async()=>{
  await shutdown();
  fs.rmSync(project,{recursive:true,force:true,maxRetries:4});
});

describe("v0.3 public range, cache and review path",()=>{
  it("invalidates only the edited 2 s window and verifies stream-copy joins",async()=>{
    linkAsset(path.join(REPO,PODCAST),path.join(project,PODCAST));
    await callTool("project_init",{path:project,resolution:"1080x1920",fps:30});
    await cue("apply_edits",{measure:false,ops:[
      ...["first","second","third"].flatMap((shot_id,i)=>[
        {op:"add_shot",id:shot_id,duration_ms:2000},
        {op:"cut_clips",action:"add",id:"camera"+i,shot_id,src:PODCAST,in_point:i*2600,duration_ms:2000,muted:true},
        {op:"audio_and_sfx",action:"sfx_place",sfx:"shimmer",start_ms:2000*i+100,variation_seed:i+1},
      ]),
      {op:"text_and_captions",shot_id:"second",id:"ink",content:"after hours",font_weight:850,font_size:120,y:1200,x:60,color:"$accent"},
      {op:"in_out_animations",item_id:"ink",move:"slide",duration_ms:200},
    ]});
    const flight=await cue<{ok:boolean;elapsed_ms:number}>("preflight");
    expect(flight.ok,JSON.stringify(flight)).toBe(true);
    expect(flight.elapsed_ms).toBeLessThan(50);
    await cue("save_checkpoint",{name:"first_ink"});
    const first=await master("original");
    expect(first.chunk_render_cache).toMatchObject({misses:3,hits:0,rendered_frames:180,audio_hit:false});
    expect(first.render_fps).toBeGreaterThan(0);
    await cue("swap_theme",{tokens:{accent:"#769aff"}});
    await cue("save_checkpoint",{name:"blue"});
    const second=await master("recolor");
    const cache=second.chunk_render_cache;
    expect(cache).toMatchObject({hits:2,misses:1,rendered_frames:60,audio_hit:true});
    expect(cache.segments.map(s=>s.hit)).toEqual([true,false,true]);
    for (const [i,s] of cache.segments.entries()){
      expect(s.key).toMatch(/^[a-f0-9]{64}$/);
      const chunk=await packetReport(path.join(project,".cue","cache","chunks",s.key+".mp4"));
      expect(chunk.packets).toHaveLength(60);
      expect(chunk.packets[0].flags).toContain("K");
      expect(chunk.packets[0].pts).toBe(0);
      expect(s.key===first.chunk_render_cache.segments[i].key).toBe(i!==1);
    }
    const third=await master("unchanged");
    expect(third.chunk_render_cache).toMatchObject({hits:3,misses:0,rendered_frames:0,audio_hit:true});
    expect(fs.readFileSync(third.path).equals(fs.readFileSync(second.path))).toBe(true);
    expect(fs.readdirSync(path.join(project,".cue","cache"),{recursive:true}).filter(f=>/\.(jpe?g|png)$/i.test(String(f)))).toEqual([]);
    expect(second.verify).toMatchObject({ok:true,frames:180,integrity:{ok:true,container:tag,vui:tag,kind:"nclx"}});
    expect(Math.abs(second.verify.loudness!.lufs+14)).toBeLessThanOrEqual(1);
    expect(second.verify.loudness!.true_peak_db).toBeLessThanOrEqual(-1);
    const integrity=await cue<typeof second.verify.integrity>("color_tag_and_pts_check",{file:second.path});
    expect(integrity).toEqual(second.verify.integrity);
    expect(integrity!.keyframes).toBeGreaterThanOrEqual(3);
    const bytes=fs.readFileSync(second.path);
    const pos=bytes.indexOf("colrnclx");
    expect(pos).toBeGreaterThan(0);
    bytes.writeUInt16BE(9,pos+8);
    fs.writeFileSync(path.join(project,"wrong.mp4"),bytes);
    const bad=await cue<{ok:boolean;errors:string[]}>("color_tag_and_pts_check",{file:"wrong.mp4"});
    expect(bad.ok).toBe(false);
    expect(bad.errors).toContain("container vs H.264 VUI mismatch");
    const report=await packetReport(second.path);
    const packets=report.packets.filter(p=>p.stream_index===0);
    packets[60].pts=packets[59].pts;
    packets[60].dts=packets[59].dts-1;
    expect(await colorTagAndPtsCheck(second.path,report)).toMatchObject({ok:false,order:expect.arrayContaining([
      expect.objectContaining({stream:"video",nonmonotonic_pts:1,nonmonotonic_dts:1,first_error:60}),
    ])});
    const draft=await cue<Result>("render_range",{start_ms:1500,end_ms:4500,quality:"draft"});
    expect(draft.verify).toMatchObject({ok:true,frames:90,fps:30,duration_ms:3000,integrity:{ok:true}});
    console.log({preflight_ms:flight.elapsed_ms,original_s:first.render_seconds,edit_s:second.render_seconds,
      unchanged_s:third.render_seconds,speedup:first.render_seconds/second.render_seconds,draft_s:draft.render_seconds,
      first_fps:first.render_fps,edit_fps:second.render_fps,integrity});
    expect(await cue("render_cut_joins",{video_path:second.path,tile_width:156})).toMatchObject({
      cuts:[60,120],frames:[[58,59,60,61,62],[118,119,120,121,122]],
    });
    expect(await cue("render_filmstrip",{video_path:second.path,count:9,tile_width:160})).toMatchObject({count:9,warnings:[]});
    const ab=await cue<{identical:boolean;changed_fraction:number}>("render_ab",{
      shot_id:"second",time_ms:900,checkpoint_a:"first_ink",checkpoint_b:"blue",
    });
    expect(ab.identical).toBe(false);
    expect(ab.changed_fraction).toBeGreaterThan(.001);
  },180_000);
});
