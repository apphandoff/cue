import path from "node:path";
import fs from "node:fs";
import assert from "node:assert/strict";
import {Film,cue,out,paper,shutter,themes,type Fields} from "./proof-v03-kit.js";
import {hinge,white} from "./proof-v03-shorts.js";

const stock={type:"textured_color",color:"$bg",mottle:.19,noise:.062,speckle:.07};
const letter={...paper,dot_size_px:1.15,dot_opacity:.13};
const amber={look_preset:"cinema_kodak",skin_protect:.91,contrast:1.073,look_strength:.56,temperature:.07,vignette:{intensity:.22}};
const ink={type:"halftone",angle_deg:45,dot_pitch_px:6.9,strength:.35};
const bleed={type:"light_leak",color:"$accent",direction:17,intensity:.29,pulse_speed:.76};
const paperGrain={type:"texture_overlay",texture:"paper_fiber",opacity:.15,blend_mode:"overlay",fps_cycle:9,seed:581};
const stencil={type:"stop_motion_boil",hold_frames:3,jitter_px:1.23,seed:31};
const tube={type:"crt_screen",barrel_warp:.074,scanline_pitch:3.7,flicker_hz:9,phosphor_glow:.25,scanline_opacity:.238};
const offset={offset_x:15,offset_y:25,blur_px:47,color:"#1c130c",opacity:.43};
const textShadow={...offset,offset_x:0,offset_y:9,opacity:.62,blur_px:20};
const left={alignment:"left",x:178,max_width:781},right={...left,x:1068,max_width:687};
const parallax=(...points:number[][])=>({zoom:1,continuous_drift:{speed:0},
  spline_journey:points.map(([t,pan_x,pan_y,zoom,rotation_deg=0])=>({t,pan_x,pan_y,zoom,rotation_deg}))});
