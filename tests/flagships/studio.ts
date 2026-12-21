import {Cut,type Desk} from "./session.js";

// A postcard from the place a restless eye goes. The original hand close
// starts the pullback. The last glance gets the full width of the screen.
export function studio(desk:Desk){
  const f=new Cut(desk,"showcase-4-studio");
  f.view("Elsewhere",2667);
  f.add("swap_theme",{tokens:{accent:"#dd3b25",ink:"#191525",surface:"#fffaf1"}});
  f.take("chair",18,{duration_ms:3533,plane:"subject"});
  f.add("world",{room:{cyclorama:["#f0efed","#c3c6cb"],light:[-.51,-.82],temperature:"#fff4e5",floor:.81,recoil:.66},
    aim:{item_id:"chair",anchor:"eye_line",screen:[.50,.366]},
    camera:[{at_ms:0,xy:[0,0],scale:2.58},{at_ms:440,xy:[0,.006],scale:1.04},
      {at_ms:1550,xy:[.008,.004],scale:1},{at_ms:2180,xy:[.005,.018],scale:1.08},
      {at_ms:2667,xy:[0,0],scale:3.38}]});

  f.add("cut_out",{item_id:"chair",mode:"white_bg_key",threshold:.614,softness:.07,
    halo_clean:true,edge_feather:.34,edge_choke:.22,light_wrap:{radius_px:5,intensity:.27},
    drop_shadow:{distance_px:13,angle:64,opacity:.155,blur_px:34,color:"#2b232c"}});
  f.track("chair",{end_ms:3533,material:"skin",receive:.68,anchors:{receiving_plane:[.509,.845],head:[.5,.374],eye_line:[.5,.366]}});
  f.cause("land","gesture",500,{lead_ms:153,settle_ms:235,tail_ms:460,mass:4.6,origin:[.5,.275]});
  f.cause("lift","gesture",1920,{lead_ms:50,settle_ms:260,tail_ms:260,mass:.8,direction:[.3,-.7]});
  f.on("text_and_captions",{id:"thought",content:"Away",font_family:"Inter",font_weight:900,letter_spacing:"-0.067em",
    font_size:323,x:0,y:186,alignment:"center",max_width:1080,plane:"behind_subject",color:"$ink",
    ink_bounds_align:true,fixed_slot_layout:true,auto_clear_stack:false});
  f.track("thought",{material:"paper",birth:{cause:"land",accent:"$accent",from_scale:.045,bloom:.38},
    release:{cause:"lift",travel:[0,-.64],depth:-.12}});
  f.cause("depart","gesture",840,{lead_ms:190,settle_ms:268,tail_ms:545,mass:.83,direction:[.93,-.34]});
  for(const [j,i] of [1,12,6].entries()){
    const id="memory"+j;
    f.on("cut_clips",{action:"pip_window",id,src:f.src(i),start_ms:650,duration_ms:1840,freeze_frame:{at_ms:1210+j*500,duration_ms:1840},
      x:0,y:0,width:420,height:510,plane:"behind_subject",border_color:"$surface",border_width:15,
      muted:true,auto_normalize:true});
    f.track(id,{material:"paper",attention:"support",receive:.65,
      release:{cause:"lift",travel:[(j-1)*.64,-.94],depth:.15}});
  }
  f.add("trajectory_stack",{cause:"depart",items:["memory0","memory1","memory2"],from:[1.36,.64],
    via:[.63,.22],to:[.5,.474],fan:[.236,-.019],spread_deg:17,depth_step:.028});
  f.view("Here",866);
  f.quiet(2667,3533);
  f.voice(18,0,[0,3533]);
  f.sound("whoosh",411,-18);f.sound("camera_shutter",512,-14);
  f.sound("whoosh",2220,-19);
  return f;
}
