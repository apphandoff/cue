import {Film,grade,dark,shutter,type Fields} from "./proof-v03-kit.js";
import {shutters,white} from "./proof-v03-shorts.js";

const shadow={offset_x:0,offset_y:6,blur_px:22,color:"#041113",opacity:.68};
const tone={...grade,look_strength:.65,vignette:{intensity:.24}};
const asphalt={type:"studio_vignette",center_color:"#32585c",edge_color:"#0a191c"};
const path=(f:Film,points:number[][],width=8,opts:Fields={})=>f.graphic("arrow_path",0,0,1080,1920,
  {points,head_style:"open",color:"$accent",duration_ms:252,stroke_width:width},opts);

// Two bars per decision, with the missing downbeat at 7.5 seconds.
export function montage(){
  const f=new Film("montage","rush");
  f.scene("challenge",1500,{grade,camera:{zoom:1.07,continuous_drift:{speed:16,direction:90}}});
  f.video(16,{in_point:5100,reframe_crop:{zoom:1.45,focus_y:.41}});
  f.graphic("viewfinder_hud",57,87,966,1746,{stroke_width:4,rec_dot_color:"$glow"});
  f.voice(16,0,5100,6590,3);
  f.scrim(.85,46);
  f.pin(f.type("Let’s see what we can do.",1420,82,{font_weight:630,drop_shadow:shadow,active_word_style:{color:"$accent"},
    word_timings:[[130,342],[342,518],[518,678],[678,812],[812,947],[947,1290]],inactive_word_opacity:.87}));
  f.scene("kick",500,{grade:tone,camera:{zoom:1.13,impact_shake:[{at_ms:20,intensity_px:10,decay_ms:180,direction:90}]}});
  f.video(13,{in_point:1970,reframe_crop:{zoom:2.56,focus_y:.979}});
  f.hit("boom",18,-16);

  f.scene("long",2000,{grade:tone,ground:asphalt,camera:{zoom:1.08,continuous_drift:{speed:18,direction:105}}});
  f.macro("flicker_stack",{clips:[{src:f.src(12),src_in_ms:6740},{src:f.src(6),src_in_ms:3200},{src:f.src(3),src_in_ms:6100}],
    cadence_frames:[8,7,5,5,5,9,6,8,7],duration_ms:2000,grade:{look_preset:"high_contrast_bw",skin_protect:.8,saturation:0},reveals:shutters});
  f.kicker("TAKE THE",163,{placement_plane:"behind_subject",color:"$accent"});
  f.enter(f.hero("LONG",250,365,{placement_plane:"behind_subject",stretch_y:1.45,drop_shadow:shadow}),"slam",{duration_ms:183,micro_shake:2});
  const walker=f.cut(f.video(19,{in_point:720,reframe_crop:{zoom:3.18,focus_y:.422}}),"natural",{light_wrap:{radius_px:9,intensity:.54}});
  f.color(walker,{exposure:.29,shadows:.1,skin_protect:.84});
  f.enter(f.italic("way.",1300,276,{color:"$accent",drop_shadow:shadow}),"slide",{delay_ms:440,distance:130});
  f.splice("silhouette_flash",{duration_ms:133,flash_color:"$accent",glow_radius:42});
  f.hit("crack",10,-18);
  f.hit("tick",502,-15);

  f.scene("map",2000,{grade:tone,camera:{zoom:1.1,continuous_drift:{speed:31,direction:56}}});
  f.video(1,{in_point:6110,speed_ramp:[{t:0,speed:2.18},{t:650,speed:.65},{t:2000,speed:1.5}]});
  f.scrim(.76,40);
  f.pin(f.kicker("THE SHORTCUT",1375));
  f.pin(f.enter(f.hero("A TO B",1460,221,{color:"$accent"}),"wipe"));
  f.graphic("focus_box",286,534,505,530,{color:"$ink",style:"corner_brackets",stroke_width:8,duration_ms:195});
  path(f,[[134,1261],[289,1241],[354,1095],[488,989]],9,{start_ms:490});
  f.splice("whip_throw",{direction_angle:82,blur_strength:1.1,straddle_bias:"-3f/+4f"});
  f.hit("whoosh",0,-16);f.hit("camera_shutter",508,-20);

  f.scene("maybe",1500,{ground:{type:"textured_color",color:"$surface",mottle:.06},camera:{zoom:1.05}});
  f.cut(f.video(15,{in_point:253,reframe_crop:{zoom:1.59,focus_y:.204}}),"monochrome_print");
  f.enter(f.italic("or…",1290,211,{color:"$accent",drop_shadow:shadow}),"scale_pop",{delay_ms:290});
  f.hit("pop",368,-15);
  f.scene("no",500,{ground:dark,grade:tone,camera:{zoom:1.16}});
  f.cut(f.video(18,{in_point:501,reframe_crop:{zoom:3.03,focus_y:.404}}),"natural",white);
  f.hero("NO.",1280,336,{color:"$accent",drop_shadow:shadow});
  f.hit("tick",10,-27);

  f.scene("out",2000,{ground:asphalt,grade:tone,camera:{zoom:1.05,continuous_drift:{speed:16,direction:180}}});
  f.hero("OUT",156,433,{stretch_y:1.14,placement_plane:"behind_subject"});
  f.cut(f.video(4,{in_point:2940,reframe_crop:{zoom:1.93,focus_y:.455},x:-168}),"natural",
    {clone_count:3,clone_layout:{offset_x:224,offset_y:42,scale_step:-.038},echo_delay_frames:4,opacity_falloff:.71,tint_color:"#78c6a252"});
  f.enter(f.type("THE DOOR",1444,128,{color:"$accent",font_weight:780,drop_shadow:shadow}),"slide",{unit:"word",stagger_delay_ms:70,delay_ms:370});
  f.splice("silhouette_flash",{duration_ms:99,flash_color:"$accent",glow_radius:33});
  f.hit("boom",3,-12);

  f.scene("door",1000,{grade:tone,camera:{zoom:1.09,continuous_drift:{speed:43,direction:92}}});
  f.video(3,{in_point:9150,reframe_crop:{focus_x:.456,zoom:1.21},speed:1.58});
  f.splice("whip_throw",{direction_angle:4,straddle_bias:"-3f/+4f"});
  f.hit("whoosh",8,-17,{pan:.3});
  f.scene("sky",1000,{grade:tone,camera:{zoom:1.07,continuous_drift:{speed:36,direction:85}}});
  f.video(12,{in_point:2370,speed:1.66});
  f.hit("tick",10,-18);
  f.scene("block",2000,{grade:tone,camera:{zoom:1.08,continuous_drift:{speed:14,direction:-90}}});
  f.video(6,{in_point:9200,speed:1.48});
  f.scrim(.82,50,"top");
  f.enter(f.italic("one block",232,165,{drop_shadow:shadow}),"slide");
  f.enter(f.pip(8,109,986,862,533,{in_point:3550,corner_radius:6,border_width:0,
    shadow:{x:4,y:22,blur:48,color:"#071713",opacity:.47}}),"split_reveal",{delay_ms:123,duration_ms:250,split_shape:"rectangle"});
  f.pin(f.kicker("01   /   OVER THE ROOFS",1599,{color:"$ink",drop_shadow:shadow}));
  f.hit("camera_shutter",164,-22);

  f.scene("espresso",2000,{grade:{...tone,temperature:.094},camera:{zoom:1.12,continuous_drift:{speed:27,direction:-90}}});
  f.video(23,{in_point:710,reframe_crop:{focus_x:.42}});
  f.scrim(.94,51);
  f.enter(f.kicker("02   /   COFFEE",1301,{color:"$accent"}),"wipe");
  f.enter(f.italic("a quick stop.",1394,135,{drop_shadow:shadow}),"slide",{delay_ms:180});
  f.splice("rack_focus_cut",{duration_ms:233});
  f.hit("tick",253,-16);

  f.scene("turn",1500,{grade:tone,ground:{type:"linear_gradient",stops:["#354d49","#132c30"],angle_deg:60}});
  const city=f.video(2,{in_point:6090,speed:1.46});
  f.mask(city,"diagonal_band",{angle_deg:-32,width:2480,height:940},{from:0,duration_ms:241,travel_direction:"center_out",lock_to_screen:true});
  f.color(city,{look_preset:"silver_gelatin",look_strength:.97,saturation:.03,skin_protect:.76});
  f.cut(f.video(5,{in_point:5140,reframe_crop:{focus_x:.56}}),"natural");
  f.enter(f.hero("LEFT?",1329,312,{drop_shadow:shadow}),"slide",{distance:98,direction:"left"});
  f.hit("pop",130,-19,{pan:-.65});
  f.scene("right",1000,{grade:tone});
  f.video(12,{in_point:9950,speed:1.63});
  f.scrim(.78,47);
  f.enter(f.hero("RIGHT.",1329,312,{color:"$accent",drop_shadow:shadow}),"slide",{distance:98,direction:"right"});
  f.splice("whip_throw",{direction_angle:181});
  f.hit("whoosh",0,-16,{pan:.65});
  f.scene("cross",1500,{grade:tone,camera:{zoom:1.22,continuous_drift:{speed:34,direction:-92}}});
  f.video(13,{in_point:3910,reframe_crop:{zoom:2.82,focus_y:.946}});
  f.hit("riser",1125,-18);
  f.scene("green",2000,{grade:tone,camera:{zoom:1.05,continuous_drift:{speed:15,direction:67}}});
  f.video(19,{in_point:3880,reframe_crop:{zoom:1.28,focus_y:.41}});
  f.scrim(.81,37);
  f.enter(f.italic("some air.",1455,166,{color:"$ink",drop_shadow:shadow}),"wipe");
  f.kicker("03   /   THE PARK",1683,{color:"$accent"});
  f.splice("flash_frame",{duration_ms:67,flash_color:"#fff8cf"});
  f.hit("boom",4,-16);
  f.scene("backtrack",2000,{grade:tone,ground:asphalt});
  const lane=f.video(12,{in_point:10550});
  f.mask(lane,"vertical_strips",{strip_count:5,strip_gap_px:37,height:1552},{from:0,travel_direction:"down",duration_ms:202,strip_stagger_ms:46});
  f.color(lane,{look_preset:"silver_gelatin",look_strength:.82,skin_protect:.7,saturation:.16});
  const back=f.cut(f.video(7,{in_point:4020}),"natural");
  f.color(back,{look_preset:"cinema_kodak",look_strength:.41,contrast:1.25,exposure:.48,skin_protect:.71,saturation:1.18,blacks:-.09});
  f.scrim(.93,49);
  f.enter(f.hero("BACK",1231,375,{color:"$accent"}),"slam",{delay_ms:352,micro_shake:3});
  f.hit("crack",397,-20);

  f.scene("same",2000,{grade:tone});
  f.on("cut_clips",{action:"split_screen",layout:"top_bottom",divider_width:9,divider_color:"$accent",duration_ms:2000,
    clips:[{src:f.src(6),in_point:15000,auto_normalize:true,muted:true},{src:f.src(1),in_point:9090,auto_normalize:true,muted:true}]});
  f.splice("whip_throw",{direction_angle:91,blur_strength:.83});
  f.hit("whoosh",3,-15);
  f.scene("home",2000,{grade:tone,camera:{zoom:1.1,continuous_drift:{speed:36,direction:-90}}});
  f.video(2,{in_point:12100,speed_ramp:[{t:0,speed:2.3},{t:1020,speed:.72},{t:2000,speed:.53}]});
  f.scrim(.84,46);
  f.kicker("THE LONG WAY",1263,{color:"$accent"});
  f.enter(f.hero("A TO A",1360,248),"wipe",{duration_ms:218});
  f.hit("camera_shutter",128,-20);
  f.scene("again",2000,{grade:tone,camera:{zoom:1.1,continuous_drift:{speed:21,direction:151}}});
  f.video(16,{in_point:842,reframe_crop:{zoom:1.77,focus_y:.412}});
  f.scrim(.86,45);
  f.enter(f.italic("again?",1287,221,{color:"$accent",drop_shadow:shadow}),"slide",{duration_ms:241,distance:138,motion_blur:shutter});
  f.hit("shimmer",245,-19);
  f.score([[7480,7981],[19670,19991]],[{t:0,v:-27},{t:1300,v:-23},{t:1500,v:-4}]);
  if(f.length!==30000)throw new Error("montage timing "+f.length);
  return f;
}