function photo(f:Film,i:number,t:number,x:number,y:number,w:number,h:number,tilt_deg:number,z:number,caption?:string,crop?:Fields){
  const src={src:f.src(i),in_point:t,reframe_crop:crop};
  return f.graphic(caption?"polaroid_card":"photo_card",x,y,w,h,{src,border_width:20,corner_radius:3,border_color:"$surface",tilt_deg,
    shadow:offset,...(caption?{caption,caption_color:"$bg"}:{})},{layer_depth_z:z});
}
// Three cancelling waves, a double-ring date mark and a little sunrise.
function postmark(f:Film,x:number,y:number,size:number,color:string,start_ms=0){
  const d="M137 100 A83 83 0 1 0 303 100 A83 83 0 1 0 137 100 Z M151 100 A69 69 0 1 0 289 100 A69 69 0 1 0 151 100 Z "
    +"M174 120 H266 M188 133 H252 M197 120 A23 23 0 0 1 243 120 M220 56 V82 M183 72 L196 91 M257 72 L244 91 "
    +[76,100,124].map(v=>"M8 "+v+" q20 -16 40 0 t40 0 t40 0").join(" ");
  const id="postmark"+f.serial++;
  f.on("add_path",{id,x,y,w:size,h:size*200/310,d,view_box:[0,0,310,200],rotation_deg:-16,
    plane:"front",stroke_color:color,stroke_width:4.6,stroke_cap:"round",start_ms,opacity:.94});
  f.enter(id,"slam",{duration_ms:189,micro_shake:3});
  f.hit("crack",start_ms+99,-22);
}
function arc(f:Film,points:number[][],start_ms:number,color="$accent"){
  f.graphic("arrow_path",0,0,1920,1080,{points,color,head_style:"open",dash_pattern:[16,15],duration_ms:256,stroke_width:5.5},{start_ms});
}
export function stylized(){
  const f=new Film("stylized","post",1920,1080);
  f.scene("sunday",3750,{ground:stock,effects:[paperGrain,bleed],
    camera:parallax([0,-35,0,1.094,-.9],[1520,-14,-3,1.058,-.35],[3750,40,1,1.095,.74])});
  f.kicker("A POSTCARD   /   01",186,{...left,color:"$glow"});
  f.enter(f.hero("SUNDAY",276,267,{...left,stretch_y:1.24}),"slide",{distance:92,motion_blur:shutter});
  f.enter(f.italic("off duty.",638,188,{...left,color:"$glow"}),"slide",{delay_ms:481,distance:49});
  const b=photo(f,8,3420,1148,142,566,718,12,.9);
  f.color(b,{...amber,contrast:1.22,saturation:1.26,exposure:.17});
  const front=photo(f,12,970,1016,183,626,767,-6,-.57,"No fixed plans");
  f.enter(front,"rotate_swing",{delay_ms:225,from_to_values:{rotate_from:14,rotate_to:0}});
  postmark(f,1436,96,364,"$accent",1221);
  f.hit("camera_shutter",211,-18);

  f.scene("book",2500,{ground:letter,effects:[paperGrain,ink],camera:{zoom:1.07,continuous_drift:{speed:19,direction:158}}});
  f.video(10,{in_point:622,plane:"subject",x:-99,y:113,w:1190,h:854,fit_mode:"contain",layer_depth_z:-.91});
  f.kicker("08   /   00",267,{...right,color:"$accent"});
  f.enter(f.type("I closed",372,137,{...right,color:"$bg",font_weight:680}),"slide");
  f.enter(f.italic("the book.",526,149,{...right,color:"$bg"}),"slide",{delay_ms:295});
  f.graphic("hand_drawn_mark",1067,719,545,69,{mark:"underline",color:"$accent",roughness:.66,stroke_width:10,duration_ms:225},{start_ms:713});
  f.splice("rack_focus_cut");f.hit("tick",856,-15);
  f.scene("dice",2500,{ground:stock,effects:[ink,stencil],camera:{zoom:1.063,continuous_drift:{speed:20,direction:10}}});
  f.video(11,{in_point:390,plane:"subject",x:785,y:149,w:1228,h:766,fit_mode:"contain",layer_depth_z:-.76});
  f.kicker("08   /   05",267,{...left,color:"$glow"});
  f.enter(f.type("Left the rest",375,116,{...left}),"slide",{direction:"left",distance:136});
  f.enter(f.italic("to chance.",513,160,{...left,color:"$glow"}),"slide",{direction:"left",delay_ms:202});
  f.splice("whip_throw",{direction_angle:3});f.hit("whoosh",6,-16);

  f.scene("daydream",2500,{ground:{type:"studio_vignette",center_color:"#b1b78d",edge_color:"$bg"},grade:amber,
    effects:[{...ink,strength:.27},paperGrain],camera:{zoom:1.05,continuous_drift:{speed:15,direction:91}}});
  f.hero("DAY",343,302,{x:127,max_width:523,placement_plane:"behind_subject",color:"$ink"});
  f.hero("DREAM",343,302,{x:1129,max_width:671,placement_plane:"behind_subject",color:"$ink"});
  f.cut(f.video(18,{in_point:364,x:530,y:-95,w:824,h:1465,reframe_crop:{zoom:2.45,focus_y:.383}}),"natural",
    {...white,...hinge,open_angle:[{t:0,v:0},{t:388,v:0,ease:"settle"},{t:620,v:-49},{t:1950,v:-52,ease:"settle"},{t:2190,v:0}]});
  arc(f,[[362,321],[420,155],[740,134],[897,273]],528,"$glow");
  f.hit("pop",448,-17);f.hit("tick",2158,-17);
  f.scene("route",5000,{ground:letter,effects:[paperGrain],camera:parallax(
    [0,-359,-44,1.785,-3],[1283,-258,8,1.549,-1],[2610,28,36,1.195,1.1],[3980,315,-21,1.64,3],[5000,385,-53,1.84,3.4])});
  f.graphic("basic_shapes",283,182,1310,691,{shape:"hollow_ring",stroke:{color:"$accent",width_px:5},dash:[11,14]},{plane:"behind_subject",layer_depth_z:1.3});
  photo(f,3,3010,196,234,554,570,-7,.24);
  photo(f,19,680,727,133,487,749,3,-.39,undefined,{zoom:1.6,focus_y:.58});
  photo(f,8,920,1174,285,580,564,7,.45);
  f.hit("whoosh",3475,-24,{pan:.47});
  f.splice("rack_focus_cut",{duration_ms:212});
  f.hit("camera_shutter",86,-19);f.hit("tick",2491,-17);f.hit("camera_shutter",4401,-23);

  f.scene("street",2500,{grade:amber,effects:[bleed],camera:{zoom:1.09,continuous_drift:{speed:31,direction:79}}});
  f.video(6,{in_point:13310,speed:1.38});
  f.scrim(.86,58,"left","$bg");
  f.kicker("11   /   30",323,{...left,color:"$glow"});
  f.enter(f.italic("Your street.",456,146,{...left,drop_shadow:textShadow}),"wipe");
  f.splice("whip_throw",{direction_angle:8,straddle_bias:"-3f/+4f"});
  f.hit("whoosh",0,-17);
  f.scene("counter",3750,{grade:amber,effects:[{...bleed,direction:165,intensity:.18}],
    camera:parallax([0,-83,-22,1.129],[2250,-36,3,1.086],[3750,-3,22,1.127])});
  f.video(23,{in_point:170,speed:.57});
  f.scrim(.97,69,"left","$bg");
  f.kicker("12   /   10",217,{...left,color:"$glow"});
  f.enter(f.italic("Your usual",334,141,{...left,drop_shadow:textShadow}),"slide");
  f.enter(f.type("coffee.",502,178,{...left,drop_shadow:textShadow}),"wipe",{delay_ms:417});
  f.hit("shimmer",518,-22);

  f.scene("line",2500,{ground:stock,grade:amber,effects:[tube],camera:{zoom:1.041,continuous_drift:{speed:12,direction:-91}}});
  const phone=photo(f,20,11420,327,107,550,846,-2,-.42);
  f.color(phone,{look_preset:"split_tone_film",skin_protect:.95,look_strength:.51});
  f.kicker("16   /   30",242,{...right,color:"$glow"});
  f.enter(f.type("I called",380,122,right),"slide");
  f.enter(f.italic("your place.",528,133,{...right,color:"$glow"}),"slide",{delay_ms:230});
  f.splice("glitch_cut",{duration_ms:135});f.hit("glitch",37,-20);
  f.scene("message",2500,{effects:[{...tube,scanline_opacity:.18},bleed],grade:{...amber,saturation:.68},camera:{zoom:1.16,continuous_drift:{speed:23,direction:178}}});
  f.video(21,{in_point:3450,reframe_crop:{zoom:1.18,focus_x:.62,focus_y:.375}});
  f.scrim(.9,59,"left","$bg");
  f.enter(f.italic("No answer.",624,133,{...left,drop_shadow:textShadow}),"wipe",{delay_ms:288});
  f.hit("tick",288,-20);
  f.scene("endofday",2500,{ground:letter,effects:[stencil,ink],camera:{zoom:1.085,continuous_drift:{speed:20,direction:59}}});
  f.cut(f.video(5,{in_point:4330,x:75,y:-96,w:1260,h:1277,reframe_crop:{focus_x:.526}}),"monochrome_print",
    {drop_shadow:{distance_px:18,angle:114,blur_px:23,color:"#390d0b",opacity:.32}});
  f.kicker("18   /   05",300,{...right,color:"$accent"});
  f.enter(f.italic("So I wrote",405,129,{...right,color:"$bg"}),"slide");
  f.enter(f.type("instead.",548,149,{...right,color:"$bg"}),"slide",{delay_ms:356});
  f.splice("rack_focus_cut",{duration_ms:211});
  f.hit("tick",382,-17);

  f.scene("collection",3750,{ground:stock,effects:[paperGrain,{...bleed,direction:135,intensity:.2}],
    camera:parallax([0,0,0,1.018],[1475,-37,-19,1.084,-1.9],[3750,38,8,1.135,2])});
  f.macro("stagger_cards",{layout:"fan",width:591,height:628,spread_angle:27,duration_ms:250,stagger_ms:187,
    items:[{src:f.src(8),src_in_ms:1930},{src:f.src(23),src_in_ms:130,speed:.6},{src:f.src(12),src_in_ms:4706}]});
  f.pin(f.kicker("SUNDAY   /   THREE PRINTS ENCLOSED",105,{color:"$ink"}));
  f.enter(f.graphic("verdict_stamp",1231,711,405,151,{text:"BY AIR",rotation_deg:-12,color:"$accent",border_style:"double"},
    {start_ms:1810,layer_depth_z:-.5,layer_order:22}),"slam");
  for(const t of [81,268,455])f.hit("tick",t,-19);
  f.hit("crack",1930,-15);

  f.scene("postcard",3750,{ground:letter,effects:[paperGrain,stencil],
    camera:parallax([0,-45,-17,1.126,1.35],[1610,-12,-5,1.045,.05],[3750,30,7,1.076,-.52])});
  photo(f,2,4260,138,142,751,798,-5,.62,"Sunday, in the end.");
  f.kicker("POST CARD",183,{...right,color:"$accent"});
  f.type("Wish you",339,139,{...right,font_weight:600,color:"$bg"});
  f.enter(f.italic("were here.",501,143,{...right,color:"$accent"}),"wipe",{delay_ms:305});
  postmark(f,1277,694,410,"$bg",1321);
  f.hit("camera_shutter",347,-22);

  f.scene("invitation",2500,{grade:amber,effects:[bleed,{...ink,strength:.19}],camera:{zoom:1.068,continuous_drift:{speed:15,direction:38}}});
  f.video(1,{in_point:8051,speed:.71});
  f.scrim(.95,100,"bottom","$bg");
  f.enter(f.italic("Next Sunday?",508,215,{drop_shadow:textShadow}),"slide",{delay_ms:182});
  f.kicker("I’LL GET THE COFFEE.",794,{color:"$glow",drop_shadow:textShadow,start_ms:1248});
  f.splice("rack_focus_cut",{duration_ms:242});
  f.hit("shimmer",1205,-23);
  f.score([[24984,25620],[27370,27490]],-4);
  if(f.length!==40000)throw new Error("postcard timing "+f.length);
  return f;
}

export async function reskin(f:Film){
  const project=f.project,shot_id="postcard",time_ms=2480;
  const tokens={bg:"#301c63",surface:"#bfe1f7",ink:"#fee7ad",accent:"#a61d50",glow:"#2199be",font_body:"Inter",grain_intensity:.043};
  const output_path=path.join(out,"v0.3-showcase-3-theme-ab.png");
  try{
    await cue(project,"swap_theme",{tokens});
    const ab=await cue<{changed_fraction:number;identical:boolean}>(project,"render_ab",{shot_id,time_ms,output_path,checkpoint_a:"master"});
    console.log("swap_theme",ab);
    assert.ok(!ab.identical&&ab.changed_fraction>.35);
    fs.writeFileSync(path.join(project,"theme-ab.json"),JSON.stringify({shot_id,time_ms,tokens,ab},null,2));
  }finally{
    await cue(project,"revert_checkpoint",{name:"master"});
    assert.equal(JSON.parse(fs.readFileSync(path.join(project,"project.json"),"utf8")).tokens.bg,themes.post.bg);
  }
}
