import {Cut,type Desk} from "./session.js";

export const dawn={surface:"#f6dba3",ink:"#20132a",accent:"#f34120",bg:"#182a36",glow:"#ffc547"};
export const night={surface:"#99cbc6",ink:"#14293a",accent:"#9e153e",bg:"#190f2b",glow:"#f5a7cd"};

// A cut-paper portrait contains a street. Return to the same aperture in
// reverse scale. Photographs move inside a printed field of colour.
export function stylized(desk:Desk){
  const f=new Cut(desk,"showcase-3-stylized",1920,1080);
  f.add("swap_theme",{tokens:dawn});
  f.add("world",{room:{light:[-.58,-.72],temperature:"$surface",recoil:.39},
    camera:[[0,1.18,-.018,-.04],[790,1.036,0],[1680,1.06,0],[2100,1.115,-.022],
      [3520,1.1,-.018],[4660,1.85,-.174,-.163],[5350,2.12,-.194,-.203],
      [5840,2.18,-.189,-.205],[6500,1.09,-.026],
      [9150,1.08,0],[14000,1.041,.008],[15700,1.25,-.011],[20280,1.116,.022],
      [24600,1.03,0],[28230,1.13,-.012],[32160,1.06,0],[33333,1.03,-.006],
      [34150,2.08,-.187,-.199],[35200,2.12,-.194,-.203],[36190,1.075,-.014],
      [36640,1.03,0],[40000,1.146,-.014,-.026]].map(([at_ms,scale,x,y=0])=>({at_ms,scale,xy:[x,y]}))});
  function paper(name:string,duration:number){
    f.view(name,duration);
    f.on("backgrounds_and_scrims",{ground:{type:"textured_color",color:"$surface",noise:.042,mottle:.27,speckle:.086}});
  }
  function type(id:string,content:string,x:number,y:number,font_size:number,width:number,color:string){
    f.on("text_and_captions",{id,content,x,y,font_size,font_family:"Fraunces",font_weight:790,
      placement_plane:"hud",letter_spacing:"-0.021em",alignment:"left",max_width:width,line_height:.95,
      color,auto_clear_stack:false,ink_bounds_align:true,fixed_slot_layout:true});
  }
  function print(id:string,open:boolean){
    f.take(id,5,{freeze_frame:{at_ms:2760,duration_ms:f.duration},plane:"subject",x:-411,y:128,w:1920,h:1080});
    const keys=open?[[0,0],[1740,0],[2080,-31],[2810,-34],[5333,-36]]:[[0,-36],[2810,-31],[3090,0]];
    f.add("cut_out",{item_id:id,mode:"person",style:"monochrome_print",halo_clean:true,edge_feather:.31,
      light_wrap:{radius_px:5,intensity:.34},drop_shadow:{angle:47,opacity:.38,blur_px:19,distance_px:20,color:"$ink"},
      split_mask:{line:"curved",at:[.52,.221],amplitude:.012,angle_deg:1},hinge_pivot:[.435,.224],
      open_angle:keys.map(([t,v])=>({t,v,ease:"settle"})),interior_fill:{angle_deg:79,colors:["$accent","$glow"]},
      edge_ao_shadow:{width_px:12,opacity:.64}});
    f.add("effects_and_surfaces",{item_id:id,effects:[{type:"halftone",dot_pitch_px:5.7,angle_deg:45,strength:.29}]});
    f.track(id,{material:"matte",receive:.48});
  }
  function develop(item_id:string,mid:string,print=false){
    f.add("color_grade_and_looks",{item_id,color_ramp_lut:["$ink","$bg",mid,"$surface"],
      skin_protect:.93,contrast:1.06});
    // Screen the two physical prints. Through the aperture, continuous
    // colour takes over until we pull back out through the paper.
    if(print)f.add("effects_and_surfaces",{item_id,effects:[{type:"halftone",angle_deg:45,dot_pitch_px:9,strength:.15}]});
  }
  function city(id:string,i:number,from:number,duration:number,mid:string){
    f.view(id,duration);
    f.take(id+"_photo",i,{in_point:from});
    develop(id+"_photo",mid);
  }
  // A moving print travels from the hinge to the lens and back. Its source
  // clock and projection survive the cut to the empty paper underneath.
  function aperture(id:string,from:number,end:number,reverse=false){
    const start=f.length-f.duration+from;
    const arc=[[0,.307,.344,.008,-21],[275,.327,.268,.192,-12],[623,.47,.44,.63,-4],[970,.5,.5,1.025,0]];
    const path=arc.map(([dt,x,y,scale,rotation])=>({at_ms:reverse?end-dt:start+dt,xy:[x,y],scale,rotation}));
    f.take(id,6,{in_point:reverse?20500:9940,start_ms:from,duration_ms:end-start,plane:"front",
      track:{end_ms:end,material:"paper",path:reverse?path.reverse():path}});
    develop(id,"$accent",true);
  }
  paper("thought",6500);
  print("portrait",true);
  type("verb","I dream",886,351,220,960,"$ink");
  type("noun","in streets.",886,596,174,966,"$accent");
  f.cause("begin","gesture",213,{lead_ms:173,mass:1.35,direction:[.55,.1]});
  f.cause("open","gesture",1917,{lead_ms:124,mass:3.4,direction:[-.58,-.68],settle_ms:257});
  f.cause("inside","camera",3460,{lead_ms:86,mass:1.5,settle_ms:320,tail_ms:436});
  f.track("verb",{material:"paper",birth:{cause:"begin",from_scale:.84,overshoot:.037},
    release:{cause:"inside",travel:[.91,0]}});
  f.track("noun",{birth:{cause:"open",from_scale:.65},release:{cause:"inside",travel:[.73,.29]}});
  f.sound("crack",1900,-13);f.sound("whoosh",6380,-19);

  aperture("street",5533,14533);
  paper("spine",8033);
  type("block","block",162,520,251,1512,"$surface");
  f.cause("row","camera",9580,{lead_ms:193,mass:.95});
  f.track("block",{birth:{cause:"row",from_scale:.81},end_ms:14533,material:"paper",
    path:[{at_ms:9233,xy:[.48,.62]},{at_ms:14080,xy:[.654,.61]},{at_ms:14533,xy:[1.55,.42]}]});
  city("curve",2,4730,3967,"$glow");
  city("corner",3,6520,2267,"$accent");
  city("passage",12,2960,6433,"$bg");
  type("pass","by block.",218,620,206,1490,"$surface");
  f.cause("corner_turn","cut",21060,{lead_ms:183,mass:2.7,direction:[-.76,.2]});
  f.track("pass",{material:"paper",birth:{cause:"corner_turn",from_scale:.71},
    path:[{at_ms:20500,xy:[.5,.72]},{at_ms:27200,xy:[.49,.69]}]});
  f.sound("camera_shutter",21050,-20);
  city("reverse",1,13750,2367,"$glow");
  paper("return",3766);
  aperture("streetBack",0,34303,true);
  paper("awake",6667);
  print("returning",false);
  f.cause("lock","gesture",36330,{lead_ms:155,settle_ms:246,mass:3.7,origin:[.33,.29]});
  type("arrival","Home.",885,455,253,942,"$ink");
  f.track("arrival",{material:"paper",birth:{cause:"lock",from_scale:.78,overshoot:.07}});
  f.sound("crack",36330,-13);
  f.music("post",-4,{hard_mute_drop:[{at_ms:35970,resume_ms:36410,ramp_ms:18}]});
  return f;
}
