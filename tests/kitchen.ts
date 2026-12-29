/** Second take. A rotated MOV with B frames and a moving subject, no cloud call. */
import assert from "node:assert/strict";
import fs from "node:fs";
import {client,display,inputs} from "./client.js";
const name=process.argv[2]??"kitchen-"+Date.now();
assert.match(name,/^[\w-]+$/);
const {root,send,file,save}=client(name);
const phase=process.argv[3]??"all";
const range:["0f","24f"]=["0f","24f"];
if(phase==="setup"||phase==="all"){
  if(fs.existsSync(root+"/HEAD"))throw Error("Choose a fresh kitchen proof directory.");
  const c=await send("01-create",{op:"create",assets:{kitchen:inputs.kitchen,desk:inputs.desk},fonts:{display},font:"display",
    format:{range,size:[720,1280],fps:[30,1]}});
  const graph=await send("02-take",{op:"apply",base:c.rev!,add:[
    {id:"talk",type:"video",asset:"kitchen",src:["126f","150f"],gain:-4,fade:["8ms","12ms"]},
    {id:"face",type:"track",clip:"talk",part:"face",ref:"11f"},
    {id:"actor",type:"track",clip:"talk",part:"person",ref:"11f"},
    {id:"matte",type:"matte",clip:"talk",ref:"3f",seed:[.45,.39],provider:"edgesam-matanyone-e",flow:"neuflow-v2"},
    {id:"preview",type:"matte",clip:"talk",provider:"rvm",flow:"dis"}
  ]});
  const f=await send("03-track",{op:"prepare",base:graph.rev!,targets:["face","actor"],range});
  const p=await send("04-preview",{op:"prepare",base:f.rev!,targets:["preview"],range:["2f","6f"]});
  const a=await send("05-prompt",{op:"prepare",base:p.rev!,targets:["matte"],range});
  const summary=[];
  for(let k=0;k<24;k++){
    const at=k+"f";
    const person=(await send("06-mask-"+k,{op:"measure",id:"matte",what:"track",at})).result;
    const face=(await send("06-face-"+k,{op:"measure",id:"face",what:"track",at})).result;
    summary.push({at,pts:person.pts,confidence:person.confidence,unsupported:person.separation.unsupported,
      gaps:person.separation.gaps,face:face.output});
  }
  save("coverage.json",summary);
  console.log("Pinned",a.rev);
}


if(phase==="direct"||phase==="all") {
  const base=(await send("07-graph",{op:"inspect"})).rev!;
  const c=await send("08-rvm",{op:"apply",base,set:[{path:"talk.cutout",value:"preview"}]});
  assert.equal(c.state,"pending");
  await send("09-preview",{op:"render",kind:"png",rev:c.rev!,at:"3f",out:file("preview.png")});
  const fail=await send("10-missing",{op:"render",kind:"png",rev:c.rev!,at:"1f",out:file("missing.png")},3);
  assert.equal(fail.diagnostics[0].code,"evidence_pending");assert.ok(!fs.existsSync(file("missing.png")));
  const shot=await send("11-shot",{op:"apply",base:c.rev!,set:[
    {path:"talk.cutout",value:null},{path:"talk.lock",value:{track:"face",anchor:[340,510],zoom:1.125}}],add:[
    {id:"home",type:"text",text:"HOME",fill:"#FFF0BE",width:602,position:[360,298],behind:"matte",tracking:-0.003},
    {id:"bolt",type:"shape",geometry:"rect",size:[820,26],position:[360,470],fill:"#F2461C",behind:"matte"},
    {id:"grow",target:"bolt.scale",keys:[{at:"0f",value:[0.01,1]},{at:"10f",value:[1,1]}],ease:"out"},
    {id:"land",target:"home.scale",keys:[{at:"0f",value:0.72},{at:"10f",value:1}],ease:"out"}
  ]});
  assert.equal(shot.state,"ready",JSON.stringify(shot.diagnostics));
  await send("12-poster",{op:"render",kind:"png",rev:shot.rev!,at:"11f",out:file("home.png")});
  const out=await send("13-movie",{op:"render",kind:"mp4",rev:shot.rev!,out:file("home.mp4")});
  assert.equal(out.result.audit.video.decoded,24);
  const sample=await send("14-pts",{op:"measure",what:"source",id:"talk",rev:shot.rev!,at:"12f"},0,true);
  assert.equal(sample.result.sample.pts,2740);
  const bad=await send("15-invalid",{op:"apply",base:shot.rev!,set:[{path:"bolt.size",value:[820,580]}]},3);
  assert.equal(bad.diagnostics[0].code,"background_unsupported");
  const after=await send("16-check",{op:"inspect",id:"bolt"},0,true);
  assert.equal(after.rev,shot.rev);
}
