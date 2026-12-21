import {Cut,type Desk} from "./session.js";

// One room, one subject, one thought carried through asymmetric breaths.
// The source is deliberately reused as editorial material, while the global
// camera and attached typography keep the room physically continuous.
export function studio(desk:Desk){
  const f=new Cut(desk,"showcase-4-studio");
  f.add("swap_theme",{tokens:{accent:"#d7442e",ink:"#17151b",surface:"#f7f4ed"}});
  const spans=[3533,2867,4267,3133,3867,2867,4267,3533];
  const labels=["ROOM FIRST","LET IT LAND","MOVE THE EYE","ONE THOUGHT","CARRIES ON","STAY HUMAN","IN FRAME","AWAKE"];
  let at=0;
  for(let i=0;i<spans.length;i++){
    const id=`chair${i}`,shot=`room${i}`;
    f.view(shot,spans[i]);
    f.take(id,18,{in_point:0,plane:"subject",track:{start_ms:at,end_ms:at+spans[i],material:"skin",receive:.68,
      anchors:{receiving_plane:[.509,.845],head:[.5,.309],eye_line:[.5,.366]}}});
    f.add("cut_out",{item_id:id,mode:"white_bg_key",threshold:.614,softness:.07,halo_clean:true,
      edge_feather:.34,edge_choke:.22,light_wrap:{radius_px:5,intensity:.27},
      drop_shadow:{distance_px:13,angle:64,opacity:.16,blur_px:34,color:"#2b232c"}});
    const cause=`birth${i}`;
    f.cause(cause,"cut",at+Math.min(340,spans[i]*.12),{lead_ms:150,settle_ms:210,tail_ms:430,
      mass:i%3===0?3.8:1.2,origin:[.5,.29],direction:i%2?[.7,-.25]:[-.6,.18]});
    f.cause("leave"+i,"camera",at+spans[i]-420,{lead_ms:170,settle_ms:190,tail_ms:360,mass:.7,direction:[i%2?.8:-.8,-.2]});
    f.on("text_and_captions",{id:`line${i}`,start_ms:at,end_ms:at+spans[i],content:labels[i],x:540,y:190,font_family:i%2?"Inter":"Anton",
      font_weight:i%2?760:500,font_size:i===0?120:90,letter_spacing:i%2?"-0.035em":"-0.018em",
      alignment:"center",vertical_alignment:"center",color:i%3===1?"$accent":"$ink",
      ink_bounds_align:true,shared_word_lock:`studio-${i}`,auto_clear_stack:true});
    f.track(`line${i}`,{start_ms:at,end_ms:at+spans[i],material:"paper",
      birth:{cause,from_scale:.82,overshoot:.035},release:{cause:"leave"+i,travel:[i%2?.24:-.24,-.1]}});
    at+=spans[i];
  }
  const keys=[
    [0,1.16,0,0,0],[620,1.0,-.004,.004,-.3],[3533,1.08,.006,-.004,.4],
    [6400,1.0,-.004,.006,-.5],[10667,1.12,.008,-.003,.45],[13800,.97,0,.005,-.35],
    [17667,1.06,-.005,-.004,.35],[20534,1.0,.006,.005,-.25],[24800,1.14,0,-.004,.45],
    [28200,1.2,0,0,0]
  ];
  f.add("world",{room:{cyclorama:["#f0efed","#bfc2c8"],light:[-.51,-.82],temperature:"#fff4e5",floor:.81,recoil:.66},
    aim:{item_id:"chair0",anchor:"eye_line",screen:[.5,.366]},
    camera:keys.map(([at_ms,scale,x,y,rotation])=>({at_ms,scale,xy:[x,y],rotation}))});
  f.voice(18,0,[0,3533]);
  f.music("ink",-23,{hard_mute_drop:[{at_ms:3533,resume_ms:3890,ramp_ms:24},{at_ms:13800,resume_ms:14140,ramp_ms:22},{at_ms:24800,resume_ms:25200,ramp_ms:20}]});
  f.sound("camera_shutter",430,-16);f.sound("whoosh",3533,-20);f.sound("whoosh",13800,-20);f.sound("camera_shutter",24800,-17);
  return f;
}
