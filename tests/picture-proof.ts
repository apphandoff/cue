import {client,inputs,display} from "./client.js";
import assert from "node:assert/strict";
const {file,send,save}=client(process.argv[2]??"D-letter");
const serif={fontPackage:"@fontsource-variable/fraunces",weight:640,style:"italic" as const};
if(!process.argv[3]){
  await send("01-create",{op:"create",assets:{desk:inputs.desk,kitchen:inputs.kitchen,display,serif},font:"display",format:{range:["0s","78f"]}});
  const block=save("landing.cue",`talk = footage("desk", src=[9s,11.6s], gain=-2dB)
room = footage("kitchen", src=[1.8s,4.4s], audio=false)
grade = effects(room, "grade", exposure=-.6)
dest = compose.text("Office", width=820px, pos=[540px,310px], fill="#FFF9E8", at=45f)
tag = compose.text("Café office days", width=655px, pos=[540px,540px], at=45f, spans=[{range:[0,4],font:"serif",fill:"#FFCA62"}])
landing = box(dest.glyph[0])
letter = compose.shape(dest.glyph[0].outline, width=landing.width, pos=landing.center, opacity=0, at=12f, until=45f)
move = motion(letter.pos, 12f, [(0f,[540px,930px]),(32f,landing.center)])
zoom = motion(letter.scale, 12f, [(0f,6),(32f,1)])
cut = transition(talk,room,12f,45f,keep=letter.coverage,tint=dest.fill)
open = motion(cut.expand, 12f, [(0f,1300px),(18f,0px)])
match = motion(cut.mix, 32f, [(0f,0),(44f-32f,1)])`);
  await send("02-direct",{op:"apply",base:0,file:block});
}
if(process.argv[3]!=="revised"){
  const type=await send("03-inspect",{op:"inspect",id:"tag"});
  const ffi=type.result.layout.glyphs.find((x:any)=>x.text==="ffi");
  assert(ffi,"Expected a shaped ffi glyph");
  const bad=await send("04-cluster",{op:"measure",expr:"box(tag.char["+(ffi.range[0]+1)+"])",at:"55f"},2);
  assert.equal(bad.diagnostics[0].code,"shared_cluster");
  const anchor=await send("05-good",{op:"measure",expr:"box(tag.char["+ffi.range[0]+":"+ffi.range[1]+"])",at:"55f"});
  assert(anchor.result.value.width>0);
}
for(const rev of [1,2]){
  if(rev===1&&process.argv[3]==="revised")continue;
  if(rev===2&&process.argv[3]!=="revised")await send("11-width",{op:"apply",base:1,cue:"change: dest.width = 546px"},0,true);
  const landing=await send("06-destination-"+rev,{op:"measure",expr:"box(dest.glyph[0],45f)",rev,at:"12f"});
  const letter=await send("07-letter-"+rev,{op:"measure",expr:"box(letter,44f)",rev,at:"44f"});
  for(const k of ["left","right","top","bottom"]){
    const a=landing.result.value[k],b=letter.result.value[k];
    assert(Math.abs(a-b)<.01,k+": "+a+" vs "+b);
  }
  for(const frame of [14,27,44,45]){
    await send("08-still-"+rev+"-"+frame,{op:"render",rev,at:frame+"f",kind:"png",out:file("landing-"+rev+"-"+frame+".png")});
  }
  if(process.argv[3]!=="stills")await send("09-film-"+rev,{op:"render",rev,kind:"mp4",out:file("landing-"+rev+".mp4")});
}
