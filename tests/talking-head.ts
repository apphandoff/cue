// Four independent short Cue edits, one shared set of real local observations.
import assert from "node:assert/strict";
import {mkdirSync,mkdtempSync} from "node:fs";
import {join,resolve} from "node:path";
import {execute,type Request} from "../src/backend.js";
import {Gpu} from "../src/renderer/browser.js";

const range:[string,string]=["0s","2s"];
mkdirSync("scratch",{recursive:true});
const dir=mkdtempSync(resolve("scratch","talking-head-"));
const edits=[
  'title = compose.text("HH",size=690px,pos=[540px,600px],behind=talk.speaker)',
  `cards = compose.shape("rect",size=[.09u,.06u],fill=each({a:#FFFFFF,b:#00FF00,c:#FF0000}))
ring = distribute_collection(cards,"orbit",center=talk.speaker)
spin = motion(ring.phase,keys=[(0s,0deg),(2s,180deg)])`,
  'lamp = world_light(talk,direction="left",color=#FFB97C,power=.35)',
  `lens = depth_blur(talk,focus=talk.speaker)
pull = motion(lens.focus,keys=[(0s,talk.speaker),(2s,talk.background)])`
];
let rev=0;
async function call(r:Request){
  const result=await execute(dir,r);
  assert.equal(result.state,"ready",JSON.stringify(result.diagnostics));
  rev=result.rev!;
  return result.result as Record<string,any>;
}
await call({op:"create",format:{range},assets:{portrait:{path:"_test/sample video to edit (3).mp4"}}});
const apply=(source:string)=>call({op:"apply",source,base:rev});
const inspect=(id?:string)=>call({op:"inspect",id});
const measure=async(expression:string,at:string)=>(await call({op:"measure",expression,at})).value;
try{
  for(const [i,edit] of edits.entries()){
    const start=performance.now();
    assert(edit.split("\n").length<=3);
    const result=await apply((i?"":'talk = footage("portrait",src=[0s,2s])\n')+edit);
    const prepared=result.prepared?.filter((t:any)=>!t.cached).map((t:any)=>t.target)??[];
    assert.deepEqual(prepared,i===0?["talk_matte"]:i===1?["talk_scene","talk_face"]:[]);
    console.log(edit.split(" ")[0],Math.round(performance.now()-start),"ms",prepared);
    await call({op:"render",kind:"png",at:"1s",rev,out:join(dir+"-stills",i+".png")});
  }
  const {nodes,bindings}=await inspect();
  assert.deepEqual(Object.keys(bindings).sort(),["talk_face","talk_matte","talk_scene"]);
  assert.equal(nodes.title.behind,"talk_matte");
  assert.equal(nodes.ring_stage.at_depth.track,"talk_face");
  assert.equal(nodes.cards__a.parent,"ring_stage");
  assert.equal(nodes.lamp.scene,nodes.ring_stage.depth_occlusion.scene);
  assert(nodes.lamp.direction[0]<0);
  const near=await measure("lens.focus","0s"),far=await measure("lens.focus","2s");
  assert(far>near&&near>0);
  const trace=await call({op:"explain",path:"lens.focus",at:"1s"});
  assert.equal(trace.drivers[0].id,"pull");
  assert(Math.abs(trace.final-(near+far)/2)<1e-6);
  assert.deepEqual(Object.keys(trace.evidence).sort(),["talk_face","talk_matte","talk_scene"]);
  const change=await apply("change: ring_stage.depth_occlusion.band = .04u\nchange: cards.b.fill = #112233\nchange: pull.keys[1].value = 3u");
  assert.equal(change.prepared,undefined);
  assert.equal((await inspect("ring_stage")).authored.depth_occlusion.band,.04);
  assert.equal((await inspect("cards.b")).authored.fill,"#112233");
  assert.equal(await measure("lens.focus","2s"),3);
  await apply("change: pull.keys[1].value = talk.background");
  assert.equal(await measure("lens.focus","2s"),far);
  console.log({rev,near,far,dir});
}finally{await Gpu.shutdown()}
