/** Offline CLI receipts. Requires the original three clips and saved pins.
 * Fork only the immutable inputs. No evidence preparation or network calls. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import type {Request} from "../src/backend.js";
import {client} from "./client.js";

const name="core-context-"+(process.argv[2]??Date.now());
assert.match(name,/^core-context-[\w-]+$/);
const root="_test/runs/",locks="core-build-locks/";
function fixture(label:string,folder:string,rev:number) {
  const c=client(name+"/"+label),src=path.resolve(root,folder,"edit");
  assert(!fs.existsSync(c.root),"Use a fresh run name.");
  for(const part of ["blobs","revisions"])fs.cpSync(path.join(src,part),path.join(c.root,part),{recursive:true});
  fs.copyFileSync(path.join(src,"revisions",rev+".json"),path.join(c.root,"HEAD"));
  const vision=path.join(src,"vision");
  if(fs.existsSync(vision))fs.symlinkSync(vision,path.join(c.root,"vision"),"junction");
  return {...c,send:(label:string,r:Request,status=0)=>c.send(label,r,status,true)};
}
const seconds=([a,b]:number[])=>a/b;
const context=(rev:number,range:Request["range"]):Request=>({op:"measure",what:"context",id:"talk",range,rev});

for(const [take,rev] of [["desk",13],["park",2]] as const) {
  const {send,save,file}=fixture(take,locks+take,rev);
  const reply=await send("01-context",context(rev,take==="desk"?["128f","180f"]:["3f","55f"]));
  const bytes=Buffer.byteLength(JSON.stringify(reply));
  assert(bytes<8192,String(bytes));
  const read=reply.result;
  assert.equal(read.views.length,6);
  const still=fs.readFileSync(read.sheet.path);
  fs.writeFileSync(file("source.jpg"),still);
  const {width,height}=await sharp(still).metadata();
  assert(width>=960&&height>=1120);
  for(const v of read.views) {
    assert(seconds(read.output[0])<=seconds(v.at)&&seconds(v.at)<seconds(read.output[1]));
    assert.equal((v.uvToOutput??read.uvToOutput).length,16);
  }
  if(take==="desk"){
    const baseline=root+"core-context-first-2/desk.json";
    if(fs.existsSync(baseline)){
      const old=JSON.parse(fs.readFileSync(baseline,"utf8")).result;
      for(const k of ["source","output","sourceSize","size","timeBase","cuts"])assert.deepEqual(read[k],old[k]);
      for(const k of ["valid","gaps"]){
        assert.deepEqual(read.tracks.finger[k],old.tracks.finger[k]);
        assert.deepEqual(read.subjects.speaker[k],old.subjects.speaker[k]);
      }
      assert.deepEqual(read.views.map((v:any)=>v.pts),old.views.map((v:any)=>v.pts));
      assert.deepEqual(read.speech.words.map((w:any)=>w.word),old.speech.words.map((w:any)=>w.word));
      save("size.json",{baseline,before:fs.statSync(baseline).size,after:bytes,
        views:Buffer.byteLength(JSON.stringify(read.views)),subjects:Buffer.byteLength(JSON.stringify(read.subjects))});
    }
    assert(read.speech.words.some((t:any)=>t.word==="navigate"&&t.anchor));
    assert.equal(read.speech.state,"observed");
    assert.deepEqual(read.speech.pauses,[]);
    assert(read.tracks.finger.samples.some((t:any)=>t.uv&&t.output&&t.confidence>0));
    assert(read.subjects.speaker.gaps.some((g:any)=>g.code==="identity_lost"));
    assert(read.tracks.finger.gaps.some((g:any)=>g.code==="evidence_pending"));
  }else{
    assert.equal(read.speech.state,"unknown");
    assert.deepEqual(read.speech.pauses,[]);
    assert(read.unrequested.includes("tracks"));
  }
  const witness=read.subjects.speaker.samples;
  assert(witness.some((x:any)=>x.core?.sourceBox&&x.core?.outputBox));
  const request=JSON.parse(fs.readFileSync(root+locks+take+".json","utf8")) as Request;
  const old=JSON.parse(fs.readFileSync(root+locks+take+".reply.json","utf8"));
  const bad=await send("02-crossing",request,3),d=bad.diagnostics[0];
  assert.equal(bad.rev,rev);
  for(const k of ["code","observed","project","node","requestId"] as const)assert.deepEqual(d[k],old.diagnostics[0][k]);
  const s=d.support!,first=s.failures[0].samples[0];
  assert(Array.isArray(first.footprint));
  assert.deepEqual(first.footprint[0],d.observed);
  assert(s.nearest&&s.verified?.length);
  assert.equal(!!s.refinement,take==="desk");
  const repair=await send("03-repair",{...request,set:s.verified});
  assert.equal(repair.state,"ready");
  assert.equal(repair.rev,rev+1);
  const prior=await send("04-prior-pin",{op:"inspect",rev});
  assert(!prior.result.nodes[d.node!]);
  const check=await send("05-detail",{op:"measure",rev,id:"talk",what:"context",at:first.at});
  const expected=first.footprint[0];
  const exact=check.result.subjects.speaker.samples[0];
  assert.equal(exact.pts,first.pts);
  assert(exact.unsupported.some((g:any)=>JSON.stringify(g.sourceBox)===JSON.stringify(expected.sourceBox)&&
    JSON.stringify(g.outputBox)===JSON.stringify(expected.outputBox)));
  save("comparison.json",{contextCalls:1,attempts:2,subsequentChecks:2,bytes,read:read.output,original:d.observed,
    runs:s.failures.length,failedSamples:s.failures.reduce((n,f)=>n+f.count,0),verified:s.verified,
    prior:prior.rev,repaired:repair.rev});
}
{
  const {send,save}=fixture("trim","stage-a-desk-proof",2);
  const page=await send("00-long",context(2,["0s","12s"]));
  assert(Buffer.byteLength(JSON.stringify(page))<12288);
  assert.deepEqual(page.result.next.range,[[6,1],[12,1]]);
  const assemble=await send("00-cut",{op:"apply",base:2,set:[{path:"talk.src",value:["2.9s","14.4s"]}],
    add:[{type:"video",id:"inset",asset:"desk",src:["0s","0.5s"],at:"talk.end"}]});
  const first=(await send("01-context",context(assemble.rev!,["5s","11s"]))).result;
  const token=first.speech.words.find((x:any)=>x.word==="the"&&x.anchor),pause=first.speech.pauses[0];
  const tail=(await send("01-tail",{...page.result.next,rev:assemble.rev})).result;
  assert(page.result.speech.words.filter((x:any)=>x.word==="the").length>=2);
  const end=tail.cuts.find((x:any)=>x.anchor==="talk.end");
  const authored=await send("02-author",{op:"apply",base:assemble.rev!,add:[
    {id:"stamp",type:"shape",geometry:"rect",size:[60,18],at:token.anchor,until:end.anchor},
    {id:"lift",target:"stamp.position",keys:[{at:"stamp.start",value:[220,220]},{at:pause.anchor,value:[220,140]}]},
    {id:"turn",target:"stamp.rotation",keys:[{at:"stamp.start",value:-20},{at:pause.anchor,value:0}]}
  ]});
  const before=(await send("03-before",{op:"inspect",id:"stamp",rev:authored.rev!})).result;
  const trim=await send("04-trim",{op:"apply",base:authored.rev!,set:[{path:"talk.src",value:["6.2s","14.4s"]}]});
  const after=(await send("05-after",{op:"inspect",id:"stamp",rev:trim.rev!})).result;
  const second=(await send("06-context",context(trim.rev!,["0s","6s"]))).result;
  const moved=second.speech.words.find((x:any)=>x.anchor?.token===token.anchor.token);
  const last=(await send("06-tail",context(trim.rev!,["6s","12s"]))).result;
  const rest=second.speech.pauses[0],cut=last.cuts.find((x:any)=>x.anchor==="talk.end");
  assert.equal(rest.anchor.token,pause.anchor.token);
  assert.deepEqual([moved.source,rest.source,cut.source],[token.source,pause.source,end.source]);
  for(const [rev,edge] of [[authored.rev,end],[trim.rev,cut]]){
    const next=(await send("cut-"+rev,{op:"measure",what:"source",id:"inset",rev,at:edge.at})).result;
    assert.equal(next.sample.displayID,0);
  }
  for(const [node,word,gap,edge] of [[before,token,pause,end],[after,moved,rest,cut]]){
    assert.deepEqual(node.range,[word.output[0],edge.at]);
    assert.equal(node.drivers.length,2);
    for(const d of node.drivers)assert.deepEqual(d.keys.map((k:any)=>k.at),[word.output[0],gap.output[0]]);
  }
  assert(Math.abs(seconds(before.range[0])-seconds(after.range[0])-3.3)<1e-8);
  const missing=await send("07-removed",{op:"measure",what:"time",rev:trim.rev!,at:page.result.speech.pauses[0].anchor},3);
  assert.equal(missing.diagnostics[0].code,"pause_missing");
  save("comparison.json",{token,pause,end,moved,rest,cut,before:before.drivers,after:after.drivers});
}
{
  const {send,save}=fixture("lock","stage-a-desk-proof",7);
  const loss:Request={op:"apply",base:7,add:[
    {id:"marker",type:"shape",geometry:"ellipse",size:[50,50],at:"90f",until:"100f",follow:{track:"face"}},
    {id:"eye",type:"camera",shutter:180},
    {id:"driver",type:"shape",geometry:"rect",size:[10,10],camera:"eye",z:1080,at:"85f",until:"110f"}
  ]};
  const gap=(await send("01-track",loss,3)).diagnostics[0];
  assert.equal(gap.code,"track_gap");
  assert(gap.support?.nearby?.output.length===2);
  assert(gap.support?.verified?.length);
  const read=(await send("02-interpolation",context(7,["90f","95f"]))).result;
  assert(read.tracks.face.interpolationGaps.some((g:any)=>g.reason==="independent track intervals"));
  const lock={track:"face",anchor:[540,940],zoom:1};
  const crop=(await send("03-crop",{op:"apply",base:7,set:[{path:"talk.lock",value:lock}]},3)).diagnostics[0];
  assert.equal(crop.code,"crop_unsupported");
  const bound=crop.support!.verified![0];
  assert.equal(bound.path,"talk.lock.zoom");
  assert(Number(bound.value)>=crop.support!.minimumZoom!);
  const repaired=await send("04-zoom",{op:"apply",base:7,set:[{path:"talk.lock",value:{...lock,zoom:bound.value}}]});
  assert.equal(repaired.rev,8);
  save("comparison.json",{track:gap.support?.failures,nearest:gap.support?.nearest,minimum:crop.support?.minimumZoom,bound});
}
{
  const {send,file}=fixture("kitchen","stage-a-kitchen-cut",6);
  const r=(await send("01-context",context(6,["65f","78f"]))).result;
  assert(r.tracks.face.samples.some((x:any)=>x.uv&&x.output));
  const still=fs.readFileSync(r.sheet.path),{width,height}=await sharp(still).metadata();
  const [w,h]=r.sheet.cell;
  assert.equal(width,w*r.sheet.columns);
  assert.equal(height,h*Math.ceil(r.views.length/r.sheet.columns));
  assert(Math.abs(w/h-r.sourceSize[0]/r.sourceSize[1])<.01);
  fs.writeFileSync(file("source.jpg"),still);
}
