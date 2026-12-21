import {Film,grade,dark,paper,asset,shorts,deliver,cue} from "./proof-v03-kit.js";
import path from "node:path";
import fs from "node:fs";
import assert from "node:assert/strict";
import {desk as client} from "./proof-v03-kit.js";

export function aerial(){
  const f=new Film("01-address","rush");
  f.scene("postcode",2000,{grade,camera:{zoom:1.12,continuous_drift:{speed:28,direction:90}}});
  f.video(1,{in_point:3060,fit_mode:"blurred_bg_fit",blurred_bg_dials:{blur_radius:84,dim_brightness:.38,desaturate:.64},
    speed_ramp:[{t:0,speed:.64},{t:600,speed:1.3},{t:1260,speed:3.8},{t:2000,speed:.61}]});
  f.enter(f.kicker("THE VIEW FROM ABOVE",405,{color:"$accent"}),"wipe");
  f.enter(f.hero("HOME",493,326,{stretch_y:1.05}),"slide",{distance:118});
  f.enter(f.italic("from here",1420,135,{color:"$ink"}),"slide",{delay_ms:100});
  f.hit("camera_shutter",230,-18);
  f.scene("crossing",2000,{grade});
  f.on("cut_clips",{action:"split_screen",layout:"top_bottom",divider_width:7,divider_color:"$accent",duration_ms:2000,
    clips:[{src:f.src(2),in_point:6100,muted:true,auto_normalize:true},{src:f.src(12),in_point:4400,muted:true,auto_normalize:true}]});
  f.splice("whip_throw",{direction_angle:89,straddle_bias:"-3f/+4f"});
  f.hit("whoosh",10,-14);
  f.scene("arrival",2000,{grade,camera:{zoom:1.14,continuous_drift:{speed:22,direction:-14}}});
  f.video(3,{in_point:3050,speed_ramp:[{t:0,speed:2.5},{t:600,speed:.85},{t:2000,speed:.65}]});
  f.scrim(.83,50);
  const inset=f.pip(6,104,1070,872,438,{start_ms:100,in_point:6000,inner_pan_y:-.12,
    corner_radius:12,shadow:{x:9,y:23,opacity:.38,blur:42,color:"#0c1f21"}});
  f.enter(inset,"split_reveal",{duration_ms:235,split_shape:"rectangle"});
  f.enter(f.italic("to there.",1554,138,{color:"$accent"}),"slide",{delay_ms:170});
  f.hit("shimmer",220,-22);
  f.score();return f;
}

export const hinge={
  split_mask:{line:"curved",at:[.50,.292],angle_deg:1.5,amplitude:.012},hinge_pivot:[.35,.302],
  open_angle:[{t:0,v:0},{t:420,v:0,ease:"settle"},{t:660,v:-43},{t:1490,v:-48,ease:"settle"},{t:1720,v:0}],
  interior_fill:{angle_deg:82,colors:["$glow","#60270e"]},edge_ao_shadow:{width_px:16,opacity:.61},
};
export const white={mode:"white_bg_key",threshold:.586,softness:.052,edge_choke:1.2,edge_feather:.88};
export function isolation(){
  const f=new Film("02-afterimage","post");
  f.scene("echo",1600,{ground:{type:"studio_vignette",center_color:"#8aaba2",edge_color:"$bg"},grade});
  f.kicker("A STUDY IN MOTION",135,{color:"$ink"});
  f.hero("ECHO",233,343,{placement_plane:"behind_subject",stretch_y:1.11});
  const walk=f.video(4,{in_point:2990,reframe_crop:{zoom:1.88,focus_y:.45},x:-162});
  f.cut(walk,"natural",{clone_count:3,clone_layout:{offset_x:243,offset_y:33,scale_step:-.03},echo_delay_frames:3,opacity_falloff:.72,tint_color:"#7cb4ab4d"});
  f.hit("pop",94,-17);
  f.scene("paint",1500,{ground:{type:"textured_color",color:"$surface",mottle:.1}});
  f.cut(f.video(15,{in_point:220,reframe_crop:{zoom:1.69,focus_y:.282}}),"painted_halo",
    {halo_dials:{halo_color:"$accent",halo_width_px:22,brush_roughness:.77}});
  f.enter(f.italic("again",1260,199,{color:"$ink",drop_shadow:{offset_x:4,offset_y:10,blur_px:18,color:"#0f0b15",opacity:.85}}),"slide");
  f.hit("crack",40,-18);
  f.scene("pulse",1200,{ground:dark});
  f.cut(f.video(7,{in_point:3260}),"glowing_silhouette",{silhouette_dials:{glow_intensity:1.52,glow_radius:44,fill_color:"#feeccd",glow_color:"$accent"}});
  f.kicker("A TRACE OF LIGHT",1582,{color:"$bg"});
  f.scene("glass",1500,{grade});
  f.video(8,{in_point:5470});
  f.cut(f.video(5,{in_point:3460}),"translucent_glass",{edge_feather:2,light_wrap:{radius_px:12,intensity:.72}});
  f.splice("rack_focus_cut",{duration_ms:220});
  f.hit("shimmer",85,-20);
  f.scene("inside",2200,{ground:{type:"studio_vignette",center_color:"#b4c5b5",edge_color:"#4f7e74"},grade});
  f.hero("OPEN",198,335,{placement_plane:"behind_subject",color:"$ink"});
  f.cut(f.video(18,{in_point:350,reframe_crop:{zoom:2.45,focus_y:.383}}),"natural",{...white,...hinge});
  f.hit("tick",423,-12);
  f.hit("crack",1698,-20);
  f.score();return f;
}

