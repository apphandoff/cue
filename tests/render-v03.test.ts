import {afterAll,describe,expect,it} from "vitest";
import fs from "node:fs";
import path from "node:path";
import {callTool, shutdown} from "../src/tools.js";
import {decodeWindows,type exportVideo} from "../src/media/export.js";
import {Fingerprints,type Segment} from "../src/media/chunks.js";
import {compileGraph} from "../src/media/graph.js";
import {ProjectSchema} from "../src/schema.js";
import {colorTagAndPtsCheck,packetReport,tag709} from "../src/media/integrity.js";
import {run} from "../src/media/ffprobe.js";
import {sampleSelection} from "../src/media/sampling.js";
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
  it("tracks quiet release, drift time and camera tangents without flushing distant windows",()=>{
    const fingerprints=new Fingerprints(project);
    function states(change=0,quiet=false,drift=false){
      const p=ProjectSchema.parse({version:"0.3",stage:{width:720,height:480,fps:30},
        shots:[{id:"room",duration_ms:12000,items:[
          {id:"paper",type:"shape",kind:"rectangle",x:20,y:10,w:100,h:80,fill:"#eee",start_ms:0,end_ms:12000}
        ]}],world:{
          camera:Array.from({length:13},(_,i)=>({at_ms:i*1000,xy:[i*.02+(i===7?change:0),0]})),
          quiet:quiet?[{start_ms:1310,end_ms:1880}]:[],
          tracks:[{item_id:"paper",drift:drift?[.01,.01]:undefined}],
        }});
      return compileGraph(project,p,fingerprints,0,360,false).windows.map(w=>w.state);
    }
    const base=states();
    const changed=states(.01);
    expect(changed.map((s,i)=>s!==base[i])).toEqual([false,false,true,true,true,false]);
    const rest=states(0,true);
    expect(rest[1]).not.toBe(base[1]);
    expect(rest[5]).toBe(base[5]);
    expect(states(0,true,true)[5]).not.toBe(states(0,false,true)[5]);
  });
  it("never changes the decoded aperture when a neighbouring chunk hits cache",()=>{
    const segment=(start:number,left:number,size:number)=>({
      start,count:1,pre:0,samples:[[{url:"cue-frame://"+"a".repeat(64)+"/"+start*33+"/person",
        size,visible:[left,0,.9,1]}]],
    } as Segment);
    const chunks=[segment(0,.2,3840),segment(1,.2,3500),segment(2,.4,3500),segment(3,.4,900)];
    expect(decodeWindows(chunks,1920).map(w=>w.length)).toEqual([2,1,1]);
  });

  it("keeps shared words and reveal slots fixed and separates stacked italic ink in Chromium",async()=>{
    const root=path.join(project,"lockup"),shot_id="caption";
    await callTool("project_init",{path:root,resolution:[960,720],fps:30});
    const caption={op:"text_and_captions",shot_id,x:108,y:230,max_width:744,alignment:"center",
      font_size:56,ink_bounds_align:true,fixed_slot_layout:true,auto_clear_stack:{group:"voices",min_gap_px:18}};
    await callTool("apply_edits",{project:root,measure:false,ops:[
      {op:"add_shot",id:shot_id,duration_ms:2000},
      ...["the last light","the brightest light"].map((content,i)=>({...caption,id:"line"+i,content,
        start_ms:i*1000,end_ms:(i+1)*1000,shared_word_lock:"phrase",
        inline_spans:[{word_index:1,font_family:"Fraunces",italic:true,stretch:[.95,1.45],size:76}],
        reveal_words:true,word_timings:[[0,300],[300,650],[650,1000]]})),
      {...caption,id:"lower",y:244,content:"of day",font_size:92,italic:true,stretch_y:1.4},
      {...caption,id:"reveal",y:550,content:"one steady line",reveal_words:true,
        word_timings:[[0,350],[350,1550],[1550,2000]]},
    ]});
    type Bounds={x:number;y:number;w:number;h:number};
    type Metrics={items:{id:string;words:(Bounds&{text:string})[];ink_bounds:Bounds}[];warnings:{code:string}[]};
    const samples=[],slots:number[][]=[];
    for(const time_ms of [50,450,850,1050,1450,1850]){
      const {items,warnings}=await callTool("measure_frame",{project:root,shot_id,time_ms}) as Metrics;
      const top=items.find(i=>i.id===(time_ms<1000?"line0":"line1"))!;
      const bottom=items.find(i=>i.id==="lower")!.ink_bounds;
      expect(top.words.map(w=>w.text)).toEqual(["the",time_ms<1000?"last":"brightest","light"]);
      expect(bottom.y-top.ink_bounds.y-top.ink_bounds.h).toBeGreaterThanOrEqual(17.99);
      expect(warnings.some(w=>w.code==="text_overlap")).toBe(false);
      slots.push(items.find(i=>i.id==="reveal")!.words.map(w=>w.x));
      samples.push(top.words);
    }
    for(const [i,words] of samples.entries()){
      for(const k of [0,2])expect(words[k]).toEqual(samples[0][k]);
      expect(words[1].x).toBe(samples[i<3?0:3][1].x);
    }
    expect(samples[3][1].w).toBeGreaterThan(samples[0][1].w);
    expect(slots[0]).toHaveLength(3);
    for(const positions of slots)expect(positions).toEqual(slots[0]);
  },60000);
  it("lands staggered italic clusters on the same ink as a native static line",async()=>{
    const child=path.join(project,"clusters"),shot_id="rise";
    await callTool("project_init",{path:child,resolution:[720,400],fps:30,background:"#000000"});
    await callTool("apply_edits",{project:child,measure:false,ops:[
      {op:"add_shot",id:shot_id,duration_ms:1400},
      ...["moving","static"].map((id,i)=>({op:"text_and_captions",shot_id,id,
        content:"office cafe\u0301",font_size:84,font_family:"Fraunces",italic:true,color:"#ffffff",
        x:50,y:48+i*200,alignment:"center",max_width:620,ink_bounds_align:true})),
      {op:"set_text_entrance",item_id:"moving",entrance:{type:"rise",stagger_mode:"character",
        stagger_delay_ms:75,duration_ms:340,fade:true,slide_y:50}},
    ]});
    const r=await callTool("export_video",{project:child,output_path:"type.mp4"}) as Result;
    const {stdout}=await run("ffmpeg",["-v","error","-i",r.path,"-vf",
      sampleSelection([4,37])+",format=gray","-fps_mode","passthrough","-f","rawvideo","-"]);
    const row=720*200;
    expect(stdout.length).toBe(row*4);
    const distance=(i:number)=>stdout.subarray(i,i+row).reduce((n,x,j)=>n+Math.abs(x-stdout[i+row+j]),0)/row;
    expect(distance(0)).toBeGreaterThan(8);
    expect(distance(row*2)).toBeLessThan(2);
  },60000);
  it("decodes hundreds of nonuniform cut samples in one FFmpeg pass",async()=>{
    const indices=Array.from({length:185},(_,i)=>[i*7+2,i*7+3,i*7+4,i*7+6]).flat();
    const {stdout}=await run("ffmpeg",["-v","error","-f","lavfi","-i","nullsrc=s=16x16:r=30:d=44",
      "-vf","format=gray,geq=lum='mod(N,255)',"+sampleSelection(indices,2),"-fps_mode","passthrough","-f","rawvideo","-"]);
    expect(stdout.length).toBe(indices.length*256);
    expect(indices.map((_,i)=>stdout[i*256])).toEqual(indices.map(i=>(i-2)%255));
  },20000);
  it("retains the whole inset below a multiply stroke, including when CSS owns the subtree",async()=>{
    const child=path.join(project,"nested");
    const shot_id="paper",video=path.join(child,"green.mp4");
    await callTool("project_init",{path:child,resolution:[480,620],fps:30});
    await run("ffmpeg",["-v","error","-f","lavfi","-i","color=lime:size=320x240:rate=30:duration=2",
      "-c:v","libx264","-threads","2",video]);
    await callTool("apply_edits",{project:child,measure:false,ops:[
      {op:"add_shot",id:shot_id,duration_ms:1500},
      {op:"cards_shapes_and_graphics",shot_id,id:"note",x:60,y:132,width:360,height:440,
        graphic:{type:"archival_document",title:"Photo",src:"green.mp4",body:"Ink",tilt_deg:0}},
      {op:"cards_shapes_and_graphics",shot_id,id:"pen",parent_id:"note",x:16,y:264,width:85,height:20,start_ms:500,
        graphic:{type:"highlighter_sweep",blend_mode:"multiply",duration_ms:184}},
      {op:"add_path",shot_id,id:"star",parent_id:"note",x:302,y:361,start_ms:1000,d:"M0 0L30 18L10 20Z",fill:"#222222",plane:"bg"},
    ]});
    const result=await callTool("export_video",{project:child,output_path:"art.mp4",workers:1}) as Result;
    expect(result.render_devices.length).toBeGreaterThan(0);
    // Image bounds are y=[224,374]. The bottom previously disappeared when
    // a blended child sent the surrounding card through HTML-in-Canvas.
    const {stdout}=await run("ffmpeg",["-v","error","-i",result.path,"-vf",
      sampleSelection([9,21,38])+",crop=200:80:140:278,scale=1:1:flags=area,format=rgb24","-fps_mode","passthrough","-f","rawvideo","-"]);
    expect(stdout.length).toBe(9);
    for(let i=0;i<9;i+=3){
      expect(stdout[i+1]).toBeGreaterThan(208);
      expect(Math.max(stdout[i],stdout[i+2])).toBeLessThan(47);
    }
  },90000);
  it("fades a nested video and its border once before applying card effects",async()=>{
    const child=path.join(project,"panel"),shot_id="fade";
    await callTool("project_init",{path:child,resolution:[480,320],fps:30,background:"#000000"});
    // Convert lavfi's SD YUV values before labelling the source BT.709.
    await run("ffmpeg",["-v","error","-f","lavfi","-i","color=lime:size=320x240:rate=30:duration=1",
      "-vf","scale=in_color_matrix=bt601:out_color_matrix=bt709:out_range=tv",
      "-c:v","libx264",...tag709,"-threads","2",path.join(child,"lime.mp4")]);
    await callTool("apply_edits",{project:child,measure:false,ops:[
      {op:"add_shot",id:shot_id,duration_ms:800},
      {op:"add_frame",shot_id,id:"stage",x:0,y:0,w:480,h:320,clip_content:true},
      {op:"cut_clips",action:"pip_window",shot_id,parent_id:"stage",id:"card",src:"lime.mp4",
        x:40,y:10,width:400,height:300,border_width:48,border_color:"#ff0000",opacity:.5},
      {op:"set_effects",item_id:"card",effects:[{type:"blur",params:{radius:3}}]},
    ]});
    const r=await callTool("export_video",{project:child,output_path:"fade.mp4",workers:1}) as Result;
    const {stdout}=await run("ffmpeg",["-v","error","-i",r.path,"-vf",
      "crop=400:32:40:144,format=rgb24,scale=10:1:flags=area,format=rgb24","-frames:v","1","-f","rawvideo","-"]);
    // One linear half-opacity blend over black is ~188. Independent child
    // opacity would leak the red backing through the green inset.
    expect(stdout.length).toBe(30);
    expect(Math.abs(stdout[0]-188)).toBeLessThan(15);
    expect(Math.abs(stdout[16]-188)).toBeLessThan(15);
    expect(Math.max(stdout[1],stdout[15],stdout[17])).toBeLessThan(18);
  },90000);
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
      const chunk=await packetReport(path.join(project,".cue","cache","chunks",s.key+".h264"));
      expect(chunk.packets).toHaveLength(60);
      expect(chunk.packets[0].flags).toContain("K");
      expect(second.verify.integrity!.max_drift_ticks).toBe(0);
      expect(s.key===first.chunk_render_cache.segments[i].key).toBe(i!==1);
    }
    const third=await master("unchanged");
    expect(third.renderer_setup_ms).toBe(0);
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
