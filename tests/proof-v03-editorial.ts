import {Film,paper,dark,type Fields} from "./proof-v03-kit.js";

// Reuse the same ink plate at three sizes, as a field illustration, a
// pictogram and an annotation. Every colour separation stays editable.
const silhouette="M29 67 Q15 60 14 46 Q24 42 34 49 Q28 39 35 23 Q38 38 49 40 Q55 37 63 37 Q73 34 76 18 Q85 31 80 42 L91 39 Q100 36 107 43 Q102 54 91 55 Q96 60 106 59 C147 55 168 60 204 52 C232 46 256 48 265 61 C286 72 273 97 292 110 Q304 116 300 133 Q282 130 283 114 C267 102 273 79 266 77 Q270 99 258 117 L264 148 L259 167 L265 180 L242 180 L242 157 L226 132 L217 136 L209 180 L188 180 L196 165 L197 143 C164 151 138 147 118 140 L111 180 L91 180 L98 169 L97 139 L85 180 L62 180 L70 165 L70 131 Q61 124 60 114 L47 107 L34 115 L14 112 Q2 105 8 94 L22 81 Z";
const piebald="M102 68 C130 59 133 74 152 69 Q157 80 146 88 Q122 91 122 110 C112 115 94 112 96 97 Z M205 61 Q226 55 244 60 Q243 80 256 87 Q256 112 238 116 Q222 112 218 99 Q221 83 205 82 Q196 74 205 61 Z M144 137 Q158 131 157 117 Q152 99 173 103 Q194 110 188 126 Q181 131 181 138 Q157 141 144 137 Z M40 91 Q56 73 54 51 Q74 46 75 63 Q76 84 60 91 Q60 99 50 101 Z M14 97 L28 87 Q42 86 38 101 L30 108 Q10 108 14 97 Z";
const details="M35 68 A4 4 0 1 0 43 68 A4 4 0 1 0 35 68 Z M21 97 A2.7 2.7 0 1 0 26.4 97 A2.7 2.7 0 1 0 21 97 Z";
const pictogram='<svg viewBox="0 0 310 200"><path fill="currentColor" fill-rule="evenodd" d="'+silhouette+" "+piebald+'"/></svg>';
const shadow={offset_x:1,offset_y:6,blur_px:23,color:"#18121b",opacity:.68};
const cream="$surface",purple="$accent",lilac="$glow";
function cow(f:Film,x:number,y:number,width:number,fill:string,spots:string,opts:Fields={}){
  for(const [d,ink] of [[silhouette,fill],[piebald,spots],[details,"#191622"]]){
    const id="plate"+f.serial++;
    f.on("add_path",{id,x,y,w:width,h:width*200/310,view_box:[0,0,310,200],d,plane:"front",fill:ink,...opts});
  }
}
// Use short tails of score alone in place of clipped syllables. The fourth
// field trims the first breath without moving picture or losing sync.
const takes:readonly [number,number,number,number?][]=[
  // Source in and out. All on-camera shots take their in-point from this edit.
  [480,4280,3800,175],[6760,10260,3500],[11388,17288,5900],[18830,23640,4900],
  [26300,42746,16500],[45000,49526,4600],[50430,55175,4800]
] as const;
function speaker(f:Film,focus_x:number,opts:Fields={}){
  let at=0;
  for(const [a,,span] of takes){
    if(f.start>=at&&f.start+f.duration<=at+span)
      return f.video(22,{in_point:a+f.start-at,reframe_crop:{focus_x},...opts});
    at+=span;
  }
  throw new Error("On-camera shot crosses a dialogue edit at "+f.start);
}
function line(f:Film,words:string,y:number,px:number,style:Fields={}){
  return f.pin(f.type(words,y,px,{color:cream,drop_shadow:shadow,font_weight:530,...style}));
}
function border(f:Film,at:number,x:number,y:number,width:number,height:number,color=purple){
  f.graphic("focus_box",x,y,width,height,{style:"corner_brackets",flicker:true,stroke_width:6,color,duration_ms:195},{start_ms:at});
}
export function editorial(){
  const f=new Film("editorial","ink");
  f.scene("hook",3800,{camera:{zoom:1.024,continuous_drift:{speed:5,direction:284},
    punch_in:[{at_ms:1967,zoom:1.164,pan_y:-109,pan_x:-9},{at_ms:3440,zoom:1.016,pan_x:7,pan_y:-6}]}});
  speaker(f,.43);
  f.scrim(.82,48);
  line(f,"to go viral",1322,120,{start_ms:933,end_ms:1967,reveal_words:true,word_timings:[[0,433],[433,668],[668,1020]],
    inactive_word_opacity:1,inline_spans:[{word_index:2,font_family:"Fraunces",weight:650,size:196,italic:true,color:lilac}]});
  f.enter(line(f,"never been done",1430,100,{start_ms:1967}),"slide",{delay_ms:659,duration_ms:193,distance:36});
  f.enter(f.pin(f.italic("before.",1545,193,{color:lilac,drop_shadow:shadow,start_ms:1967})),"wipe",{delay_ms:1314});
  f.hit("tick",1967,-27);

  f.scene("road",2000,{camera:{zoom:1.09,continuous_drift:{speed:34,direction:-82}},
    grade:{look_preset:"vintage_faded",look_strength:.39,skin_protect:.9}});
  f.video(6,{in_point:9250,speed:1.46});
  f.scrim(.78,45,"top","$bg");
  f.enter(f.kicker("A THOUGHT EXPERIMENT",253,{color:cream}),"wipe");
  f.enter(f.italic("on the road",349,143,{color:cream,drop_shadow:shadow}),"slide",{delay_ms:193});
  f.splice("whip_throw",{direction_angle:88});
  f.hit("whoosh",12,-24);

  f.scene("ordinary",1500,{ground:paper,camera:{zoom:1.045,continuous_drift:{speed:12,direction:154}}});
  f.kicker("FIG. 01",432);
  cow(f,150,647,780,"#392d29",cream);
  f.enter(f.italic("a cow.",1310,182),"slide");
  f.hit("tick",206,-22);

  f.scene("again",1600,{camera:{zoom:1.023,continuous_drift:{speed:6,direction:110}}});
  speaker(f,.447);
  f.scrim(.84,45);
  f.enter(line(f,"but if you see",1403,108),"slide",{unit:"word",stagger_delay_ms:95,delay_ms:315,distance:51});

  f.scene("second",2100,{ground:paper,camera:{zoom:1.045,continuous_drift:{speed:13,direction:6}}});
  f.kicker("FIG. 02",326,{color:purple});
  cow(f,150,647,780,"#392d29",cream,{end_ms:533});
  cow(f,150,647,780,purple,"#c7adef",{start_ms:533});
  f.graphic("arrow_path",0,0,1080,1920,{points:[[238,475],[374,438],[497,528],[443,746]],
    stroke_width:8,color:purple,duration_ms:244,head_style:"open"},{start_ms:650});
  border(f,520,115,605,850,560);
  f.enter(f.italic("a purple cow.",1300,139,{color:purple,start_ms:484}),"slide",{unit:"word",stagger_delay_ms:54});
  f.hit("pop",538,-17);
  f.hit("shimmer",782,-28);

  f.scene("unexpected",2200,{camera:{zoom:1.018,continuous_drift:{speed:6,direction:199}}});
  speaker(f,.475);
  f.scrim(.86,42);
  f.enter(f.pin(f.italic("unexpected.",1377,136,{color:lilac,drop_shadow:shadow})),"wipe",{delay_ms:855});
  f.splice("rack_focus_cut",{duration_ms:210});

  f.scene("tell",2600,{ground:dark,camera:{zoom:1.037,continuous_drift:{speed:11,direction:-78}}});
  f.kicker("THE TEST",354,{color:lilac});
  f.italic("would you",503,158,{color:cream});
  f.graphic("checklist",136,857,826,496,{items:["tell a friend?","remember it?"],
    checked_indices:[0,1],color:cream,stroke_width:8,accent_color:lilac,duration_ms:222,stagger_ms:1126},{start_ms:294});
  f.hit("tick",440,-20);f.hit("tick",1570,-20);
  f.scene("years",2300,{camera:{zoom:1.03,continuous_drift:{speed:7,direction:310}}});
  speaker(f,.475);f.scrim(.84,52);
  f.enter(line(f,"even years later?",1488,93,{inline_spans:[{word_index:1,font_family:"Fraunces",weight:650,size:156,italic:true,color:lilac}]}),
    "slide",{unit:"word",stagger_delay_ms:135,delay_ms:221});
  f.splice("rack_focus_cut",{duration_ms:237});

  f.scene("little",2500,{ground:paper,camera:{zoom:1.034,continuous_drift:{speed:11,direction:-89}}});
  const lock={shared_word_lock:"little",placement_plane:"behind_subject",font_weight:540,letter_spacing:"-0.058em",line_height:1.2};
  f.pin(f.type("a little",243,158,{...lock,end_ms:1640}));
  const more=f.pin(f.type("a little\npurple.",243,158,{...lock,start_ms:1640,inline_spans:[
    {word_index:2,size:279,weight:630,font_family:"Fraunces",italic:true,color:purple}]}));
  f.enter(more,"slide",{unit:"word",duration_ms:228,distance:62});
  const print=speaker(f,.469,{x:-125,y:421,w:1330,h:1570});
  f.cut(print,"monochrome_print",{edge_choke:1.2,edge_feather:1,
    drop_shadow:{distance_px:28,angle:126,blur_px:31,color:"#2d103f",opacity:.31}});
  f.hit("tick",1724,-21);

  f.scene("analogy",4000,{ground:{...paper,color:"#e6ddf2"},camera:{zoom:1.044,continuous_drift:{speed:13,direction:150}}});
  const doc=f.graphic("archival_document",131,315,818,1198,{title:"Field notes",body:"Same road. Same cow.\nOne detail changes\nthe whole story.",src:{src:f.src(1),in_point:2720},
    tilt_deg:-4,paper_color:cream,fiber:.33,wear:.52,elevation:1.16});
  f.enter(doc,"rotate_swing",{from_to_values:{rotate_from:10,rotate_to:0,opacity_from:1},duration_ms:254});
  f.graphic("highlighter_sweep",51,791,475,54,{color:"#f2cd44",rough_edge:.71,blend_mode:"multiply",duration_ms:254},{parent_id:doc,start_ms:873});
  cow(f,504,921,269,purple,lilac,{parent_id:doc,start_ms:1670});
  f.enter(f.kicker("THE SAME GOES FOR IDEAS",1646,{color:"$ink",start_ms:2550}),"wipe");
  f.hit("camera_shutter",1651,-23);

  f.scene("scroll",2800,{camera:{zoom:1.075,continuous_drift:{speed:14,direction:303}}});
  speaker(f,.459);
  f.scrim(.91,47);
  f.enter(line(f,"scrolling",1330,139,{font_weight:690}),"slide",{delay_ms:355});
  f.enter(f.pin(f.italic("the feed",1488,142,{color:lilac})),"slide",{delay_ms:678});
  f.splice("whip_throw",{direction_angle:-88,duration_ms:233});
  f.hit("whoosh",2,-25);

  for(const [i,in_point,word,focus_y] of [[9,2970,"seen",.65],[14,4780,"it",.52],[17,760,"before.",.51]] as const){
    f.scene("feed_"+i,900,{camera:{zoom:1.064,continuous_drift:{speed:29,direction:95}}});
    f.video(i,{in_point,reframe_crop:{focus_y}});
    f.scrim(.88,48);
    f.pin(f.italic(word,1312,175,{drop_shadow:shadow,color:cream}));
    if(i!==9)f.splice("whip_throw",{direction_angle:-90,duration_ms:166,blur_strength:.69});
    f.hit("tick",15,-22);
  }

  // The counts are the actual pictures in this illustration, not a statistic.
  f.scene("herd",2500,{ground:dark,camera:{zoom:1.049,continuous_drift:{speed:12,direction:126}}});
  f.kicker("ONE HERD   /   TEN COWS",234,{color:cream});
  f.graphic("icon_grid",105,459,870,348,{total_count:10,columns:5,active_count:1,icon_svg:pictogram,accent_color:lilac,stagger_ms:64,duration_ms:219});
  f.graphic("bar_chart",127,928,826,590,{values:[9,1],labels:["9 ordinary","1 purple"],color:cream,accent_color:lilac,
    duration_ms:241,stagger_ms:355},{start_ms:512});
  f.hit("tick",597,-22);f.hit("tick",950,-22);
  f.scene("pass",2000,{camera:{zoom:1.12,continuous_drift:{speed:15,direction:-35}}});
  speaker(f,.449);
  f.scrim(.87,42);
  f.enter(line(f,"right past it.",1415,124),"slide",{direction:"left",distance:119});
  f.splice("rack_focus_cut",{duration_ms:214});

  f.scene("exception",2500,{ground:paper,camera:{zoom:1.058,continuous_drift:{speed:15,direction:-64}}});
  f.kicker("FIG. 02    /    RECALL",223,{color:purple});
  f.italic("that one.",368,164);
  cow(f,161,753,758,purple,"#c1a5f0");
  f.graphic("hand_drawn_mark",108,667,868,623,{mark:"circle",color:purple,roughness:.45,stroke_width:7,duration_ms:251},{start_ms:1280});
  f.hit("pop",1396,-20);
  f.scene("idea",2100,{camera:{zoom:1.055,continuous_drift:{speed:8,direction:158}}});
  speaker(f,.436);f.scrim(.83,49);
  f.enter(f.pin(f.italic("you go…",1362,156,{color:cream,drop_shadow:shadow})),"slide",{delay_ms:1320});
  f.scene("click",4800,{camera:{zoom:1.035,punch_in:[{at_ms:2233,zoom:1.18,pan_y:-94}],continuous_drift:{speed:8,direction:278}}});
  speaker(f,.462);
  f.scrim(.85,49);
  const quote={font_weight:580,shared_word_lock:"last"};
  line(f,"I’ve never",1378,95,{...quote,end_ms:624});
  f.enter(line(f,"I’ve never seen that.",1378,95,{...quote,start_ms:624,end_ms:2220,
    inline_spans:[{word_index:2,end_index:4,color:lilac,font_family:"Fraunces",weight:600,italic:true,size:102}]}),"slide",{unit:"word",distance:38});
  f.enter(f.pin(f.italic("click.",1344,214,{color:lilac,start_ms:2233,drop_shadow:shadow})),"scale_pop",{delay_ms:270});
  f.hit("tick",2635,-17);
  let cursor=0;
  for(const [a,b,span,head=0] of takes){
    f.voice(22,cursor+head,a+head,b);
    cursor+=span;
  }
  if(f.length!==cursor)throw new Error("Dialogue "+cursor+" vs picture "+f.length);
  f.score([[9100,9430],[38810,39300]],-20);
  return f;
}