export const shutters=[
  {shape:"letterbox_bars",geometry_dials:{height:1090},travel_direction:"center_out"},
  {shape:"diagonal_band",geometry_dials:{angle_deg:-30,width:2360,height:790},travel_direction:"up"},
  {shape:"vertical_strips",geometry_dials:{strip_count:4,strip_gap_px:38,height:1260},travel_direction:"down"},
].map(x=>({...x,duration_ms:190,from:.46,speed_curve:"expo_out",lock_to_screen:true,feather_px:1.1}));

export function outdoor(){
  const f=new Film("03-stride","rush");
  f.scene("arch",1500,{grade,camera:{zoom:1.08,continuous_drift:{speed:23,direction:-45}}});
  f.video(12,{in_point:5100,speed:1.45});
  f.scrim(.71,42);
  f.graphic("viewfinder_hud",62,90,956,1736,{label_text:"REC",stroke_width:3.5});
  f.enter(f.hero("STRIDE",1345,273),"wipe");
  f.hit("camera_shutter",120,-16);
  f.scene("shutter",2100,{grade,ground:{type:"studio_vignette",center_color:"#375855",edge_color:"$bg"}});
  f.macro("flicker_stack",{clips:[8,12,6].map(i=>({src:f.src(i),src_in_ms:1180})),
    cadence_frames:[7,6,5,8,5,6],duration_ms:2100,grade:{look_preset:"high_contrast_bw",skin_protect:.62,saturation:.08},reveals:shutters});
  f.kicker("ONE FOOT",205,{color:"$accent",placement_plane:"behind_subject"});
  f.hero("AFTER",293,310,{placement_plane:"behind_subject",color:"$ink",stretch_y:1.12});
  const step=f.cut(f.video(19,{in_point:690,reframe_crop:{zoom:2.94,focus_y:.413}}));
  f.color(step,{exposure:.28,shadows:.09,skin_protect:.8});
  f.splice("silhouette_flash",{duration_ms:133,glow_radius:28,flash_color:"$accent"});
  f.hit("crack",25,-19);
  f.scene("footstep",900,{grade,camera:{zoom:1.09,continuous_drift:{speed:26,direction:176}}});
  // The upper portion has burned-in titles, so cut to a moving detail of the steps.
  f.video(13,{in_point:2410,reframe_crop:{zoom:2.24,focus_y:1}});
  f.splice("whip_throw",{direction_angle:84,straddle_bias:"-3f/+4f"});
  f.hit("whoosh",0,-13);
  f.scene("through",1500,{grade});
  f.video(16,{in_point:3850});
  f.scrim(.65,40);
  f.enter(f.italic("the other.",1550,165,{color:"$ink"}),"slide",{distance:106});
  f.hit("tick",65,-15);
  f.score();return f;
}

