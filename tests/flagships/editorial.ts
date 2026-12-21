// Preserve the original 25 fps camera changes and the entire sound take.
// The editorial questions are marginalia, never attributed quotations.
import {Cut,type Desk} from "./session.js";

export function editorial(desk:Desk){
  const f=new Cut(desk,"showcase-2-editorial");
  f.add("swap_theme",{tokens:{accent:"#f4d3ac",ink:"#fffaf3"}});
  f.add("world",{camera:[
    [0,1.02],[1550,1.02],[3810,1.104],[4060,1.103],[6200,1.03],
    [9800,1.03],[11700,1.102],[14200,1.085],[17870,1.017],
    [18600,1.014],[22000,1.083],[24600,1.048],[25180,1.01],
    [29000,1.01],[34300,1.14],[36500,1.125],[38710,1.03],[44900,1.03],
  ].map(([at_ms,scale])=>({at_ms,scale,xy:[0,-.17*(scale-1)]}))});

  function angle(id:string,start:number,end:number,focus_x:number){
    f.view(id,end-start);
    f.take(id+"_face",22,{in_point:start,reframe_crop:{focus_x},plane:"subject"});
    f.on("color_grade_and_looks",{look_preset:"cinema_kodak",look_strength:.25,skin_protect:.97,contrast:1.025});
    f.on("backgrounds_and_scrims",{ground:{type:"gradient_scrim",edge:"bottom",height_pct:38,max_opacity:.51,color:"#100f18"}});
  }
  function question(id:string,lead:string,emphasis:string,start:number,land:number,end:number){
    f.cause(id,"word",land,{lead_ms:158,settle_ms:220,tail_ms:405,mass:.3});
    const style={font_family:"Inter",alignment:"center",vertical_alignment:"center",letter_spacing:"-0.043em",
      ink_bounds_align:true,fixed_slot_layout:true,auto_clear_stack:{group:id,min_gap_px:18},
      drop_shadow:{color:"#110d15",opacity:.54,blur_px:25,offset_x:0,offset_y:5}};
    f.on("text_and_captions",{...style,id,content:lead,font_size:"3.5%",font_weight:450,color:"$ink",
      track:{start_ms:start,end_ms:end,attach:[.5,.761]}});
    f.on("text_and_captions",{...style,id:id+"_stress",content:emphasis,font_size:"5.2%",font_weight:735,color:"$accent",
      track:{start_ms:land-158,end_ms:end,attach:{item_id:id,anchor:"baseline",offset:[0,.056]},
        birth:{cause:id,from_scale:.93,overshoot:.008,anticipate:0,bloom:0}}});
  }

  angle("premise",0,3900,.407);
  f.quiet(0,1480);
  question("novelty","What makes it","new?",1533,2670,4410);
  angle("memory",3900,25233,.472);
  f.quiet(6280,9750);
  f.quiet(11900,14000);
  question("recall","What stays","with you?",18200,21210,23650);
  angle("attention",25233,44900,.421);
  f.quiet(25300,28800);
  question("feed","Would you","stop scrolling?",31000,32810,35440);
  f.quiet(38750,44900);
  f.voice(22,0,[0,44900]);
  f.music("ink",-24,{hard_mute_drop:[{at_ms:38650,resume_ms:44900,ramp_ms:30}]});
  return f;
}
