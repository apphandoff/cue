import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {execute,type Request} from "../src/backend.js";
import {Compiler} from "../src/cue/compiler.js";
import {newProject} from "../src/project.js";
import {applyDirect} from "../src/direct.js";

async function project(){
  const dir=mkdtempSync(join(tmpdir(),"cue-"));
  let rev=0;
  const request=(r:Request)=>execute(dir,r);
  async function ok(r:Request){
    const reply=await request(r);
    assert(reply.ok,JSON.stringify(reply.diagnostics));
    rev=reply.rev!;
    return reply.result as Record<string,any>;
  }
  await ok({op:"create",format:{range:["0s","1s"],fps:[30,1],size:[320,240]}});
  return {dir,ok,request,apply:(source:string)=>ok({op:"apply",base:rev,source}),
    query:async(expression:string,at="0s")=>(await ok({op:"measure",expression,at})).value,
    inspect:(id:string)=>ok({op:"inspect",id})};
}

test("Cue couples named channels, resolves exact durations and keeps stable part and key addresses",async()=>{
  const {apply,query,inspect,ok}=await project();
  await apply(`
delay = (100ms + 3f) / 2
hit = event(delay,peak=6f,release=12f)
title = compose.text("AB CD",size=30px,pos=[50px*2,60px],at=hit.start,features={liga:false})
first = title.char[0]
couple(hit) {
  pop = drive(title.scale,[(0f,.5),(on_peak,1.25),(on_release,1)])
  halo = drive(title.blur,[(0f,4px),(on_peak,2px),(on_release+1f,0px)],offset=+1f)
}
change: first.fill = #123ABC
`);
  assert.equal(await query("title.scale","9f"),1.25);
  assert.equal(await query("title.blur","10f"),2);
  assert.deepEqual(await query("hit.start+1f"),[2,15]);
  assert.equal((await inspect("title.char[0]")).authored.fill,"#123ABC");
  await apply("change: hit.peak = 7f\nchange: pop.keys[1].value = 1.5\nchange: title.word[1].turn = -30deg");
  assert.equal((await inspect("pop")).node.keys[1].id,"k1");
  assert.equal(await query("title.scale","10f"),1.5);
  assert.equal(await query("title.blur","11f"),2);
  assert.equal((await inspect("title.word[1]")).authored.rotation,-30);
  await apply("change: halo = remove()");
  assert.equal((await ok({op:"inspect"})).nodes.halo,undefined);
});

test("preview measurements reuse the same generation and refresh after declarations and attachments",()=>{
  const p=newProject({size:[320,240]});
  const patch=new Compiler(".",p).compile(`
talk = footage("file")
tip = track_point(talk,seed=[.4,.5])
a = compose.shape("rect",size=[20px,10px])
original = box(a).center
again = box(a).center
attachment = follow(a,tip)
attached = box(a).center
b = compose.shape("rect",size=[box(a).width,box(a).height],pos=original)
shift = motion(b.pos.x,0s,[(0s,40px),(1s,80px)],ease="linear")
c = compose.shape("rect",size=[10px,10px],pos=box(b,500ms).center)
d = compose.shape("rect",size=[10px,10px],pos=attached)
e = compose.shape("rect",size=[10px,10px],pos=again)
`);
  assert.deepEqual(p.order,[]);
  const {project:{nodes}}=applyDirect(p,patch);
  assert.deepEqual(["b","c","d","e"].map(id=>(nodes[id] as any).position),[[160,120],[60,120],[0,0],[160,120]]);
});

test("Cue zips ordered each arguments by name, fans out text selectors and preserves local ownership",async()=>{
  const {apply,query,inspect}=await project();
  await apply(`
tags = compose.text(each({b:"BC",a:"AD"}),size=20px,fill=#FFFFFF,pos=each({a:[50px,60px],b:[90px,80px]}))
drop = motion(tags.pos.y,0s,[(0f,0px),(2f,20px)],stagger=2f)
title = compose.text("a b c",size=30px)
say = motion(title.words.opacity,0f,[(0f,0),(2f,1)],stagger=1f)
tail = motion(title.char[2:5].scale,0f,[(0f,1),(1f,2)],stagger=1f)
`);
  assert.deepEqual((await inspect("tags")).node.slots.map((x:any)=>x.key),["b","a"]);
  assert.deepEqual(await query('tags["b"].pos',"2f"),[90,20]);
  assert.equal(await query("tags.a.pos.y","2f"),0);
  assert.equal(await query("title.word[1].opacity","2f"),.5);
  assert.equal(await query("title.char[4].scale","1f"),1);
  await apply('change: tags["a"].fill = #112233\nchange: title.word[1:3].fill = #FF0000');
  assert.equal((await inspect("title.word[2]")).authored.fill,"#FF0000");
  await apply("change: tags.fill = #ABCDEF");
  assert.equal((await inspect("tags.a")).authored.fill,"#112233");
  await apply("change: tags.a.fill = inherit()");
  assert.equal((await inspect("tags.a")).authored.fill,"#ABCDEF");
});