export function desk(){
  const f=new Film("04-takes","ink");
  const white="$surface";
  f.scene("first",2200,{camera:{punch_in:[{at_ms:1100,zoom:1.24,pan_y:-49}]}});
  f.video(14,{in_point:2220});
  f.scrim(.95,54);
  const lock={color:white,shared_word_lock:"takes",font_family:"Inter",font_weight:570,inline_spans:[{word_index:0,size:154,font_family:"Fraunces",italic:true,weight:640,color:"$glow"}]};
  f.add("update_asset",{item_id:f.enter(f.type("three",1310,112,{...lock,end_ms:860}),"slide"),pinned:true});
  f.add("update_asset",{item_id:f.type("three takes.",1310,112,{...lock,start_ms:860}),pinned:true});
  f.graphic("focus_box",319,428,443,536,{style:"corner_brackets",color:white,flicker:true,stroke_width:6,duration_ms:216},{start_ms:640});
  f.hit("camera_shutter",1096,-14);
  f.scene("proof",2200,{ground:paper,camera:{zoom:1.048}});
  f.splice("rack_focus_cut",{duration_ms:200});
  f.kicker("RUSHES   /   09",149);
  const doc=f.graphic("archival_document",112,343,856,1160,{title:"The long take",src:{src:f.src(9),in_point:2400,reframe_crop:{focus_y:.34}},
    body:"Thirty-three seconds at the desk.\nOne thought worth keeping.",paper_color:"#f4deb6",tilt_deg:-4,elevation:1.22});
  f.enter(doc,"rotate_swing",{duration_ms:250,from_to_values:{rotate_from:10,rotate_to:0,opacity_from:1}});
  f.graphic("highlighter_sweep",63,741,589,55,{color:"#f6d23a",duration_ms:236,rough_edge:.79,blend_mode:"multiply"},{parent_id:doc,start_ms:530});
  f.enter(f.graphic("verdict_stamp",565,1217,332,142,{text:"SELECT",color:"$accent",rotation_deg:-13},{start_ms:1100}),"slam");
  f.hit("boom",1160,-18);
  f.scene("length",2100,{ground:dark});
  f.kicker("TAKE LENGTH   /   SECONDS",224,{color:"$glow"});
  f.italic("how long?",361,150,{color:white});
  f.graphic("bar_chart",121,768,838,627,{values:[33.5,18.1,7.5],labels:["33.5 s","18.1 s","7.5 s"],color:white,accent_color:"$glow",stagger_ms:142,duration_ms:247});
  for(const t of [95,237,379])f.hit("tick",t,-18);
  f.scene("short",2500);
  f.video(17,{in_point:2510});
  f.splice("whip_throw",{direction_angle:90});
  f.scrim(.97,56);
  f.graphic("checklist",174,1260,740,338,{items:["One idea","A clean cut","Room to breathe"],checked_indices:[0,1,2],color:white,
    accent_color:"$glow",duration_ms:197,stagger_ms:326,stroke_width:7});
  f.hit("tick",720,-17);
  f.score([[6200,6500]]);return f;
}

export const surface=[{type:"halftone",angle_deg:45,dot_pitch_px:5.6,strength:.3},
  {type:"stop_motion_boil",hold_frames:3,jitter_px:1.1,seed:7}];
