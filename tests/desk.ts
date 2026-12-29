/** Public requests only. Each run gets a new project, including its own immutable HEAD. */
import path from "node:path";
import fs from "node:fs";
import assert from "node:assert/strict";
import {client,inputs,display} from "./client.js";
import type {Request} from "../src/backend.js";

const run=process.argv[2]??"desk-"+Date.now();
console.log("Proof directory",run);
assert.match(run,/^[\w-]+$/);
const {root,dir,send,save,file}=client(run);
const phase=process.argv[3]??"all";
if(!["all","setup","track","matte","direct","original","revise","revision","rerender"].includes(phase))throw Error("Unknown proof phase");
if((phase==="all"||phase==="setup")&&fs.existsSync(path.join(root,"HEAD")))throw Error("Choose a fresh proof directory under _test/runs.");
const seed=[.47,.46],ref="13f";
const range:["0s","317f"]=["0s","317f"];
const call=async(name:string,r:Request,cli=false)=>(await send(name,r,0,cli));
if(phase==="setup"||phase==="all") {
  const created=await call("01-create",{op:"create",format:{size:[1080,1920],fps:[30,1],range:["0s","12s"]},
    assets:{desk:inputs.desk},font:"display",fonts:{display,body:{fontPackage:"@fontsource-variable/space-grotesk",weight:700},
      mono:{fontPackage:"@fontsource-variable/jetbrains-mono",weight:600},roman:{fontPackage:"@fontsource-variable/fraunces",weight:520,style:"italic"}}});
  const receipts="_test/runs/first-speech/cache/receipts/groq";
  if(fs.existsSync(receipts))fs.cpSync(receipts,path.join(root,"cache/sound/receipts/groq"),{recursive:true,errorOnExist:true,force:false});
  const take=await call("02-take",{op:"apply",base:created.rev!,add:[
    {id:"talk",type:"video",asset:"desk",src:["2.9s","14.9s"],gain:-2,fade:["4ms","24ms"]}]});
  const timed=await call("03-speech",{op:"prepare",base:take.rev!,targets:["speech:talk"],range:["0s","12s"],language:"en",
    allowRemote:process.argv.includes("--allow-groq")?["speech"]:[]});
  const heard=await call("04-words",{op:"measure",id:"talk",what:"words"},true);
  console.log(heard.result.words.map((w:any)=>w.word).join(" "));
  const subjects=await call("05-subjects",{op:"apply",base:timed.rev!,set:[{path:"talk.until",value:"317f"}],add:[
    {id:"face",type:"track",clip:"talk",part:"face",seed:[.50,.46]},
    {id:"finger",type:"track",clip:"talk",part:"right_index",seed,ref:"19f"},
    {id:"speaker",type:"matte",clip:"talk",provider:"edgesam-matanyone-e",flow:"neuflow-v2",seed,ref,
      positive:[[.42,.74],[.20,.64],[.678,.682],[.75,.626]],negative:[[.2,.46],[.696,.433]]}
  ]});
  assert.equal(subjects.state,"pending");
}
if(phase==="track"||phase==="all"||phase==="matte") {
  let base=(await call("06-graph",{op:"inspect"})).rev!;
  if(phase!=="matte"){
    // The take cuts between displays 179 and 180. Each side starts a new face witness.
    const face=await call("07a-front",{op:"prepare",base,targets:["face"],range:["0f","93f"]});
    assert.equal(face.state,"ready");base=face.rev!;
    const turn=await call("07b-side",{op:"prepare",base,targets:["face"],range:["93f","317f"]});
    assert.equal(turn.state,"ready");base=turn.rev!;
    const hand=await call("08-hand",{op:"prepare",base,targets:["finger"],range:["18f","52f"]});
    assert.equal(hand.state,"ready");base=hand.rev!;
  }
  if(phase!=="track") {
    const person=await call("09-person",{op:"prepare",base,targets:["speaker"],range:["13f","89f"]});
    assert.equal(person.state,"ready");
  }
}


