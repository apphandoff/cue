import {describe,expect,it} from "vitest";
import {applyOps, OPS} from "../src/ops.js";
import {studioFamilies, describeTool} from "../src/tools.js";
import {ProjectSchema,SpliceSchema,StudioMotionSchema,RevealSchema,spliceTypes,walkItems,type Project,type VideoItem} from "../src/schema.js";
import {cameraAt, ease, videoSourceAt, monotoneCubic} from "../src/math.js";
import {viewMatrix,moves,revealShapes} from "../src/optics.js";
import {motion,revealFx,motionFx,pathProgress} from "../src/renderer/moves.js";
import {activeSplice,spliceFrames} from "../src/renderer/splice.js";
import {ident,inv3} from "../src/renderer/mat.js";
import {mediaClock} from "../src/renderer/isolate.js";
import {sceneAtGlobal,type MediaCtx} from "../src/renderer/scene.js";
import {graphicCases} from "./graphic-cases.js";
import {fakeOracle} from "./fixtures.js";
const blank=()=>ProjectSchema.parse({version:"0.3",stage:{width:640,height:960,fps:30},shots:[{id:"one",duration_ms:2000},{id:"two",duration_ms:2000}]});
const media:MediaCtx={url:s=>s,asset:s=>s,dims:()=>({w:1920,h:1080}),videoFrame:(item,t)=>item.id+"@"+Math.round(t)};
const add={op:"cut_clips",action:"add",src:"clip.mov",id:"clip",shot_id:"one",duration_ms:2000};
const edit=(ops:unknown[],p:Project=blank())=>applyOps(p,ops,{oracle:fakeOracle}).then(r=>r.project);
const clip=(p:Project,index=0)=>p.shots[0].items[index] as VideoItem;
describe("studio contracts",()=>{
  it("publishes strict operations and full tool schemas for all 13 families",()=>{
    expect(studioFamilies.length).toBe(13);
    for(const name of studioFamilies){
      expect(OPS.get(name)?.group).toBe("studio");
      const s=describeTool(name);
      expect(s.kind).toBe("tool");
      expect(JSON.stringify(s.input_schema)).toContain('"project"');
    }
  });
  it("maps speed, source slip, gaps, split and ripple to frame times",async()=>{
    const op="cut_clips",item_id="clip";
    const p=await edit([{...add,in_point:1510,out_point:5510,speed:2},{op,action:"edit",item_id,slip_source:-10},
      {op:"add_marker",at_ms:2750,id:"m"},{op:"add_sound",id:"fx",src:"beat.wav",start_ms:2700},
      {op,action:"insert_gap",shot_id:"one",id:"gap",start_ms:1000,duration_ms:250,color:"#bbb"}]);
    expect([p.sounds[0].start_ms,p.markers[0].at_ms]).toEqual([2950,3000]);
    expect(clip(p,1).start_ms).toBe(1250);
    expect(videoSourceAt(clip(p,1),1250).src_ms).toBe(3500);
    const q=await edit([{op,action:"ripple_delete",item_id:"gap"},{op,action:"split_at",item_id,frame:15}],p);
    expect(q.shots[0].items.map(it=>[it.start_ms,it.end_ms])).toEqual([[0,500],[500,1000],[1000,2000]]);
    expect([q.sounds[0].start_ms,q.markers[0].at_ms]).toEqual([2700,2750]);
    expect(videoSourceAt(clip(q,1),500).src_ms).toBe(2500);
  });
  it("integrates ramps, holds, ping-pong and source reversal",async()=>{
    const p=await edit([
      {...add,speed_ramp:[{t:0,speed:1,ease:"linear"},{t:2000,speed:3}],reverse:true,out_point:6000},
      {...add,id:"loop",in_point:100,out_point:600,loop_mode:"ping_pong",loop_count:4},
      {...add,id:"hold",freeze_frame:{at_ms:360,duration_ms:500},time_offset:120},
    ]);
    expect(clip(p).pieces).toHaveLength(60);
    expect(videoSourceAt(clip(p),1000).src_ms).toBeCloseTo(4500,0);
    expect(videoSourceAt(clip(p,1),750).src_ms).toBe(350);
    expect(clip(p,2).end_ms).toBe(620);
    expect(videoSourceAt(clip(p,2),530).src_ms).toBe(360);
    await expect(edit([{...add,speed_ramp:[{t:0,speed:16},{t:2000,speed:16}]}])).rejects.toThrow(/exceeds/);
  });
  it("composes fitted video, a grid and a shadowed PIP with frame-correct echoed cutouts",async()=>{
    const p=await edit([{...add,fit_mode:"blurred_bg_fit",reframe_crop:{focus_x:.1,focus_y:.8,zoom:1.4}},
      {op:"cut_out",item_id:"clip",mode:"white_bg_key",style:"painted_halo",clone_count:3,
        clone_layout:{offset_x:15,offset_y:-2,scale_step:-.05,mirror_x:true},echo_delay_frames:3,opacity_falloff:.7},
      {op:"cut_clips",action:"split_screen",layout:"grid_2x2",shot_id:"one",clips:["a.mov","b.mp4","c.mov","d.mp4"],divider_width:4},
      {...add,id:"pip",action:"pip_window",x:80,y:400,width:300,height:200,border_width:6,corner_radius:15,inner_pan_x:1,
       shadow:{x:0,y:14,blur:14,opacity:.4,color:"#000"}}]);
    expect(mediaClock(clip(p,0),550,30)).toBe(350);
    expect(clip(p,1)).toMatchObject({flip_x:true,x:15,scale_x:.95,audio:{muted:true}});
    expect(p.shots[0].items[3]).toMatchObject({children:[{w:318,h:478},{x:322},{y:482},{x:322,y:482}]});
    expect(p.shots[0].items[4]).toMatchObject({children:[{w:288,h:188,reframe_crop:{focus_x:1}}]});
    const scene=JSON.stringify(sceneAtGlobal({project:p,media},550));
    expect(scene).toContain("clip@550");
    expect(scene).toContain("isolate");
  });
  it("makes 17 different moves affect pose, mask, visibility or path",async()=>{
    const p=await edit([add]),v=clip(p);
    for(const move of moves){
      const m=StudioMotionSchema.parse({move,duration_ms:200,count:4,index:1,speed_curve:"linear"});
      const sample=(t:number)=>{v.motions=[m];return JSON.stringify([motion(m,v,t,640,960,{}),motionFx(v,t,{},ident(),640,960),pathProgress(v,t,{})],
        (k,x)=>k==="p"?undefined:x);};
      expect(new Set([0,34,75,119,200].map(sample)).size,move).toBeGreaterThan(1);
    }
    const keys=[{t:0,v:2},{t:1,v:4},{t:2,v:4.01},{t:3,v:9}];
    for(let i=0;i<300;i++) expect(monotoneCubic(keys,i/100)).toBeLessThanOrEqual(monotoneCubic(keys,(i+1)/100));
    for(let i=0;i<=100;i++)expect(ease("settle",i/100)).toBeLessThanOrEqual(1);
  });
  it("stages all nine reveal shapes in a local inverse transform",()=>{
    for(const [i,shape] of revealShapes.entries()){
      const r=RevealSchema.parse({shape,duration_ms:200,strip_stagger_ms:20,geometry_dials:{strip_count:5,angle_deg:34}});
      const fx=revealFx(r,80,{},ident(),640,960);
      expect(fx.u!.shape).toBe(i);
      const progress=fx.u!.progress as number[];
      expect(progress[0]).toBeCloseTo(.4);
      if(shape.endsWith("_strips"))expect(progress[4]).toBe(0);
    }
  });
  it("keeps projected corners covered and carries instantaneous velocity across the cut",async()=>{
    const p=await edit([
      {op:"camera_and_motion",shot_id:"one",rotation_deg:10,pan_x:60,zoom:1.1,tilt_3d:{tilt_x_deg:7,tilt_y_deg:-10,fov_deg:45},overscan_clamp:true},
      {op:"transitions",to_shot_id:"two",type:"whip_throw",straddle_bias:"-5f/+6f",carry_velocity:true,direction_angle:45}]);
    const m=viewMatrix(cameraAt(p.shots[0],999,p.stage),640,960);
    const inv=inv3([m[0],m[4],m[12],m[1],m[5],m[13],m[3],m[7],m[15]]);
    for(const [x,y] of [[0,0],[640,0],[0,960],[640,960]]){
      const w=inv[6]*x+inv[7]*y+inv[8];
      const u=(inv[0]*x+inv[1]*y+inv[2])/w,v=(inv[3]*x+inv[4]*y+inv[5])/w;
      expect(u>=0&&v>=0&&u<=640&&v<=960).toBe(true);
    }
    const v=(i:number)=>activeSplice(p,2000+i*1000/30)!.splice.u.velocity as number[];
    expect(v(0)[0]).toBeGreaterThan(10);
    expect(v(0)[0]).toBeCloseTo(v(-1)[0],5);
    expect(v(0)[1]).toBeCloseTo(v(-1)[1],5);
    expect(activeSplice(p,2200)).toBeUndefined();
    for(const type of spliceTypes){
      const s=SpliceSchema.parse({id:"join",type,to_shot_id:"two"});
      const {pre,post}=spliceFrames(s,30);
      const join=activeSplice({...p,splices:[s]},2000-1000/30);
      if(type==="hard_cut")expect(join).toBeUndefined();
      else {expect(join?.splice.kind).toBe(type);expect(pre+post).toBeGreaterThan(0);}
    }
  });
  it("expands graded moving flicker strips and preserves the relative transition anchor",async()=>{
    const p=await edit([
      {op:"apply_macro",name:"flicker_stack",dials:{shot_id:"one",duration_ms:300,clips:["a.mov","b.mp4"],
        reveals:[{shape:"letterbox_bars"},{shape:"diagonal_band",duration_ms:80}],grade:{look_preset:"silver_gelatin"}}},
      {op:"transitions",to_shot_id:"two",type:"whip_throw",anchor_lock:"two"}]);
    expect(p.shots[0].items[1]).toMatchObject({reveal:{shape:"diagonal_band"},look:{look_preset:"silver_gelatin"}});
    expect(p.splices![0].start_ms).toBe(2000);
    const q=await edit([{op:"cut_clips",action:"insert_gap",shot_id:"one",start_ms:1200,duration_ms:160}],p);
    expect(q.splices![0].start_ms).toBe(2160);
  });
  it("expands all 21 graphic variants into unique, scene-ready layers",async()=>{
    const p=await edit(graphicCases("media.mov").map((graphic,i)=>({op:"cards_shapes_and_graphics",shot_id:"one",id:"test"+i,width:480,height:230,graphic})));
    const ids:string[]=[];
    walkItems(p.shots[0].items,it=>ids.push(it.id));
    expect(p.shots[0].items.length).toBe(21);
    expect(new Set(ids).size).toBe(ids.length);
    expect(JSON.stringify(sceneAtGlobal({project:p,media},730))).toContain("CONFIRMED");
  });
});
