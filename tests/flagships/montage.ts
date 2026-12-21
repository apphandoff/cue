import {Cut,type Desk,type Fields} from "./session.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {contentHash} from "../../src/media/frames.js";
import type {exportVideo} from "../../src/media/export.js";

// Elsewhere. Two glances in the same room, with a whole journey between them.
export function montage(desk:Desk){
  const f=new Cut(desk,"showcase-1-montage");
  const ms=(frame:number)=>Math.round(frame*1000/30);
  f.add("world",{camera:[
    [0,1.04,0,0,0],[29,1.085,-.012,.002,0],[40,1.22,-.055,.02,-2],
    [62,1.084,-.018,0,0],[138,1.12,.014,-.018,0],[170,1.34,.02,.04,3],
    [200,1.06,0,0,0],[285,1.14,-.017,.015,-1],[343,1.065,0,0,0],
    [378,1.29,.022,-.024,1.8],[399,1.04,0,0,0],[463,1.04,0,0,0],
    [483,1.24,.055,0,1.5],[534,1.065,.01,0,0],[615,1.105,-.026,.01,-.4],
    [663,1.31,0,-.055,-2],[688,1.09,0,0,0],[765,1.19,-.01,-.04,0],
    [794,1.045,0,0,0],[840,1.015,0,0,0],
  ].map(([frame,scale,x,y,rotation])=>({at_ms:ms(frame),scale,xy:[x,y],rotation}))});
  function take(name:string,end:number,n:number,in_point:number,options:Fields={},throwAngle?:number){
    const t=f.length;
    f.view(name,ms(end)-t);
    f.take("v_"+name,n,{in_point,...options});
    f.on("color_grade_and_looks",{look_preset:"teal_warm_skin",look_strength:.48,skin_protect:.97,
      exposure:n===7?.34:n===6?.22:0,vibrance:.2,contrast:n===7?1.68:1.105,vignette:{intensity:.22},
      ...(n===7?{temperature:.095,tint:.054,saturation:1.18,contrast_pivot:.425}:{})});
    if(throwAngle!==undefined){
      f.add("transitions",{to_shot_id:name,type:"whip_throw",carry_velocity:true,
        straddle_bias:"-4f/+4f",duration_ms:267,direction_angle:throwAngle,blur_strength:.8});
      f.sound("whoosh",t,-16);
    }
  }
  const gaze={focus_x:.5,focus_y:.27,screen:[.46,.39],zoom:2.05};
  take("look",36,7,4080,{reframe_crop:gaze});
  take("portico",153,12,0,{speed_ramp:[{t:0,speed:2.8},{t:1450,speed:1.16},{t:3900,speed:2.6}]});
  take("gate",167,12,12500,{reframe_crop:{zoom:1.4,focus_y:.37}});
  take("road",261,6,9800,{speed_ramp:[{t:0,speed:2.4},{t:1010,speed:1.06},{t:3133,speed:1.47}]},-85);
  f.cause("flight","cut",ms(182),{lead_ms:174,settle_ms:240,tail_ms:480,mass:1.8,direction:[0,-1]});
  f.cause("vanish","camera",ms(249),{lead_ms:90,settle_ms:198,tail_ms:300,mass:.44});
  f.on("text_and_captions",{id:"title",content:"Elsewhere",font_family:"Space Grotesk",font_size:"8%",
    font_weight:700,letter_spacing:"-0.064em",alignment:"center",vertical_alignment:"center",color:"#fff3cb",
    track:{attach:[.5,.52],start_ms:ms(176),end_ms:ms(265),birth:{cause:"flight",from_scale:.16,overshoot:.025},
      release:{cause:"vanish",travel:[0,-.67],depth:.24}}});
  f.sound("tick",ms(182),-14);
  take("roofs",301,2,4300,{speed:1.9,reframe_crop:{focus_x:.59,screen:[.5,.5]}});
  take("drive",358,1,2730,{speed:1.44});
  take("door",378,3,1500,{reframe_crop:{focus_x:.545,zoom:1.36,screen:[.5,.4]}});
  take("profile",394,5,800,{reframe_crop:{focus_x:.54,focus_y:.33,zoom:1.37,screen:[.46,.415]}});
  take("back",479,7,5767,{reframe_crop:gaze});
  f.quiet(ms(399),ms(463));
  take("orbit",572,3,7400,{speed:1.71},177);
  take("garden",638,2,14120,{speed:1.49});
  take("street",660,1,14800,{speed:2});
  take("runway",752,6,18670,{speed_ramp:[{t:0,speed:2.6},{t:1670,speed:.98},{t:3067,speed:2.1}]},-92);
  take("otherSide",789,12,20210,{speed:1.96});
  take("here",900,7,8960,{reframe_crop:{...gaze,screen:[.52,.39],zoom:1.62}});
  f.quiet(ms(840),ms(900));
  f.music("rush",-4,{hard_mute_drop:[{at_ms:ms(394),resume_ms:ms(478),ramp_ms:25}]});
  return f;
}

// The outgoing street ends at frame 660. Its velocity is sampled by the
// four incoming handle frames even though its image stops at frame 659.
export async function proveLocalEdit(f:Cut,master:Awaited<ReturnType<typeof exportVideo>>){
  const name="before-throw",project=f.project;
  const read=()=>JSON.parse(fs.readFileSync(path.join(project,"project.json"),"utf8"));
  const snapshot=read();
  const hashes=(v:typeof master)=>v.chunk_render_cache.segments.map(({key})=>
    contentHash(path.join(project,".cue","cache","chunks",key+".h264")));
  const before=hashes(master);
  await f.request("save_checkpoint",{name});
  try{
    await f.request("apply_edits",{measure:false,ops:[
      {op:"cause",id:"push",trigger:"camera",impact_ms:20000,lead_ms:0,settle_ms:550,tail_ms:1450,mass:3,direction:[0,-1]},
      {op:"add_animation",item_id:"v_street",prop:"y",from_delta:0,to_delta:-58,start_ms:0,end_ms:733,ease:"linear"},
    ]});
    const start=performance.now();
    const edited:typeof master=await f.request("export_video",{output_path:path.join(project,"local-edit.mp4")});
    const elapsed_ms=performance.now()-start;
    const after=hashes(edited),cache=edited.chunk_render_cache;
    const changed=cache.segments.filter((_,i)=>before[i]!==after[i]).map(s=>s.start);
    assert.equal(after.length,15);
    assert.deepEqual(changed,[600,660]);
    assert.deepEqual(cache.segments.filter(s=>!s.hit).map(s=>s.start),changed);
    assert.ok(cache.audio_hit&&edited.verify.ok&&edited.verify.decoded_frames===900);
    return {before,after,changed,elapsed_ms,sha256:contentHash(edited.path),cache};
  }finally{
    await f.request("revert_checkpoint",{name});
    assert.deepEqual(read(),snapshot);
  }
}