test("pinned Cue tool args re-evaluate relationships and preserve generated overrides",async()=>{
  const {apply,query,ok,inspect}=await project();
  await apply(`
add_tool lift@1(labels:Collection,amount:Px) {
  influence = field(labels,i+1)
  liftY = property_relationship(labels.pos.y,-amount*influence,mode="add")
  dot = compose.shape("ellipse",size=[amount,amount],fill=#FFFFFF)
}
tags = compose.text(each({a:"1",b:"2"}),pos=[100px,90px])
wave = use(lift@1,labels=tags,amount=10px)
change: wave.dot.fill = #00FF00
`);
  await apply("change: wave.amount = 12px");
  assert.deepEqual((await inspect("wave.dot")).node.size,[12,12]);
  assert.equal((await inspect("wave.dot")).node.fill,"#00FF00");
  const trace=await ok({op:"explain",path:"tags.b.pos.y",at:"1f"});
  assert.equal(trace.base,90);
  assert.equal(trace.relationships[0].value,-24);
  assert.equal(trace.final,66);
  assert.equal(trace.transform.matrix[13],66);
  await apply("change: wave.dot.fill = inherit()");
  assert.equal((await inspect("wave.dot")).node.fill,"#FFFFFF");
  assert.equal(await query("tags.a.pos.y"),78);
});

test("Cue expression queries use authored and evaluated ink, arc length and optical Z",async()=>{
  const {apply,query}=await project();
  await apply(`
cam = camera(focal=100px)
mark = compose.shape("rect",size=[1u,1u],pos=[0u,0u,2u],camera=cam)
a = compose.shape("rect",size=[10px,20px],pos=[20px,30px])
b = compose.shape("rect",size=[10px,20px],pos=[25px,30px])
move = motion(a.pos.x,0s,[(0s,20px),(10f,60px)],ease="linear")
`);
  assert.deepEqual(await query("box(a).center","5f"),[20,30]);
  assert.deepEqual(await query("box(a,t).center","5f"),[40,30]);
  assert.equal(await query("overlap(a,b)"),100);
  assert.equal(await query("distance(a.pos,b.pos)"),5);
  assert.equal(await query('length(path("M0 0 L3 4"))'),5);
  assert.deepEqual(await query('point(path("M0 0 L3 4"),.5)'),[1.5,2]);
  assert.deepEqual(await query('tangent(path("M0 0 L3 4"),1)'),[.6,.8]);
  assert.deepEqual(await query("project(cam,[1u,2u,5u],t)"),[180,160]);
  const xyz=await query("unproject(cam,[180px,160px],5u,t)");
  assert(Math.hypot(xyz[0]-1,xyz[1]-2,xyz[2]-5)<1e-8);
  assert.equal(await query("box(mark,0s).width"),50);
});

test("coverage, editable named effects and outline reuse compile through the normal graph",async()=>{
  const {apply,inspect,query}=await project();
  await apply(`
label = compose.text("AB",size=20px)
dock = box(label.glyph[0])
stamp = compose.shape(label.glyph[1].outline,width=dock.width,pos=dock.center,fill=gradient(#112233,#445566))
shade = effects(stamp,"grade",contrast=1.2)
mask = effects(stamp,"mask",source=label.char[0].coverage)
`);
  await apply("change: shade.contrast = 1.4");
  assert.equal((await inspect("stamp")).node.grade.contrast,1.4);
  assert.match((await inspect("stamp")).node.geometry,/^label\.part\[p\d+\]\.outline$/);
  assert((await query("box(stamp).width"))>0);
  await apply("change: mask = remove()");
  assert.equal((await inspect("stamp")).node.mask,undefined);
});

