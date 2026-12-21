import {Cut,type Desk,type Fields} from "./session.js";

// A spoken argument in three movements. Keep both angles of the same
// speaker. The thirteen-second middle stretch plays without a picture cut.
export function editorial(desk:Desk){
  const f=new Cut(desk,"showcase-2-editorial");
  f.add("swap_theme",{tokens:{accent:"#e0c1ff",ink:"#fffbef"}});
  const takes=[
    ["premise",480,4280,3800,.407,175],
    ["road",6760,10260,3500,.505,0],
    ["exception",11388,17288,5900,.493,0],
    ["memory",18830,23640,4900,.51,0],
    ["attention",26300,42746,16500,.426,0],
    ["turn",45000,49526,4600,.417,0],
    ["answer",50430,55175,4800,.421,0]
  ] as const;
  // The hand changes scale several times inside one take. Move the lens
  // through the joins, keeping the bridge of the nose near the same column.
  f.add("world",{camera:[
    [0,1.035],[860,1.035],[2510,1.134],[3800,1.02],[5580,1.009],
    [7300,1.018],[9340,1.01],[9660,1.098],[11600,1.104],[13050,1.013],
    [17380,1.013],[18100,1.06],[19880,1.097],[23000,1.039],[25450,1.081],
    [26800,1.125],[31880,1.033],[33500,1.206],[34520,1.206],[38330,1.061],
    [39200,1.06],[41450,1.086],[41730,1.194],[44000,1.194],
  ].map(([at_ms,scale])=>({at_ms,scale,xy:[0,-.166*(scale-1)]}))});
  function line(id:string,content:string,start_ms:number,end_ms:number,opts:Fields={}){
    f.on("text_and_captions",{id,content,start_ms,end_ms,font_family:"Inter",font_size:91,font_weight:535,
      color:"$ink",letter_spacing:"-0.04em",alignment:"left",x:86,y:1390,max_width:912,
      ink_bounds_align:true,auto_clear_stack:true,fixed_slot_layout:true,
      drop_shadow:{color:"#110d15",opacity:.64,blur_px:27,offset_x:0,offset_y:6},...opts});
  }
  for(const [name,from,to,span,focus_x,head] of takes){
    const t=f.length;
    f.view(name,span);
    f.take("portrait_"+name,22,{in_point:from,reframe_crop:{focus_x},plane:"subject"});
    f.voice(22,t+head,[from+head,to]);
    f.on("color_grade_and_looks",{look_preset:"cinema_kodak",look_strength:.25,skin_protect:.97,contrast:1.025});
    if(name==="premise"){
      line("hook","to go viral",933,1917,{word_timings:[[0,400],[400,663],[663,984]],reveal_words:true,
        inline_spans:[{word_index:2,color:"$accent",weight:800}]});
      line("first","never been done",2216,3800,{shared_word_lock:"sentence",font_weight:535});
      line("last","before.",3150,3800,{y:1516,font_size:114,font_weight:840,color:"$accent"});
      f.cause("emphasis","word",3270,{lead_ms:118,mass:.51,settle_ms:208,tail_ms:208});
      f.track("last",{birth:{cause:"emphasis",from_scale:.79,overshoot:.023},end_ms:4167});
      f.track("first",{end_ms:4167});
    }
    if(name==="road")f.quiet(4250,7180);
    if(name==="exception"){
      f.quiet(7390,9220);
      line("difference","unexpected.",4460,5880,{font_size:139,font_weight:765,color:"$accent"});
      f.cause("change","word",11904,{lead_ms:135,mass:.67,direction:[.5,-.8]});
      f.track("difference",{birth:{cause:"change",from_scale:.87,overshoot:.02}});
    }
    if(name==="memory"){
      f.quiet(13350,15750);
      line("years","even years later?",3020,4820,{reveal_words:true,word_timings:[[0,367],[367,731],[731,1800]],
        inline_spans:[{word_index:1,color:"$accent",weight:830}]});
    }
    if(name==="attention"){
      f.quiet(18133,24160);
      line("scroll","scrolling",6800,7840,{font_weight:700,shared_word_lock:"feed"});
      line("feed","scrolling the feed",7840,9120,{font_weight:700,shared_word_lock:"feed",
        inline_spans:[{word_index:1,end_index:3,weight:450}]});
      f.quiet(27500,32400);
      line("pass","right past it.",14700,16200,{font_size:108,reveal_words:true,
        word_timings:[[0,310],[310,557],[557,1500]]});
    }
    if(name==="turn")f.quiet(34600,39000);
    if(name==="answer"){
      line("quote","I’ve never seen that.",0,2200,{word_timings:[[0,251],[251,632],[632,905],[905,2200]],
        reveal_words:true,inline_spans:[{word_index:2,end_index:4,color:"$accent",weight:810}]});
      f.sound("tick",t+2610,-21);
      f.quiet(t+2640,t+span);
    }
  }
  f.music("ink",-21,{hard_mute_drop:[{at_ms:9140,resume_ms:9590,ramp_ms:18},{at_ms:39020,resume_ms:41760,ramp_ms:19}]});
  return f;
}
