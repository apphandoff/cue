import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/mcp.js";
import { callTool } from "../src/tools.js";
import { applyOps } from "../src/ops.js";
import { writeProject, readProject, saveCheckpoint, flushCheckpoints, ensureDir } from "../src/store.js";
import { ProjectSchema } from "../src/schema.js";
import { evaluateProject } from "../src/tokens.js";
import { sceneAtGlobal } from "../src/renderer/scene.js";
import { fakeOracle } from "./fixtures.js";
import { run } from "../src/media/ffprobe.js";

let root:string;
const cue = (name:string,args:Record<string,unknown>={}) => callTool(name,{project:root,...args});
const edit = (...ops:unknown[]) => cue("apply_edits",{ops,measure:false});
const add = {op:"add_shot",id:"s",duration_ms:3000};
const title = {op:"add_text",shot_id:"s",id:"word",content:"Signal",font:"$font_hero",color:"$accent"};
const video = {op:"add_video",shot_id:"s",id:"v",src:"source.mp4",src_in_ms:250,src_out_ms:2250,start_ms:500};
beforeEach(()=>{
  root=fs.mkdtempSync(path.join(ensureDir(path.resolve("out","tests")),"core-"));
  writeProject(root,ProjectSchema.parse({version:"0.3",stage:{width:1080,height:1920},shots:[]}));
});
afterEach(()=>{flushCheckpoints();fs.rmSync(root,{recursive:true,force:true});});
describe("v0.3 compounding core",()=>{
  it("resolves typed references in numeric fields, fonts, colors and effects without baking", async()=>{
    await edit(add,title,
      {op:"add_shape",shot_id:"s",kind:"rectangle",id:"tag",corner_radius:"$corner_radius",fill:"$surface"},
      {op:"add_shadow",item_id:"tag",opacity:"$shadow_opacity",color:"$ink"},
      {op:"set_effects",shot_id:"s",effects:[{type:"filmGrain",params:{intensity:"$grain_intensity"}}]});
    const project = readProject(root);
    expect(project.shots[0].items[1]).toMatchObject({corner_radius:"$corner_radius",shadows:[{opacity:"$shadow_opacity"}]});
    const render = () => JSON.stringify(sceneAtGlobal({project,media:{url:s=>s,asset:s=>s,dims:()=>({w:1,h:1}),videoFrame:()=>""}},100));
    const before = render();
    project.tokens.accent="#336699";
    expect(render()).not.toEqual(before);
    await cue("swap_theme",{tokens:{$corner_radius:42,accent:"#335577",font_hero:"Fraunces",grain_intensity:0.12}});
    const s=evaluateProject(readProject(root)).shots[0];
    expect(s.items[0]).toMatchObject({font:"Fraunces",color:"#335577"});
    expect(s.items[1]).toMatchObject({corner_radius:42});
    expect(s.effects![0].params?.intensity).toBe(0.12);
    await expect(edit({op:"set_token",key:"accent",value:0.5})).rejects.toThrow(/type/);
    await expect(edit({op:"update_item",item_id:"word",set:{color:"$missing"}})).rejects.toThrow(/unknown style/);
    expect(readProject(root).tokens.accent).toBe("#335577");
  });
  it("ripples a marker, offset, locked caption, move, pinned range and rejects cycles", async()=>{
    await edit(add,{op:"add_marker",name:"drop",time_ms:1500}, {...title,start_ms:100,end_ms:1000},
      {...title,id:"t",start_ms:150,end_ms:900,anchor_lock:"word"},
      {...title,id:"tag",pin_to_range:"t"},
      {...title,id:"cue",anchor:{start:"tag.end - 3f",end:"@drop + 150ms"}},
      {op:"add_animation",item_id:"word",id:"mv",prop:"opacity",from:0,to:1,duration_ms:150,anchor:"@drop - 150ms"});
    const marker_id=readProject(root).markers[0].id;
    await edit({op:"set_asset_timing",item_id:"word",start_ms:400,end_ms:1300},{op:"update_marker",marker_id,time_ms:1800});
    const [head,t,tag,last]=readProject(root).shots[0].items;
    expect(t).toMatchObject({start_ms:450,end_ms:1200});
    expect(tag).toMatchObject({start_ms:450,end_ms:1200});
    expect(last).toMatchObject({start_ms:1100,end_ms:1950});
    expect(head.moves![0]).toMatchObject({start_ms:1650,end_ms:1800});
    await expect(edit({op:"set_anchor",target_id:"word",pin_to_range:"cue"})).rejects.toThrow(/cycle/);
    expect(readProject(root).anchors).toHaveLength(4);
  });
  it("expands starter specs into ordinary editable items",async()=>{
    const r = await applyOps(readProject(root),[add,video,
      {op:"apply_macro",name:"depth_headline",dials:{subject_id:"v",hero_text:"OPEN",accent_text:"now"}},
      {op:"apply_macro",name:"stagger_cards",dials:{shot_id:"s",items:["a.jpg",{src:"b.mp4",src_in_ms:200,speed:.6}],layout:"grid"}},
      {op:"apply_macro",name:"flicker_stack",dials:{shot_id:"s",clips:[{src:"a.mp4",speed:1.5},"b.mp4"],duration_ms:300,cadence_frames:[2,3]}}],
      {oracle:fakeOracle});
    const items = r.project.shots[0].items;
    expect(items.slice(0,3).map(it=>it.plane)).toEqual(["subject","behind_subject","front"]);
    expect(items.filter(it=>it.type==="box")).toHaveLength(2);
    expect(items[4]).toMatchObject({children:[{type:"video",pieces:[{src_in_ms:200,speed:.6}]}]});
    expect(items[7]).toMatchObject({pieces:[{src_in_ms:101,speed:1.5}]});
    expect(items.slice(5).map(it=>it.start_ms)).toEqual([0,67,167,233]);
    expect(items.at(-1)?.end_ms).toBe(300);
    await expect(applyOps(r.project,[{op:"apply_macro",name:"stagger_cards",dials:{shot_id:"s",items:["a.jpg"]}}])).rejects.toThrow();
  });
  it("saves portable slots, applies defaults and validates media at ingest",async()=>{
    const src=path.resolve("assets/test-onto/clip (2).mp4");
    await edit(add,{...video,src},title);
    const saved = await cue("save_space",{name:"broadcast",slots:[
      {name:"a_roll",type:"video",bind:[{item_id:"v",field:"src"}]},
      {name:"headlines",type:"text[]",bind:[{item_id:"word",field:"content"}]},
      {name:"accent_color",type:"color",bind:[{token:"$accent"}]},
    ],dial_defaults:{add_text:{size:90}}}) as {path:string};
    expect(fs.readFileSync(saved.path,"utf8")).not.toContain("clip (2)");
    const project=path.join(root,"clone");
    await callTool("clone_space",{space:saved.path,path:project});
    await expect(callTool("bind_slots",{project,bindings:{a_roll:"wrong.png"}})).rejects.toThrow();
    await callTool("bind_slots",{project,bindings:{a_roll:src,headlines:["Film"],accent_color:"#ab00bc"}});
    await callTool("apply_edits",{project,ops:[{op:"add_text",shot_id:"s",content:"test"}],measure:false});
    expect(readProject(project).shots[0].items[2]).toMatchObject({size:90});
    expect(readProject(project).shots[0].items[1]).toMatchObject({content:"Film"});
    const result = await callTool("preflight",{project}) as {ok:boolean;elapsed_ms:number};
    expect(result).toMatchObject({ok:true});
    expect(result.elapsed_ms).toBeLessThan(50);
  },30000);
  it("rejects corrupt media, empty masks, broken fonts, out-of-bounds layers and trims",async()=>{
    const src = path.join(root,"mask.mp4");
    await run("ffmpeg",["-v","error","-f","lavfi","-i","color=black:s=96x54:d=1","-c:v","libx264",src]);
    await edit(add,{...video,src},{...title,x:1500,font:"Missing Font 000"},
      {op:"set_layer_matte",item_id:"word",source_id:"v",mode:"luma"});
    const result=await cue("preflight") as {issues:{check:string}[]};
    expect(result.issues.map(i=>i.check)).toEqual(expect.arrayContaining(["matte_coverage_check","bounds_and_trim_check","media_and_font_check","canvas_clip_check"]));
    fs.writeFileSync(src,"broken");
    expect(await cue("preflight")).toMatchObject({ok:false,issues:expect.arrayContaining([expect.objectContaining({id:src})])});
  },30000);
  it("snapshots, compares and restores without duplicating media, including redo", async()=>{
    await edit(add,title); await cue("save_checkpoint",{name:"base"});
    const times=[];
    for(let i=0;i<21;i++){const t=performance.now();saveCheckpoint(root,"v"+i);times.push(performance.now()-t);}
    expect(times.sort((a,b)=>a-b)[10]).toBeLessThan(1);
    await edit({op:"set_token",key:"accent",value:"#001122"},{op:"update_item",item_id:"word",set:{x:60}});
    await cue("save_checkpoint",{name:"new"});
    expect(await cue("diff_checkpoints",{from:"base",to:"new"})).toMatchObject({changes:expect.arrayContaining([
      expect.objectContaining({path:"tokens.accent",after:"#001122"}),expect.objectContaining({path:"shots.s.items.word.x",after:60})])});
    await cue("revert_checkpoint",{name:"base"});
    expect(await cue("preflight")).toMatchObject({ok:true,reused:true});
    expect(readProject(root).shots[0].items[0].x).toBe(0);
    await cue("undo"); expect(readProject(root).shots[0].items[0].x).toBe(60);
    await cue("redo"); expect(readProject(root).shots[0].items[0].x).toBe(0);
  });
  it("returns the same full op schema through the CLI and MCP",async()=>{
    const cli=JSON.parse(execFileSync("node",["bin/cue.js","get_tool_schema","--name","add_text"],{encoding:"utf8"}));
    const [a,b]=InMemoryTransport.createLinkedPair();
    const server=createServer(),client=new Client({name:"s",version:"1"});
    await server.connect(a);await client.connect(b);
    try{
      const mcp=await client.callTool({name:"get_tool_schema",arguments:{name:"add_text"}});
      expect(mcp.structuredContent).toEqual(cli);
      expect(cli.input_schema.properties).toHaveProperty("font_axes");
      expect(cli.input_schema.properties).toHaveProperty("plane");
    }finally{await client.close();await server.close();}
  },30000);
});
