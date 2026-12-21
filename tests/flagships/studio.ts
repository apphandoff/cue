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
    camera:[{at_ms:0,xy:[0,0],scale:2.48},{at_ms:350,xy:[0,0],scale:2.48},
      {at_ms:780,xy:[0,0],scale:1.01,ease:"settle"},{at_ms:1610,xy:[.008,.004],scale:1.044},
      {at_ms:2180,xy:[.005,.018],scale:1.08},{at_ms:2667,xy:[0,0],scale:2.86},
      {at_ms:3500,xy:[0,0],scale:2.86},{at_ms:3850,xy:[0,0],scale:1.02,ease:"settle"},{at_ms:6320,xy:[0,.012],scale:1.09},
      {at_ms:8480,xy:[0,0],scale:1.04},{at_ms:12200,xy:[0,0],scale:1.01}]});
  f.add("cut_out",{item_id:"chair",mode:"white_bg_key",threshold:.614,softness:.07,
    halo_clean:true,edge_feather:.34,edge_choke:.22,light_wrap:{radius_px:5,intensity:.27},
    drop_shadow:{distance_px:13,angle:64,opacity:.155,blur_px:34,color:"#2b232c"}});
  f.quiet(0,350);
  f.cause("land","gesture",667,{lead_ms:186,settle_ms:238,tail_ms:370,mass:4.7,origin:[.5,.14]});
  f.cause("lift","gesture",1920,{lead_ms:50,settle_ms:260,tail_ms:260,mass:.8,direction:[.3,-.7]});
  f.on("text_and_captions",{id:"title",content:"Postcards",font_family:"Inter",font_weight:900,letter_spacing:"-0.055em",
    font_size:"7.8%",alignment:"center",vertical_alignment:"center",placement_plane:"behind_subject",color:"$accent",
    track:{attach:{item_id:"chair",anchor:"head",offset:[0,-.118]},material:"paper",birth:{cause:"land",accent:"$accent",from_scale:.045,bloom:.35},
      release:{cause:"lift",travel:[0,-.64],depth:-.12}}});
  f.cause("return","time",953,{lead_ms:140,settle_ms:240,tail_ms:400,mass:.48});
  f.on("text_and_captions",{id:"home",content:"from home",font_family:"Inter",font_weight:520,font_size:"3.5%",
    letter_spacing:"-0.035em",alignment:"center",vertical_alignment:"center",placement_plane:"behind_subject",color:"$ink",
    track:{attach:{item_id:"chair",anchor:"head",offset:[0,-.054]},attention:"support",material:"paper",
      birth:{cause:"return",from_scale:.6,overshoot:.04},release:{cause:"lift",travel:[0,-.53]}}});
  f.cause("depart","gesture",1140,{lead_ms:183,settle_ms:246,tail_ms:638,mass:1.3,direction:[-.93,-.34]});
  const prints=[[12,9100],[13,10400],[13,6670]];
  for(const [j,[i,in_point]] of prints.entries()){
    f.on("cut_clips",{action:"pip_window",id:"print"+j,src:f.src(i),start_ms:933,duration_ms:1533,
      freeze_frame:{at_ms:in_point,duration_ms:1533},width:"38%",height:"18%",plane:"behind_subject",
      border_color:"$surface",border_width:13,muted:true,auto_normalize:true,
      track:{material:"paper",attention:"support",receive:.65,release:{cause:"lift",travel:[(j-1)*1.24,.84],depth:.15}}});
  }
  f.add("trajectory_stack",{cause:"depart",items:["print0","print1","print2"],from:[1.33,.68],
    via:[.58,.30],to:{item_id:"chair",anchor:"eye_line",offset:[0,.096]},fan:[.251,-.016],spread_deg:14,depth_step:.026});
  f.view("Here",866);
  f.quiet(2667,3233);
  f.voice(18,0,[0,3533]);
  f.sound("whoosh",525,-18);f.sound("camera_shutter",675,-14);
  f.sound("whoosh",2220,-19);
  // A print rises through the close-up. Enter through the arch, cross
  // the lake, then pull back to reveal the message beneath the mount.
  f.view("Reverse",9134);
  const key=(at_ms:number,x:number,y:number,scale:number,rotation=0)=>({at_ms,xy:[x,y],scale,rotation});
  const paths=[
    [key(3233,.5,1.18,1.2,-13),key(3510,.5,.376,1.13,1),key(3830,.5,.48,1.22),
      key(6370,.5,.49,1.34),key(6600,.64,.49,2.38,-4)],
    [key(6600,.5,.5,1.19,-3),key(6840,.5,.5,1.47),key(8620,.5,.5,1.31),key(9590,.5,.5,1.41)],
    [key(9310,.5,1.95,1.33),key(9590,.5,.5,1.24),key(10200,.5,.48,1.21),
      key(10630,.5,.465,.82,-5),key(12667,.5,.475,.77,-3)]
  ];
  for(const [i,[src,in_point]] of prints.entries()){
    const path=paths[i],at=path[0].at_ms,land=path[1].at_ms,end=path.at(-1)!.at_ms;
    f.cause("paper"+i,"camera",land,{lead_ms:163,mass:1.1,settle_ms:220,direction:[0,-1]});
    f.on("cut_clips",{action:"pip_window",id:"living"+i,src:f.src(src),start_ms:Math.max(0,at-3533),
      duration_ms:end-at,in_point,...(i===2?{speed:.4}:{}),width:"96%",height:"89%",plane:"front",layer_order:i,
      border_color:"$surface",border_width:22,muted:true,auto_normalize:true,
      track:{start_ms:at,end_ms:end,material:"paper",receive:.57,path}});
    f.sound(i===0?"whoosh":"camera_shutter",land,-18);
  }
  f.cause("sign","time",10720,{lead_ms:182,settle_ms:270,mass:.23});
  f.on("text_and_captions",{id:"wish",content:"Wish you were here.",font_family:"Inter",font_weight:580,
    letter_spacing:"-0.042em",font_size:"3.6%",alignment:"center",vertical_alignment:"center",color:"$accent",
    track:{attach:[.5,.904],birth:{cause:"sign",from_scale:.76,overshoot:.025},material:"paper"}});
  f.music("ink",-7,{hard_mute_drop:[{at_ms:0,resume_ms:3200,ramp_ms:28}]});
  return f;
}
