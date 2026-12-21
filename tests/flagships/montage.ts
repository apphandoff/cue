import {Cut,type Desk,type Fields} from "./session.js";

// The long way home. The orbit of a driveway becomes an arch and finally
// a walking figure. All camera keys below live on the same 900-frame clock.
export function montage(desk:Desk){
  const f=new Cut(desk,"showcase-1-montage");
  const ms=(frames:number)=>Math.round(frames*1000/30);
  f.add("swap_theme",{tokens:{ink:"#fffbea",accent:"#ecff38"}});
  f.add("world",{camera:[
    [0,1.44,.028,.034,-3],[18,1.085,.013,.007,0],[60,1.13,-.025,0,0],[73,1.36,.02,.033,2],
    [99,1.12,.012,-.01,0],[154,1.05,.01,0,0],[188,1.32,-.02,.04,-3],
    [215,1.078,0,0,0],[313,1.16,.03,0,.6],[367,1.12,.02,.01,0],[411,1.31,-.032,-.04,2],
    [455,1.05,0,0,0],[533,1.137,.012,.009,-1],[582,1.04,-.005,0,0],[620,1.22,0,-.04,0],
    [678,1.1,0,0,0],[746,1.26,.02,.02,2],[770,1.086,.012,.003,0],[900,1.04,0,0,0],
  ].map(([t,scale,x,y,rotation])=>({at_ms:ms(t),scale,xy:[x,y],rotation}))});
  const take=(name:string,end:number,n:number,in_point:number,options:Fields={},throwAngle?:number)=>{
    const t=f.length;
    f.view(name,ms(end)-t);
    f.take("v_"+name,n,{in_point,...options});
    f.on("color_grade_and_looks",{look_preset:"teal_warm_skin",look_strength:.46,skin_protect:.95,
      exposure:n===4?.23:n===6?.18:0,vibrance:.18,contrast:1.088,vignette:{intensity:.17}});
    if(throwAngle!==undefined){
      f.add("transitions",{to_shot_id:name,type:"whip_throw",carry_velocity:true,
        straddle_bias:"-4f/+4f",duration_ms:267,direction_angle:throwAngle,blur_strength:.82});
      f.sound("whoosh",t,-16);
    }
  };
  function mark(content:string,start:number,land:number,exit:number,y:number,dx:number,size:number){
    const id="word"+start,impact=id+"In",out=id+"Out";
    f.on("text_and_captions",{id,content,font_family:"Anton",font_size:size,font_weight:400,x:0,y,
      alignment:"center",max_width:1080,letter_spacing:"-0.025em",ink_bounds_align:true,
      color:content==="THE"?"$ink":"$accent",auto_clear_stack:false});
    f.cause(impact,"cut",ms(land),{lead_ms:ms(land-start),settle_ms:187,tail_ms:222,mass:2.2,direction:[dx,.35]});
    f.cause(out,"camera",ms(exit),{lead_ms:60,settle_ms:145,tail_ms:125,mass:.3});
    f.track(id,{start_ms:ms(start),end_ms:ms(exit+9),birth:{cause:impact,from_scale:.5,overshoot:.065},
      release:{cause:out,travel:[dx,-.18],depth:.13}});
    f.sound("tick",ms(land),-16);
  }
  take("leave",71,4,240,{speed:1.12});
  mark("TAKE",8,13,45,1240,-1.23,354);
  take("drive",99,3,320,{reframe_crop:{focus_x:.494,zoom:1.11}},-83);
  take("circle",112,1,3800);
  take("roof",157,2,8240,{speed:1.31});
  mark("THE",115,120,153,920,1.27,510);
  take("horizon",211,6,4900,{speed_ramp:[{t:0,speed:1.1},{t:900,speed:2.44},{t:1800,speed:.91}]},6);
  take("avenue",329,12,2700,{speed_ramp:[{t:0,speed:2.13},{t:2300,speed:.94},{t:3933,speed:1.45}]});
  mark("LONG",214,220,294,267,-1.3,365);
  take("walk",398,19,420,{speed:1.07},87);
  take("arch",414,12,15130);
  take("step",443,4,4090,{reframe_crop:{focus_x:.46,focus_y:.68,zoom:1.21}});
  take("outside",580,16,813,{speed:1.09});
  mark("WAY",451,456,512,1240,1.24,412);
  take("through",641,12,16590,{speed:1.8},-3);
  take("street",692,6,16210);
  take("over",707,1,14890);
  take("arrival",757,3,9540,{speed:1.53});
  take("home",900,19,2550,{speed:.94},96);
  f.quiet(ms(805),ms(900));
  f.music("rush",-4,{hard_mute_drop:[{at_ms:ms(394),resume_ms:ms(443),ramp_ms:25}]});
  return f;
}