function intent(name:string) {
  return JSON.parse(fs.readFileSync(new URL("./desk/"+name+".json",import.meta.url),"utf8").replace(/^\uFEFF/,""));
}
if(phase==="direct"||phase==="all") {
  const start=await call("10-before",{op:"inspect"});
  const open=await call("11-opening",{op:"apply",base:start.rev!,...intent("opening")});
  const ticket=await call("12-score",{op:"apply",base:open.rev!,...intent("score")});
  const tie=await call("13-compare",{op:"apply",base:ticket.rev!,...intent("tie")});
  for(const reply of [open,ticket,tie])assert.equal(reply.state,"ready",JSON.stringify(reply.diagnostics));
  assert.ok(open.result.dependencies["speech:talk"]);
  const rev=tie.rev!;
  const old=await call("14-original",{op:"inspect",rev},true);
  const at="42f";
  const face=await call("15-lock",{op:"measure",id:"face",at,rev});
  const finger=await call("16-track",{op:"measure",id:"finger",at,rev});
  const spark=await call("17-follow",{op:"measure",id:"spark",at,rev});
  const close=(a:number[],b:number[])=>a.every((x,i)=>Math.abs(x-b[i])<1e-4);
  assert.ok(close(face.result.output,[570,798]));
  assert.ok(!close(face.result.output,face.result.unlocked));
  const [x,y]=finger.result.output;
  assert.ok(close(spark.result.box.center,[x-62,y-88]));
  const card=await call("18-perspective",{op:"measure",id:"ticket",at:"word:61.start",rev});
  assert.ok(card.result.box.top>0);
  const glyph=await call("19-ink",{op:"inspect",path:"title.glyph[4]",at:"65f",rev});
  assert.equal(glyph.result.text.text,"B");
  save("pins.json",{original:rev,part:glyph.result.part.id,project:old.result.schema});
}
const loadPins=()=>JSON.parse(fs.readFileSync(file("pins.json"),"utf8"));
if(phase==="original"||phase==="all"||phase==="rerender"){
  const rev=loadPins().original;
  const film=await call("20-original",{op:"render",kind:"mp4",rev,range,out:file("original.mp4")});
  assert.equal(film.result.audit.video.decoded,317);assert.equal(film.result.audit.audio.decoded,507200);
  await call("21-wav",{op:"render",kind:"wav",rev,range,out:file("mix.wav")},true);
  await call("22-edge",{op:"render",kind:"png",rev,at:"42f",out:file("behind.png")});
  await call("23-title",{op:"render",kind:"png",rev,at:"65f",out:file("original.png")},true);
  await call("24-shutter",{op:"render",kind:"png",rev,at:"122f",out:file("shutter.png")});
}
if(phase==="revise"||phase==="all"){
  const pins=loadPins();
  const change=await call("25-change",{op:"apply",base:pins.original,...intent("revise")},true);
  const rev=change.rev!;
  assert.equal(change.state,"ready");
  const old=await call("26-old",{op:"inspect",rev:pins.original});
  const reopened=await call("27-reopened",{op:"inspect",rev},true);
  assert.deepEqual(old.result.bindings,reopened.result.bindings);
  for(const id of old.result.order)if(id!=="title")assert.deepEqual(old.result.nodes[id],reopened.result.nodes[id]);
  const b=await call("28-preserved",{op:"inspect",path:"title.part["+pins.part+"]",rev,at:"65f"});
  assert.equal(b.result.text.text,"B");assert.notEqual(b.result.part.index,4);
  assert.deepEqual(b.result.part.style,old.result.parts[pins.part].style);
  assert.deepEqual(change.result.dependencies["speech:talk"],old.result.bindings["speech:talk"]);
  save("pins.json",{...pins,revision:rev});
}
if(phase==="revision"||phase==="all"||phase==="rerender"){
  const rev=loadPins().revision;
  const movie=await call("29-revision",{op:"render",kind:"mp4",rev,range,out:file("revised.mp4")},true);
  assert.equal(movie.result.audit.video.decoded,317);
  // A fully warm repeat can also reuse the revised headline. Check the exact
  // cross-revision plan keys and decoded frames in desk-compare.
  if(phase==="rerender")assert.ok(movie.result.reused>=279);
  else assert.equal(movie.result.reused,279);
  await call("30-revised",{op:"render",kind:"png",rev,at:"65f",out:file("revised.png")});
  const wav=await call("31-wav",{op:"render",kind:"wav",rev,range,out:file("revised.wav")});
  assert.equal(wav.result.verification.decoded,507200);
}