test("Cue lowers the media, evidence, attachment and timing vocabulary without executing it",()=>{
  const p=newProject({fps:[30000,1001]});
  const patch=new Compiler(".",p).compile(`
take = footage("file",map={first:[(0f,0s),(30f,2s)]})
copy = compose.video(take,width=320px)
bed = sound("noise",gain=-6,duck=take,fade=[20ms,20ms])
subject = isolate_subject(take,ref=take.start)
tip = track_point(take,seed=[.4,.5])
eye = track_person(take,part="head",subject=subject)
wall = track_surface(take,corners=[[0,0],[1,0],[1,1],[0,1]])
scene = reconstruct(take,ref=take.start,subject=subject)
tag = compose.image("pic",width=20px)
stick = pin(tag,wall)
plate = compose.shape(path("M0 0 L40 0 L30 40 Z"),fill=picture(take))
hidden = behind(plate,subject)
attach = follow(plate,tip,offset=[0px,-10px])
lock = camera_lock(take,eye,anchor=[100px,100px],zoom=1.1)
mark = compose.text("A",size=.1u,pos=at_depth(eye,scene))
start = word("test",in=take,nth=2)
offset = event(start.end - 2f)
gap = event(pause(after=start,min=120ms).start)
beat = event(transient(in=bed,nth=2)+50ms)
`);
  const {project:{nodes,aliases}}=applyDirect(p,patch);
  assert.deepEqual((nodes.offset as any).at,{word:"test",clip:"take",nth:2,phase:"end",offset:[-1001,15000]});
  assert.deepEqual((nodes.gap as any).at.min,[3,25]);
  assert.deepEqual((nodes.beat as any).at,{transient:2,clip:"bed",offset:[1,20]});
  assert.deepEqual((nodes.mark as any).at_depth,{track:"eye",scene:"scene"});
  assert.equal(aliases?.lock,"take.lock");
});

test("speaker references share local evidence, keep explicit choices and compile to editable nodes",()=>{
  const p=newProject(),compiler=new Compiler(".",p);
  const patch=compiler.compile(`
talk = footage("portrait",src=[0s,2s])
person = isolate_subject(talk,seed=[.4,.45])
title = compose.text("HH",behind=talk.speaker)
cards = compose.image(each({a:"one",b:"two",c:"three"}),width=.1u)
ring = distribute_collection(cards,"orbit",center=talk.speaker,rx=.3u)
lamp = world_light(talk,direction="left",power=.35)
lens = depth_blur(talk,focus=talk.speaker,gain=32px,limit=18px)
pull = motion(lens.focus,keys=[(0s,talk.speaker),(2s,talk.background)])
`);
  const {project}=applyDirect(p,patch);
  const n=project.nodes as Record<string,any>;
  assert.deepEqual([...compiler.local],["person","talk_scene","talk_face"]);
  assert.equal(n.title.behind,"person");
  assert.equal(n.title.until,"talk.end");
  assert.deepEqual(n.talk_face.seed,[.4,.45]);
  assert.equal(n.ring.rx,.3);
  assert.equal(n.cards__a.parent,"ring_stage");
  assert.equal(n.ring_stage.depth_occlusion.subject,"person");
  assert.equal(n.lamp.scene,n.lens.scene);
  assert.equal(n.lens.gain,32);
  assert.equal(n.lens.limit,18);
  assert.deepEqual(n.pull.keys.map((k:any)=>k.value),[{track:"talk_face"},{background:"talk_scene"}]);
  const changed=new Compiler(".",project).compile('change: lamp.direction = "right"\nchange: pull.keys[0].value = 1.4u');
  assert.deepEqual(changed.set?.map(v=>v.value),[[1,-.4,-.8],1.4]);
  assert.throws(()=>new Compiler(".",project).compile('other = footage("other")\nchange: pull.keys[0].value = other.speaker'),{code:"basis_mismatch"});
});

