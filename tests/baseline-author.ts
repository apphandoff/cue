import assert from "node:assert/strict";
import {mkdirSync,mkdtempSync,writeFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {join,resolve} from "node:path";
import {spawnSync} from "node:child_process";
import {execute,type Request} from "../src/backend.js";
import {Compiler} from "../src/cue/compiler.js";
import {readProject} from "../src/project.js";
import {applyDirect} from "../src/direct.js";

const source=`
talk = footage("portrait",src=[0s,10s])
person = isolate_subject(talk)
room = reconstruct(talk,subject=person)
eye = camera(focal=1080px)
stage = group("unbound",camera=eye)
bar = compose.shape("rect",pos=[0u,0u,2u],size=[1u,.1u],parent=stage)
lamp = world_light(room,target=talk,pos=[.1u,.2u,.4u],power=.1)
lens = depth_blur(talk,scene=room,focus=1u,gain=18px,limit=8px)
a = compose.shape("rect",size=[8px,8px])
b = compose.shape("ellipse",size=[8px,8px])
cut = transition(a,b,4s,5s)
add_tool lift@1(labels:Collection,amount:Px) {
  factor = field(labels,i+1)
  y = property_relationship(labels.pos.y,-amount*factor,mode="add")
}
tags = compose.text(each({a:"A",b:"B",c:"C"}),size=42px,pos=[300px,800px])
wave = use(lift@1,labels=tags,amount=12px)
`+Array.from({length:8},(_,i)=>`
beat${i} = event(word("Elon",in=talk)+${i}s,peak=8f,release=16f)
title${i} = compose.text("Beat ${i}",size=32px,pos=[540px,600px],at=beat${i}.start,until=beat${i}.start+24f)
couple(beat${i}) {
  pop${i} = drive(title${i}.scale,[(0f,.5),(on_peak,1.2),(on_release,1)])
  move${i} = drive(title${i}.pos.x,[(0f,box(title${i}).left),(on_peak,box(title${i}).right),(on_release,box(title${i}).center[0])])
}
`).join("");

export async function profileAuthor(){
  const root=resolve("scratch/baseline_audit");
  mkdirSync(root,{recursive:true});
  const work=mkdtempSync(join(root,"author-")),dir=join(work,"edit");
  const times:Record<string,number>={};
  async function ok(request:Request,label:string){
    const t=performance.now(),r=await execute(dir,request);
    times[label]=performance.now()-t;
    assert(r.ok,JSON.stringify(r.diagnostics));
    return r.result as Record<string,any>;
  }
  await ok({op:"create",format:{range:["0s","10s"],size:[1080,1920],fps:[30,1]},assets:{portrait:{path:"_test/sample video to edit (3).mp4"}}},"create");
  const p=readProject(dir);
  for(let i=0;i<6;i++){
    const t=performance.now(),m=new Compiler(dir,p).compile(source),u=performance.now(),result=applyDirect(p,m);
    assert.equal(result.project.order.length,50);
    times["compile"+i]=u-t;
    times["direct"+i]=performance.now()-u;
  }
  await ok({op:"apply",base:0,source},"apply");
  await ok({op:"apply",base:1,source:"change: wave.amount = 16px\nchange: beat2.peak = 7f\nchange: title3.char[0].fill = #FF0000"},"patch");
  assert.equal((await ok({op:"inspect",id:"beat2"},"inspect")).node.peak[0],7);
  assert.equal((await ok({op:"measure",expression:"tags.b.pos.y",at:"0f"},"measure")).value,768);
  assert.equal((await ok({op:"explain",path:"tags.b.pos.y",at:"0f"},"explain")).final,768);

  const invalid=[
    ["foo = event(1mm)","invalid_unit",15],
    ["foo = event(missing)","unknown_name",15],
    ['change: lamp.space = "world"',"pose_missing",11],
    ['scene = reconstruct(talk,motion="world")',"pose_missing",28],
    ['scene = reconstruct(talk,mode="metric")',"calibration_missing",28],
    ['change: room.motion = "world"',"pose_missing",11],
    ['change: lens.focus = 2m',"calibration_missing",24],
    ['change: lamp.pos=[.5m,.5m,.5m]',"calibration_missing",20],
  ] as const;
  for(const [bad,expected,column] of invalid){
    const r=await execute(dir,{op:"apply",base:2,source:"change: wave.amount = 12px\n  "+bad});
    assert(!r.ok,bad);
    const d=r.diagnostics[0];
    assert.equal(d.code,expected,bad);
    assert.equal(d.span?.line,2,bad);
    assert.equal(d.span?.column,column,bad);
    if(expected.endsWith("_missing"))assert(d.repair);
  }
  const raw=await execute(dir,{op:"apply",base:2,set:[{path:"room.motion",value:"world"}]});
  assert.equal(raw.diagnostics[0].code,"pose_missing");
  assert.equal(readProject(dir).rev,2);
  let cliChecks=0;
  function cli(args:string[],input=""){
    const r=spawnSync(process.execPath,["--import","tsx","src/cli.ts",...args],{input,encoding:"utf8",windowsHide:true});
    assert.equal(r.status,0,r.stdout+r.stderr);
    const reply=JSON.parse(r.stdout);
    assert(reply.ok);
    cliChecks++;
    return reply;
  }
  const file=join(work,"test.cue");
  writeFileSync(file,"change: wave.amount = 11px");
  assert.equal(cli(["--project",dir,"--request",file,"--base","2"]).rev,3);
  assert.equal(cli(["--project",dir,"--request","-"],'{"op":"inspect","id":"wave"}').result.node.args.amount,11);
  assert.equal(cli(["--project",dir,"--request","-","--base","3"],"change: wave.amount = 12px").rev,4);

  const project=join(work,"cli"),json=join(work,"inspect.json");
  assert.equal(cli(["create",project,"--asset","portrait=_test/sample video to edit (3).mp4","--range","0s,2s","--size","1080x1920","--fps","30"]).rev,0);
  writeFileSync(file,'talk = footage("portrait",src=[0s,2s])\nmark = compose.text("AB",size=36px,pos=[540px,960px])');
  assert.equal(cli(["apply",project,file,"--base","0"]).rev,1);
  assert.equal(cli(["prepare",project,"transient:talk","--range","0s,2s","--base","1"]).rev,2);
  writeFileSync(json,'{"op":"inspect","id":"mark"}');
  assert.equal(cli([project,json]).result.node.size,36);
  assert.equal(cli(["inspect",project,"mark"]).result.node.size,36);
  assert.equal(cli(["measure",project,"mark.pos.x","--at","1s"]).result.value,540);
  assert.equal(cli(["explain",project,"mark.pos.y","--at","1s"]).result.final,960);
  const still=cli(["render",project,join(work,"cli.png"),"--rev","2","--at","1s"]).result;
  assert.deepEqual(still.size,[1080,1920]);
  assert.equal(still.frame,30);
  assert.equal(still.samples.length,1);
  const warmMs=[1,2,3,4,5].map(i=>times["compile"+i]+times["direct"+i]).sort((a,b)=>a-b)[2];
  assert(warmMs<100,"Median compile + apply exceeded 100 ms: "+warmMs);
  return {nodes:50,coldMs:times.compile0+times.direct0,warmMs,applyMs:times.apply,patchMs:times.patch,
    inspectMs:times.inspect,measureMs:times.measure,explainMs:times.explain,diagnostics:invalid.length+1,cliChecks};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)console.log(await profileAuthor());
