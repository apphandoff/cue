// Public authoring helpers shared by both tiers. They emit ordinary JSON edits.
// The score is source media. Nothing here paints or encodes a picture.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import {callTool} from "../src/tools.js";
import {REPO,CAFE,PODCAST,STUDIO,TALK} from "./proof-project.js";
import {type Score,record} from "./proof-v03-score.js";

export const out=path.join(REPO,"out");
export const shorts=path.join(out,"v0.3-proofs");
export const roots=path.join(out,"v0.3-projects");
export const movies=[4,5,7,8,10,11,12,15,19];
export function roll(i:number){
  if(i>19)return [PODCAST,STUDIO,TALK,CAFE][i-20];
  return `assets/test-onto/practice-clip-${String(i).padStart(2,"0")}.${movies.includes(i)?"mov":"mp4"}`;
}
export type Fields=Record<string,unknown>;
export type Op=Fields&{op:string};
export const frame=(i:number)=>Math.round(1000*i/30);
export const shutter={cut_aware_shutter:true,shutter_angle:153,adaptive_samples:true};
export const grade={look_preset:"teal_warm_skin",look_strength:.51,skin_protect:.87,contrast:1.05,vignette:{intensity:.18}};
export const paper={type:"paper_dot_grid",color:"$surface",dot_spacing_px:29,dot_size_px:1.55,dot_opacity:.16};
export const dark={type:"dark_ruled",color:"$bg",line_spacing_px:48,line_opacity:.072};
export const print={look_preset:"silver_gelatin",look_strength:.91,skin_protect:.38,saturation:.04};
export const themes={
  rush:{accent:"#e2fc39",bg:"#11171b",ink:"#fbf5e8",surface:"#deddd6",glow:"#fc582b",font_body:"Space Grotesk",grain_intensity:.048},
  ink:{accent:"#7544bd",bg:"#221d2c",ink:"#241d29",surface:"#f6efda",glow:"#d7b3ff",font_body:"Inter",grain_intensity:.051},
  post:{accent:"#ef4c2c",bg:"#143c41",ink:"#f8e9c9",surface:"#efe1bf",glow:"#fabb47",font_body:"Space Grotesk",grain_intensity:.068},
};
export type Theme=keyof typeof themes;
export const cue=async<T=unknown>(project:string,name:string,args:Fields={})=>callTool(name,{project,...args}) as Promise<T>;
export function asset(project:string,index:number){
  // Use one source path across all edits, including both Space bindings.
  // Keeping the reference relative also lets the library move with the repo.
  return path.relative(project,path.join(REPO,roll(index))).split(path.sep).join("/");
}
export class Film {
  ops:Op[]=[];
  project:string;
  shot="";
  start=0;duration=0;length=0;
  serial=0;
  sources=new Set<number>();
  constructor(readonly name:string,readonly theme:Theme,readonly w=1080,readonly h=1920){
    this.project=path.join(roots,name);
    this.ops.push({op:"swap_theme",tokens:themes[theme]});
  }
  src(index:number){this.sources.add(index);return asset(this.project,index);}
  add(op:string,fields:Fields={}){
    this.ops.push({op,...fields});
  }
  scene(id:string,duration:number,options:{camera?:Fields;grade?:Fields;effects?:Fields[];ground?:Fields}={}){
    this.shot=id;this.start=this.length;this.duration=duration;this.length+=duration;
    this.add("add_shot",{id,duration_ms:duration});
    const shot_id=id;
    if(options.ground)this.ground(options.ground);
    if(options.grade)this.add("color_grade_and_looks",{shot_id,...options.grade});
    this.add("effects_and_surfaces",{shot_id,effects:[...options.effects??[],
      {type:"film_grain",intensity:"$grain_intensity",stock:"kodak-5207",size:1.28,seed:this.length},
      {type:"anti_banding_dither",strength:.95}]});
    this.add("camera_and_motion",{shot_id,zoom:1.038,continuous_drift:{speed:10,direction:14},
      camera_motion_blur:shutter,overscan_clamp:true,...options.camera});
    return this;
  }
  ground(ground:Fields){this.add("backgrounds_and_scrims",{shot_id:this.shot,ground});}
  scrim(max_opacity=.86,height_pct=42,edge="bottom",color="#0a0d11"){this.ground({type:"gradient_scrim",edge,max_opacity,height_pct,color});}
  on(op:string,fields:Fields={}){this.add(op,{shot_id:this.shot,...fields});}
  video(index:number,options:Fields={},id=this.shot+"_v"+this.serial++){
    this.on("cut_clips",{action:"add",id,src:this.src(index),auto_normalize:true,muted:true,duration_ms:this.duration-Number(options.start_ms??0),...options});
    return id;
  }
  pip(index:number,x:number,y:number,width:number,height:number,opts:Fields={}){
    const id=this.shot+"_p"+this.serial++;
    this.on("cut_clips",{action:"pip_window",id,src:this.src(index),auto_normalize:true,muted:true,
      duration_ms:this.duration,x,y,width,height,border_width:0,plane:"front",...opts});
    return id;
  }
  cut(item_id:string,style="natural",opts:Fields={}){
    this.add("cut_out",{item_id,mode:"person",style,halo_clean:true,edge_feather:1.15,edge_choke:.7,
      light_wrap:{radius_px:6,intensity:.38},drop_shadow:{distance_px:21,angle:114,blur_px:28,color:"#140e18",opacity:.34},...opts});
    return item_id;
  }
  type(content:string,y:number,font_size:number,opts:Fields={},id=this.shot+"_t"+this.serial++){
    this.on("text_and_captions",{id,content,x:64,y,font_size,font_family:"$font_body",font_weight:680,
      alignment:"center",max_width:this.w-128,color:"$ink",letter_spacing:"-0.035em",
      fixed_slot_layout:true,ink_bounds_align:true,auto_clear_stack:{group:this.shot,min_gap_px:12},...opts});
    return id;
  }
  kicker(text:string,y:number,opts:Fields={}){
    return this.type(text,y,28,{font_family:"JetBrains Mono",font_weight:575,letter_spacing:3,...opts});
  }
  hero(text:string,y:number,size:number,opts:Fields={}){
    return this.type(text,y,size,{font_family:"$font_hero",font_weight:400,letter_spacing:"-0.013em",...opts});
  }
  italic(text:string,y:number,size:number,opts:Fields={}){
    return this.type(text,y,size,{font_family:"$font_accent",italic:true,font_weight:585,letter_spacing:"-0.051em",...opts});
  }
  graphic(type:string,x:number,y:number,width:number,height:number,data:Fields={},opts:Fields={}){
    const id=this.shot+"_g"+this.serial++;
    this.on("cards_shapes_and_graphics",{id,x,y,width,height,graphic:{type,...data},...opts});
    return id;
  }
  enter(item_id:string,move="slide",opts:Fields={}){
    this.add("in_out_animations",{item_id,move,duration_ms:218,speed_curve:"settle",direction:"up",
      ...(move==="slide"?{distance:65}:{}),...opts});
    return item_id;
  }
  mask(item_id:string,shape:string,geometry_dials:Fields={},opts:Fields={}){
    this.add("masks_and_reveals",{item_id,shape,geometry_dials,feather_px:1.18,...opts});
  }
  color(item_id:string,options:Fields){this.add("color_grade_and_looks",{item_id,...options});}
  fx(item_id:string,...effects:Fields[]){this.add("effects_and_surfaces",{item_id,effects});}
  splice(type:string,opts:Fields={}){
    this.add("transitions",{to_shot_id:this.shot,type,duration_ms:233,carry_velocity:true,...opts});
  }
  macro(name:string,dials:Fields){this.add("apply_macro",{name,dials:{shot_id:this.shot,...dials}});}
  hit(sfx:string,local=0,volume_db=-13,extra:Fields={}){
    this.add("audio_and_sfx",{action:"sfx_place",sfx,volume_db,peak_align_ms:this.start+local,
      variation_seed:this.ops.length+7,...extra});
  }
  voice(index:number,start_ms:number,from:number,to:number,volume_db=0){
    this.add("audio_and_sfx",{action:"add_track",src:this.src(index),category:"dialogue",
      start_ms,trim:[from,to],volume_db,fade_in_out:{in_ms:8,out_ms:15,curve:"linear"}});
  }
  pin(item_id:string){this.add("update_asset",{item_id,pinned:true});return item_id;}
  score(drop?:[number,number][],db:number|Fields[]=-3,score:Score=this.theme){
    const src="assets/"+score+".wav";
    record(path.join(this.project,src),score,this.length);
    this.add("audio_and_sfx",{action:"add_track",src,category:"music",volume_db:db,
      fade_in_out:{in_ms:8,out_ms:155,curve:"log"},
      ...(drop?{hard_mute_drop:drop.map(([at_ms,resume_ms])=>({at_ms,resume_ms,ramp_ms:19}))}:{})});
    this.add("audio_and_sfx",{action:"loudness_master",target_lufs:-14,true_peak_dbtp:-1});
  }
  async build(){
    const root=this.project;
    await callTool("project_init",{path:root,resolution:[this.w,this.h],fps:30,overwrite:true});
    console.log(this.name,"building",this.length,"ms",this.ops.length,"edits",[...this.sources]);
    let offset=0;
    try{
      while(offset<this.ops.length){
        // The public batch contract permits 200 edits. Split on shot
        // boundaries so a shot and its layer dependencies travel together.
        let end=Math.min(offset+200,this.ops.length);
        if(end<this.ops.length)while(end>offset&&this.ops[end].op!=="add_shot")end--;
        if(end===offset)throw new Error("a single shot contains over 200 edits");
        await cue(root,"apply_edits",{ops:this.ops.slice(offset,end),measure:false});
        offset=end;
      }
    }
    catch(e){
      const index=offset+Number(String(e).match(/(?:op|index)[ #:\[]+(\d+)/i)?.[1]);
      if(Number.isFinite(index))console.error("edit near",index,this.ops.slice(Math.max(0,index-1),index+2));
      throw e;
    }
    await cue(root,"save_checkpoint",{name:"master"});
  }
}

export const results=new Map<string,Master>();
export type Master={
 path:string;duration_ms:number;render_fps:number;render_ms:number;render_seconds:number;fps:number;frames:number;encoder:string;render_devices:string[];
 chunk_render_cache:{rendered_frames:number;hits:number;misses:number;audio_hit:boolean};
 verify:{ok:boolean;loudness:{lufs:number;true_peak_db:number};integrity:{ok:boolean}};
};
export async function deliver(f:Film,no?:number){
  const {project,name}=f,dir=no?out:shorts;
  fs.mkdirSync(dir,{recursive:true});
  const stem=path.join(dir,no?"v0.3-showcase-"+no:name);
  const output_path=stem+(no?"-"+name:"")+".mp4";
  const preflight=await cue<{ok:boolean;elapsed_ms:number}>(project,"preflight");
  console.log(name,"preflight",preflight);
  assert.ok(preflight.ok&&preflight.elapsed_ms<50,JSON.stringify(preflight));
  const args={output_path,quality:"final",codec:"h264",hardware_accel:true,workers:2,crf:21,audio_bitrate:"256k"};
  const master=await cue<Master>(project,"export_video",{...args,refresh_cache:process.argv.includes("--refresh")});
  const {render_fps,render_seconds,chunk_render_cache:cache,verify,frames}=master;
  const integrity=await cue<{ok:boolean}>(project,"color_tag_and_pts_check",{file:output_path});
  const audio=verify.loudness;
  console.log(name,{render_fps,render_seconds,devices:master.render_devices,hits:cache.hits,rendered:cache.rendered_frames,frames,integrity:integrity.ok,audio});
  assert.ok(verify.ok&&integrity.ok&&audio&&Math.abs(audio.lufs+14)<=1&&audio.true_peak_db<=-1);
  assert.equal(frames,Math.round(f.length*30/1000));
  if(process.argv.includes("--refresh")){
    assert.equal(cache.hits,0);
    assert.equal(cache.rendered_frames,frames);
    assert.equal(cache.misses,Math.ceil(frames/(master.fps*2)));
    assert.equal(master.encoder,"webcodecs");
    assert.ok(master.render_devices.length&&master.render_devices.every(d=>!/swiftshader|llvmpipe|software/i.test(d)),master.render_devices.join("; "));
  }
  results.set(name,master);
  const data={preflight,master,integrity};
  fs.writeFileSync(path.join(project,"verification.json"),JSON.stringify(data,null,2));
  const film={video_path:output_path,output_path:stem+"-filmstrip.png",tile_width:no?(f.w>f.h?376:278):(f.w>f.h?358:248),count:no?36:12};
  await cue(project,"render_filmstrip",film);
  if(no)await cue(project,"render_cut_joins",{video_path:output_path,output_path:stem+"-cut-joins.png",tile_width:f.w>f.h?312:196});
  return master;
}
