// One second of real dialogue. All graph authoring and edits go through Cue.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdirSync,mkdtempSync} from "node:fs";
import {join,resolve} from "node:path";
import {execute,type Request} from "../src/backend.js";
import {add,frame,tick} from "../src/clock.js";
import {playback} from "./playback.js";

mkdirSync("scratch",{recursive:true});
const root=mkdtempSync(resolve("scratch","slice5-")),dir=join(root,"edit");
const range:[string,string]=["0s","1s"],times:Record<string,number>={};
let rev=0;
console.log(root);
async function call(request:Request,label?:string){
  const start=performance.now(),r=await execute(dir,request);
  if(label)console.log(label,times[label]=Math.round(performance.now()-start));
  assert(r.ok&&(r.state==="ready"||request.op==="apply"&&request.base===0),JSON.stringify(r.diagnostics));
  rev=r.rev!;
  return r.result as Record<string,any>;
}
const apply=(source:string)=>call({op:"apply",base:rev,source});
const movie=(name:string)=>call({op:"render",rev,kind:"mp4",lossless:true,verify:true,out:join(root,name+".mp4")},name);
const explain=(path:string,at:Request["at"])=>call({op:"explain",path,at});
const measure=async(expression:string,at:Request["at"])=>(await call({op:"measure",expression,at})).value;
const metrics=(file:string,...args:string[])=>execFileSync("ffmpeg",["-v","error","-i",file,...args,"-"],{windowsHide:true,encoding:"utf8"});
const frames=(file:string)=>metrics(file,"-an","-f","framehash").split(/\r?\n/).filter(x=>x.startsWith("0,"));
const audio=(file:string)=>metrics(file,"-vn","-c:a","pcm_f32le","-f","hash","-hash","sha256");
const pts=(file:string)=>execFileSync("ffprobe",["-v","error","-show_entries","packet=stream_index,pts,duration","-of","csv",file],{windowsHide:true,encoding:"utf8"});

await call({op:"create",format:{size:[540,960],fps:[30,1],range},assets:{file:{path:"_test/sample video to edit (3).mp4"}}});
await apply(`
talk = footage("file",src=[0s,1s],gain=-6)
hit = event(word("Elon",in=talk) + 3f, peak=6f, release=14f)
title = compose.text("Test",size=52px,pos=[270px,100px],at=hit.start,until=hit.start+18f)
couple(hit) {
  pop = drive(title.scale, [(0f,.5),(on_peak,1.3),(on_release,1)])
  sharp = drive(title.blur, [(0f,8px),(on_peak,2px),(on_release,0px)])
}
person = isolate_subject(talk,ref=talk.start)
room = reconstruct(talk,ref=talk.start,subject=person)
hand = track_person(talk,part="right_hand",ref=16f)
`);
const {tasks}=await call({op:"prepare",base:rev,targets:["hit","room","hand"],range,language:"en",allowRemote:["speech"]},"prepare");
assert(tasks.some((t:any)=>t.provider==="groq-whisper-large-v3"));
const {clip}=await call({op:"inspect",id:"talk"});
assert.equal((await call({op:"inspect",id:"hit"})).node.at.token,clip.speech.words[0].anchor.token);
const start=add(clip.speech.words[0].output[0],frame(3,[30,1]));
assert.deepEqual(await measure("hit.start","0f"),start);
const peak=add(start,frame(6,[30,1]));
const trace=await explain("title.scale",peak);
assert.equal(trace.base,1);
assert.equal(trace.drivers[0].id,"pop");
assert.equal(trace.drivers[0].value,1.3);
assert.equal(trace.final,1.3);
assert.equal(trace.transform.matrix[0],1.3);
assert.equal(trace.evidence["speech:talk"][0].digest,tasks.find((t:any)=>t.target==="speech:talk").digest);
assert.equal(await measure("title.blur",peak),2);
assert.deepEqual(await measure("box(title,t).center",peak),[270,100]);
const before=await movie("original");
await apply(`
change: hit.peak = 8f
change: pop.keys[1].value = 1.24
change: title.char[0].fill = #D50A18
`);
const next=add(start,frame(8,[30,1]));
assert.equal((await explain("title.scale",next)).final,1.24);
assert.equal(await measure("title.blur",next),2);
assert.notEqual(await measure("title.blur",peak),2);
assert.equal((await call({op:"inspect",path:"title.char[0]"})).authored.fill,"#D50A18");
const after=await movie("revision");
const a=frames(before.path),b=frames(after.path),first=tick(start,[30,1]);
assert.equal(a.length,30);assert.equal(b.length,30);
for(let i=0;i<30;i++)assert.equal(a[i]===b[i],i<first||i>=first+18);
assert.equal(after.reused,12);
assert(after.audio.cached&&after.audio.samples===48000);
assert.equal(audio(before.path),audio(after.path));
assert.equal(pts(before.path),pts(after.path));
console.log({first,unchanged:after.reused,audio:audio(after.path).trim(),pts:"identical"});

await apply(`
add_tool lift@1(hand:Track, labels:Collection, reach:Px, amount:Px) {
  influence = field(labels,1-smoothstep(0px,reach,distance(p,hand.xy)))
  liftY = property_relationship(labels.pos.y,-amount*influence,mode="add")
}
tags = compose.text(each({a:"A",b:"B"}),size=28px,fill=#FFFFFF,
                    pos=each({a:[130px,650px],b:[340px,650px]}))
wave = use(lift@1,hand=hand,labels=tags,reach=960px,amount=16px)
change: tags.b.fill = #FCB833
`);
const initial=await explain("tags.b.pos.y","16f");
assert.equal(initial.base,650);
assert.equal(initial.relationships[0].id,"wave__liftY");
assert(initial.final<650);
assert.equal(initial.final,650+initial.relationships[0].value);
assert(initial.evidence.hand[0].digest);
await apply("change: wave.amount = 32px");
const revised=await explain("tags.b.pos.y","16f");
assert.equal(revised.relationships[0].value,initial.relationships[0].value*2);
assert.equal((await call({op:"inspect",id:"tags.b"})).authored.fill,"#FCB833");
await apply("change: tags.b.fill = inherit()");
assert.equal((await call({op:"inspect",id:"tags.b"})).authored.fill,"#FFFFFF");
await apply(`
view = camera(scene=room)
stage = group("unbound",camera=view,over=talk)
bar = compose.shape("rect",parent=stage,size=[.36u,.08u],pos=[0u,0u,1.32u],yaw=40deg,fill=#00FF00)
cross = depth_occlusion(stage,person,room,band=.02u)
lamp = world_light(room,target=talk,pos=[.2u,-.1u,.4u],power=.4,reach=.5u)
lens = depth_blur(talk,scene=room,focus=1.3u,gain=18px,limit=12px)
left = compose.shape("rect",size=[24px,24px],pos=[45px,45px],fill=#FF0000)
right = compose.shape("rect",size=[24px,24px],pos=[45px,45px],fill=#0000FF)
cut = transition(left,right,at=8f,until=18f)
`);
const spatial=await movie("spatial");
assert.equal(spatial.frames,30);
assert.equal(audio(after.path),audio(spatial.path));
assert.equal(pts(after.path),pts(spatial.path));
assert(frames(spatial.path).every((v,i)=>v!==b[i]));
await playback(spatial.path);
console.log({times,rev,handLift:[initial.final,revised.final]});
