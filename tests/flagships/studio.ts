import {Cut,type Desk} from "./session.js";

// One take. The speaker closes his hand, the lens pulls out, and the room
// fills with photographs. The last glance belongs to him alone.
export function studio(desk:Desk){
  const f=new Cut(desk,"showcase-4-studio");
  f.view("Portrait",2667);
  f.add("swap_theme",{tokens:{accent:"#be291b",ink:"#181b28",surface:"#fff9f2"}});
  f.take("chair",18,{duration_ms:3533,plane:"subject",track:{end_ms:3533,material:"skin",receive:.61,
    anchors:{receiving_plane:[.509,.845],head:[.5,.309],eye_line:[.5,.366]}}});
  f.add("world",{room:{cyclorama:["#f2f1ee","#b7bac3"],light:[-.51,-.82],temperature:"#fff4e5",floor:.81,recoil:.7},
    aim:{item_id:"chair",anchor:"eye_line",screen:[.5,.366]},
    camera:[{at_ms:0,xy:[0,0],scale:3.05},{at_ms:350,xy:[0,0],scale:3.05},
      {at_ms:780,xy:[0,0],scale:1.01,ease:"settle"},{at_ms:1610,xy:[.008,.004],scale:1.044},
      {at_ms:2180,xy:[.005,.018],scale:1.08},{at_ms:2667,xy:[0,0],scale:3.26}]});
  f.add("cut_out",{item_id:"chair",mode:"white_bg_key",threshold:.614,softness:.07,
    halo_clean:true,edge_feather:.34,edge_choke:.22,light_wrap:{radius_px:5,intensity:.27},
    drop_shadow:{distance_px:13,angle:64,opacity:.155,blur_px:34,color:"#2b232c"}});
  f.quiet(0,350);
  f.cause("land","gesture",667,{lead_ms:186,settle_ms:238,tail_ms:370,mass:4.7,origin:[.5,.14]});
  f.cause("lift","gesture",1920,{lead_ms:50,settle_ms:260,tail_ms:260,mass:.8,direction:[.3,-.7]});
  f.on("text_and_captions",{id:"title",content:"Postcards",font_family:"Inter",font_weight:900,letter_spacing:"-0.055em",
    font_size:"10.1%",alignment:"center",vertical_alignment:"center",placement_plane:"behind_subject",color:"$accent",
    track:{attach:{item_id:"chair",anchor:"head",offset:[0,-.118]},material:"paper",birth:{cause:"land",accent:"$accent",from_scale:.045,bloom:.35},
      release:{cause:"lift",travel:[0,-.64],depth:-.12}}});
  f.cause("return","time",953,{lead_ms:140,settle_ms:240,tail_ms:400,mass:.48});
  f.on("text_and_captions",{id:"home",content:"from home",font_family:"Inter",font_weight:520,font_size:"4%",
    letter_spacing:"-0.035em",alignment:"center",vertical_alignment:"center",placement_plane:"behind_subject",color:"$ink",
    track:{attach:{item_id:"chair",anchor:"head",offset:[0,-.061]},attention:"support",material:"paper",
      birth:{cause:"return",from_scale:.6,overshoot:.04},release:{cause:"lift",travel:[0,-.53]}}});
  f.cause("depart","gesture",1140,{lead_ms:183,settle_ms:246,tail_ms:638,mass:1.3,direction:[-.93,-.34]});
  for(const [j,i] of [8,12,3].entries()){
    f.on("cut_clips",{action:"pip_window",id:"print"+j,src:f.src(i),start_ms:933,duration_ms:1533,
      freeze_frame:{at_ms:1210+j*500,duration_ms:1533},width:"33%",height:"20%",plane:"behind_subject",
      border_color:"$surface",border_width:13,muted:true,auto_normalize:true,
      track:{material:"paper",attention:"support",receive:.65,release:{cause:"lift",travel:[-.94,-.17+j*.31],depth:.15}}});
  }
  f.add("trajectory_stack",{cause:"depart",items:["print0","print1","print2"],from:[1.33,.68],
    via:[.61,.345],to:{item_id:"chair",anchor:"eye_line",offset:[-.225,.128]},fan:[.085,.085],spread_deg:18,depth_step:.026});
  f.view("Here",866);
  f.quiet(2667,3533);
  f.voice(18,0,[0,3533]);
  f.sound("whoosh",525,-18);f.sound("camera_shutter",675,-14);
  f.sound("whoosh",2220,-19);
  return f;
}