test("invalid Cue aborts atomically and reports line and column for each diagnostic",async()=>{
  const {request,apply,query}=await project();
  await apply('a = compose.text("a",size=20px)');
  for(const [line,code] of [
    ["b = compose.text(missing)","unknown_name"],
    ['b = compose.text("B",unused=1)',"unknown_argument"],
    ["change: a.invalid = 1","unknown_field"],
    ["change: a.size = 3cm","invalid_unit"],
    ["change: a.size = 3deg","unit_mismatch"],
    ["b = event(a.start*a.end)","time_arithmetic"],
    ["b = event(1s + 1px)","unit_mismatch"],
    ['b = compose.text(each({x:"a"}),size=each({y:5px}))',"each_mismatch"],
    ["b = event(3f","cue_syntax"]
  ]){
    const r=await request({op:"apply",base:1,source:"change: a.opacity = .2\n  "+line});
    assert(!r.ok,line);
    assert.equal(r.rev,1);
    assert.equal(r.diagnostics[0].code,code,line);
    assert.equal(r.diagnostics[0].span?.line,2,line);
    assert(r.diagnostics[0].span!.column>=3);
  }
  assert.equal(await query("a.opacity"),1);
  assert.equal((await request({op:"apply",base:1,source:"change: a.opacity=0",remove:["a"]})).diagnostics[0].code,"mutation_conflict");
});

test("CLI accepts a .cue file with explicit base and JSON source via stdin",async()=>{
  const {dir,query}=await project();
  const file=join(dir,"input.cue");
  writeFileSync(file,'a = compose.text("A")');
  const run=(args:string[],input?:string)=>JSON.parse(execFileSync(process.execPath,
    ["--import","tsx","src/cli.ts","--project",dir,...args],{input,encoding:"utf8",windowsHide:true}));
  assert.equal(run(["--request",file,"--base","0"]).rev,1);
  assert.equal(run([],JSON.stringify({op:"apply",base:1,source:"change: a.opacity = .25"})).rev,2);
  assert.equal(await query("a.opacity"),.25);
});

test("linked durations follow endpoint edits, masked bases and selection copy stay editable",async()=>{
  const {apply,query,inspect}=await project();
  await apply(`
clip = compose.shape("rect",size=[10px,10px],at=2f,until=22f)
hit = event(clip.start,peak=2f,release=5f)
text = compose.text("one two",size=12px,at=hit.start+hit.peak)
move = motion(clip.scale,clip.start,[(0s,1),(clip.end-clip.start,3)],ease="linear")
`);
  assert.equal(await query("clip.scale","12f"),2);
  assert.deepEqual(await query("text.start"),[2,15]);
  const {masked}=await apply('change: clip.until = 12f\nchange: clip.scale = 4\nchange: text.word[1] = "new"');
  assert.deepEqual(masked,[{path:"clip.scale",driver:"move",edit:"move.keys"}]);
  assert.equal((await inspect("text")).node.text,"one new");
  assert.equal(await query("clip.scale","7f"),2);
  await apply("change: move = remove()");
  assert.equal(await query("clip.scale","7f"),4);
});

test("Cue preserves pinned parameter units and rejects a mismatched later edit",async()=>{
  const {apply,request,inspect}=await project();
  await apply(`
add_tool dot@1(d:Px) { mark = compose.shape("ellipse",size=[d,d]) }
m = use(dot@1,d=10px)
`);
  const r=await request({op:"apply",base:1,source:"change: m.d = 10deg"});
  assert.equal(r.diagnostics[0].code,"unit_mismatch");
  assert.deepEqual((await inspect("m.mark")).node.size,[10,10]);
});

test("source transient sync resolves before the occurrence clock, then maps to the exact project sample",async()=>{
  const dir=mkdtempSync(join(tmpdir(),"cue-sync-")),path=join(dir,"hit.wav");
  execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","aevalsrc=if(eq(n\\,12000)\\,0.5\\,0):s=48000:d=1",path],{windowsHide:true});
  const create=await execute(dir,{op:"create",format:{range:["0s","1s"]},assets:{hit:{path}}});
  assert(create.ok);
  const source='tap = sound("hit",at=500ms,sync=transient(in="hit",nth=1))';
  const apply=await execute(dir,{op:"apply",base:0,source});
  assert.equal(apply.state,"pending",JSON.stringify(apply.diagnostics));
  const prepared=await execute(dir,{op:"prepare",base:1,targets:["tap"],range:["0s","1s"]});
  assert.equal(prepared.state,"ready",JSON.stringify(prepared.diagnostics));
  const read=async(expression:string)=>(await execute(dir,{op:"measure",expression})).result?.value;
  assert.deepEqual(await read("tap.start"),[1,4]);
  assert.deepEqual(await read("transient(in=tap,nth=1)"),[1,2]);
});