const crt={type:"crt_screen",barrel_warp:.07,scanline_opacity:.18,scanline_pitch:3,phosphor_glow:.18};
export async function twins(){
  const f=new Film("contact-print","post");
  f.add("world",{camera:[{at_ms:0,scale:1.14,xy:[-.03,0]},{at_ms:2200,scale:1.05,xy:[0,0]},
    {at_ms:3740,scale:1.09,xy:[.014,0]},{at_ms:6000,scale:1.16,xy:[.022,0]}]});
  f.scene("negative",2633,{grade:{look_preset:"cinema_kodak",skin_protect:.85,look_strength:.48}});
  f.video(23,{in_point:580},"roll_a");
  f.scrim(.87,56,"bottom","$bg");
  f.add("cause",{id:"turn",impact_ms:2633,trigger:"time",lead_ms:184,settle_ms:242,tail_ms:530,mass:.63});
  f.on("text_and_captions",{id:"title",content:"First",font_size:"8%",color:"$ink",alignment:"center",
    font_family:"Fraunces",font_weight:550,italic:true,vertical_alignment:"center",
    track:{end_ms:6000,attach:[.5,.676],material:"paper"}});
  f.scene("positive",3367,{grade:{look_preset:"cinema_kodak",skin_protect:.85,look_strength:.48}});
  f.video(12,{in_point:3230},"roll_b");
  f.scrim(.87,56,"bottom","$bg");
  f.on("text_and_captions",{id:"caption",content:"light",font_size:"9%",color:"$accent",alignment:"center",
    font_family:"Fraunces",font_weight:800,vertical_alignment:"center",
    track:{attach:{item_id:"title",anchor:"baseline",offset:[0,.068]},birth:{cause:"turn",from_scale:.77}}});
  await f.build();
  const saved=await cue<{path:string}>(f.project,"save_space",{name:"two_rolls",overwrite:true,slots:[
    {name:"reels",type:"video[]",bind:["roll_a","roll_b"].map(item_id=>({item_id,field:"src"}))},
    {name:"titles",type:"text[]",bind:["title","caption"].map(item_id=>({item_id,field:"content"}))},
    {name:"tone",type:"color",bind:[{token:"$accent"}]},
  ]});
  const json=fs.readFileSync(saved.path,"utf8");
  assert.ok(!json.includes("test-onto"));
  fs.mkdirSync(shorts,{recursive:true});
  fs.copyFileSync(saved.path,path.join(shorts,"two-rolls.space.json"));
  let structure:string|undefined;
  for(const [name,clips,titles,tone] of [
    ["05-space-am",[23,12],["First","light"],"#f7d855"],
    ["06-space-pm",[20,21],["Last","orders"],"#a0ffea"],
  ] as const){
    const copy=new Film(name,"post");
    copy.length=f.length;
    const root=copy.project;
    const reels=clips.map(i=>asset(root,i));
    await client.call("clone_space",{space:saved.path,path:root,overwrite:true});
    await cue(root,"bind_slots",{bindings:{reels,titles,tone}});
    copy.ops=[];
    copy.score();
    await cue(root,"apply_edits",{measure:false,ops:copy.ops});
    await cue(root,"save_checkpoint",{name:"master"});
    let normalized=fs.readFileSync(path.join(root,"project.json"),"utf8");
    for(const [index,value] of [...reels,...titles,tone].entries()){
      assert.ok(normalized.includes(JSON.stringify(value)));
      normalized=normalized.replaceAll(JSON.stringify(value),JSON.stringify("slot-"+index));
    }
    if(structure)assert.deepEqual(JSON.parse(normalized),JSON.parse(structure));
    structure=normalized;
    if(!process.argv.includes("--build")){
      await deliver(copy);
      if(clips[0]===20)await client.compareTheme(root,"positive",1200,
        {accent:"#ffae63",bg:"#52162a",ink:"#fff0d4"},path.join(shorts,name+"-theme-ab.png"));
    }
  }
}
export function wide(){
  const f=new Film("07-circuit","post",2592,864);
  f.scene("lucky",3000,{ground:{type:"studio_vignette",center_color:"#37656c",edge_color:"#0f2732"}});
  f.video(6,{in_point:3100,opacity:.55});
  f.scrim(.86,74,"bottom","$bg");
  f.kicker("THE LONG WAY",175,{x:110,max_width:694,color:"$surface"});
  f.kicker("HOME   /   01",175,{x:1788,max_width:694,color:"$surface"});
  f.hero("LUCKY",289,306,{x:110,max_width:694,color:"$ink"});
  f.hero("BREAK",289,306,{x:1788,max_width:694,color:"$ink"});
  f.video(11,{in_point:520,plane:"subject",fit_mode:"contain",x:660,y:90,w:1290,h:731});
  f.hit("shimmer",185,-15);
  f.scene("turn",3000,{ground:dark,effects:[...surface,crt]});
  f.video(2,{in_point:3060,opacity:.49});
  f.scrim(.72,84,"bottom","$bg");
  f.kicker("THE ROAD",175,{x:110,max_width:694});
  f.kicker("BACK   /   02",175,{x:1788,max_width:694});
  f.hero("YOUR",276,344,{x:110,max_width:694});
  f.hero("TURN",276,344,{x:1788,max_width:694});
  f.video(10,{plane:"subject",fit_mode:"contain",x:682,y:82,w:1228,h:690});
  f.splice("whip_throw",{direction_angle:0,blur_strength:.6});
  f.hit("whoosh",20,-18);
  f.score();return f;
}
