import assert from "node:assert/strict";
import {test} from "node:test";
import {parse,expression} from "../src/language.js";
import {compile} from "../src/compile.js";
import {newProject,register,type Project} from "../src/project.js";
import {Session} from "../src/evaluation.js";
import {frame} from "../src/clock.js";
import {mapOccurrence,invert,sourceAt} from "../src/editorial.js";
import {type MediaAsset} from "../src/media/index.js";

const layouts=(p:Project)=>{const e=new Session("",p).base();return (id:string)=>e.layout(id)};
const edit=(p:Project,s:string)=>compile(p,s,layouts).project;
const run=(p:Project,f=0)=>new Session("",p).init().at(frame(f,p.format.fps));
test("parser respects byte spans, nested records, qualified calls and strict argument order",()=>{
  const rows=parse('a = "é"\r\nb = path("M0 0 L10 10")\nsize = box(b,\\n  5f).width'.replace("\\n","\n"));
  assert.equal(rows[1].span.start,10);
  assert.throws(()=>parse('bad = hack(a=2,3)'),{code:"syntax"});
  assert.throws(()=>expression("talk = 5"),{code:"syntax"});
  assert.throws(()=>parse('bad = 5qt'),{code:"unknown_unit"});
});
test("coupled channels stay linked through copy edits and event revisions",async()=>{
  const p=newProject({},"display");
  await register("",p,{display:{fontPackage:"@fontsource/anton"}},process.cwd());
  const q=edit(p,`beat = event(12f, peak=6f, release=15f)
head = compose.text("Timing works", width=650px)
couple(beat) {
  pop = drive(head.scale, [(0f,.8),(on_peak,1.2),(on_release,1)])
}`);
  assert.equal(run(q,18).number("head","scale"),1.2);
  const r=edit(q,'change: beat.peak = 8f\nchange: pop.keys[1].value = 1.15\nchange: head.word[1].fill = "#FF2288"');
  assert.equal(run(r,20).number("head","scale"),1.15);
  const b=edit(r,'change: head.text = "Great timing works"');
  assert.equal(run(b).expr(expression("head.word[2].fill")),"#FF2288");
  assert.equal(run(r).expr(expression("head.word[1].fill")),"#FF2288");
  assert.throws(()=>edit(r,'change: head.text = "No match"'),{code:"part_orphaned"});
  assert.throws(()=>run(edit(r,'change: beat.peak = 16f')).number("head","scale"),{code:"key_order"});
  assert.throws(()=>edit(r,'change: head.pos = [0px,0px]\nchange: head.pos.x = 1px'),{code:"write_conflict"});
});
test("a repeated source token keeps its segment when the earlier sentence is removed",()=>{
  const asset:MediaAsset={id:"source",digest:"x",path:"",kind:"audio",origin:[0,1]};
  const occ=mapOccurrence({id:"talk",asset,at:[1,1],audio:false,source:[[0,1],[10,1]],limit:[[0,1],[10,1]],
    segments:[{id:"first",knots:[{local:[0,1],source:[3,1]},{local:[2,1],source:[5,1]}]},
      {id:"again",knots:[{local:[2,1],source:[3,1]},{local:[6,1],source:[5,1]}]}]});
  const word={start:192000,end:200000};
  assert.throws(()=>invert(occ,word),{code:"anchor_ambiguous"});
  assert.throws(()=>invert(occ,word,"main"),{code:"anchor_ambiguous"});
  assert.throws(()=>invert(occ,word,"lost"),{code:"anchor_removed"});
  assert.deepEqual(invert(occ,word,"again").start,[5,1]);
  assert.deepEqual(sourceAt(occ,[3,1]),{source:[3,1],segment:"again"});
  assert.throws(()=>invert(occ,{start:230000,end:250000}),{code:"anchor_cut"});
});
test("named slots preserve targeted changes through reorder and tool migration",()=>{
  const p=edit(newProject(),`add_tool pins@1(r:Px, points:Map<Vec2Px,4>) {
  dots = compose.shape("ellipse", size=[r,r], pos=each(points))
}
wave = use(pins@1, r=30px, points={a:[0px,20px],b:[40px,20px]})`);
  const b=edit(p,'change: wave.dots.b.fill = "#DD2200"');
  const c=edit(b,`add_tool pins@2(r:Px, points:Map<Vec2Px,4>) {
  dots = compose.shape("rect", size=[r,r], pos=each(points))
}
change: wave.points = {b:[50px,40px],a:[0px,40px]}
change: wave.version = pins@2`);
  assert.equal(run(c).prop("wave/dots/b","fill"),"#DD2200");
  assert.equal(run(c).prop("wave/dots/b","geometry"),"rect");
  assert.deepEqual(c.nodes["wave/dots"].slots?.map(x=>x.key),["b","a"]);
  const d=edit(c,'change: wave.dots.b.fill = inherit()');
  assert.equal(run(d).prop("wave/dots/b","fill"),"#FFFFFF");
});
