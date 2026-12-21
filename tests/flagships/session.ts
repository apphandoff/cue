// All creative work and rendering travel over the same public MCP stdio
// transport available to an external operator. Paths are repo relative.
import path from "node:path";
import fs from "node:fs";
import assert from "node:assert/strict";
import {Client} from "@modelcontextprotocol/sdk/client/index.js";
import {StdioClientTransport} from "@modelcontextprotocol/sdk/client/stdio.js";
import {record,type Score} from "../proof-v03-score.js";

export type Fields=Record<string,unknown>;
export type Edit={op:string}&Fields;
export const output=path.resolve("out");
export const roots=path.join(output,"v0.3-worlds");
export const reel=(i:number)=>"assets/test-onto/"+(i>19?
  ["clip (1).mp4","clip (2).mp4","IBl0wFSfAHpIyb7P.mp4","Man_working_in_coffee_shop_c2b7a449.mp4"][i-20]:
  "practice-clip-"+String(i).padStart(2,"0")+([4,5,7,8,10,11,12,15,19].includes(i)?".mov":".mp4"));
export class Desk{
  private traces=new Map<string,{name:string;arguments:Fields}[]>();
  client=new Client({name:"cue-projection",version:"0.3"});
  async open(){
    await this.client.connect(new StdioClientTransport({command:process.execPath,args:["bin/cue-mcp.js"],
      env:{...Object.fromEntries(Object.entries(process.env).filter((e):e is [string,string]=>e[1]!==undefined))}}));
  }
  async call(name:string,args:Fields){
    const result=await this.client.callTool({name,arguments:args},undefined,{timeout:1800000});
    const text=(result.content as {text:string}[])[0].text;
    if(result.isError)throw Error(name+" "+text);
    const value=JSON.parse(text);
    const init=name==="project_init"||name==="clone_space";
    const root=String(init?args.path:args.project);
    if(init&&[roots,path.join(output,"v0.3-projects")].includes(path.dirname(root)))this.traces.set(root,[]);
    const trace=this.traces.get(root);
    if(trace){
      trace.push({name,arguments:structuredClone(args)});
      fs.writeFileSync(path.join(root,"operations.json"),JSON.stringify(trace,null,2));
    }
    return value;
  }
  async compareTheme(project:string,shot_id:string,time_ms:number,tokens:Fields,output_path:string){
    const read=()=>JSON.parse(fs.readFileSync(path.join(project,"project.json"),"utf8"));
    const before=read(),name="theme-a";
    await this.call("save_checkpoint",{project,name});
    try{
      await this.call("swap_theme",{project,tokens});
      assert.deepEqual({...read(),tokens:before.tokens},before);
      const ab=await this.call("render_ab",{project,checkpoint_a:name,shot_id,time_ms,output_path});
      assert.ok(ab.changed_fraction>0&&ab.mean_abs_diff>0);
      console.log(output_path,ab.changed_fraction,ab.mean_abs_diff);
    }finally{
      await this.call("revert_checkpoint",{project,name});
      assert.deepEqual(read(),before);
    }
  }
  close(){return this.client.close();}
}

export class Cut{
  ops:Edit[]=[];
  project:string;
  duration=0;
  shot="";
  length=0;
  private recordings:{src:string;score:Score;length:number}[]=[];
  constructor(readonly desk:Desk,readonly name:string,readonly w=1080,readonly h=1920){
    this.project=path.join(roots,name);
  }
  src(n:number){return path.relative(this.project,path.resolve(reel(n))).replaceAll("\\","/");}
  add(op:string,fields:Fields){this.ops.push({op,...fields});}
  on(op:string,fields:Fields){this.add(op,{shot_id:this.shot,...fields});}
  view(id:string,duration_ms:number){
    this.shot=id;this.duration=duration_ms;this.length+=duration_ms;
    this.add("add_shot",{id,duration_ms});
  }
  take(id:string,i:number,fields:Fields={}){
    this.on("cut_clips",{action:"add",id,src:this.src(i),duration_ms:this.duration-Number(fields.start_ms??0),
      muted:true,auto_normalize:true,...fields});
  }
  track(item_id:string,fields:Fields){this.add("entity",{item_id,...fields});}
  cause(id:string,trigger:string,impact_ms:number,fields:Fields){this.add("cause",{id,trigger,impact_ms,...fields});}
  quiet(start_ms:number,end_ms:number){this.add("quiet",{start_ms,end_ms});}
  sound(sfx:string,peak_align_ms:number,volume_db:number){
    this.add("audio_and_sfx",{action:"sfx_place",sfx,peak_align_ms,volume_db,variation_seed:this.ops.length});
  }
  music(score:Score,db:number,extra:Fields={}){
    const src="assets/"+score+".wav";
    this.recordings.push({src,score,length:this.length});
    this.add("audio_and_sfx",{action:"add_track",src,category:"music",volume_db:db,
      fade_in_out:{in_ms:10,out_ms:165,curve:"log"},...extra});
  }
  voice(clip:number,start_ms:number,trim:number[],volume_db=0){
    this.add("audio_and_sfx",{action:"add_track",src:this.src(clip),category:"dialogue",start_ms,trim,volume_db,
      fade_in_out:{in_ms:7,out_ms:15,curve:"linear"}});
  }
  async request(name:string,fields:Fields={}){
    const args=name==="project_init"||name==="clone_space"?fields:{project:this.project,...fields};
    return this.desk.call(name,args);
  }
  async build(){
    for(const {src,score,length} of this.recordings)record(path.join(this.project,src),score,length);
    this.add("audio_and_sfx",{action:"loudness_master",target_lufs:-14,true_peak_dbtp:-1});
    await this.request("project_init",{path:this.project,resolution:[this.w,this.h],fps:30,overwrite:true});
    try{await this.request("apply_edits",{measure:false,ops:this.ops});}
    catch(e){
      const i=Number(/"op_index":\s*(\d+)/.exec(String(e))?.[1]);
      console.error(this.ops[i]);throw e;
    }
    const check=await this.request("preflight");
    console.log(this.name,"preflight",check.elapsed_ms,check.ok);
    if(!check.ok)throw Error(JSON.stringify(check).slice(0,1900));
  }
  async export(extra:Fields={}){
    const result=await this.request("export_video",{output_path:path.join(output,"v0.3-"+this.name+".mp4"),...extra});
    fs.writeFileSync(path.join(this.project,"delivery.json"),JSON.stringify(result,null,2));
    const {stage_ms,end_to_end_fps,gpu_fps,render_seconds,renderer_setup_ms,timings}=result;
    console.log(this.name,{stage_ms,end_to_end_fps,gpu_fps,render_seconds,renderer_setup_ms,timings,
      cache:result.chunk_render_cache.hits,loudness:result.verify.loudness});
    return result;
  }
}
