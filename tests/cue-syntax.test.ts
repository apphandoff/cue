import assert from "node:assert/strict";
import {test} from "node:test";
import {CueError} from "../src/errors.js";
import {parse,parseValue} from "../src/cue/syntax.js";

function rejects(source:string,code="cue_syntax"){
  try{parse(source)}catch(err){
    assert.ok(err instanceof CueError);
    assert.equal(err.code,code);
    const {span}=err.diagnostic;
    assert.ok(span);
    return span;
  }
  assert.fail("Accepted "+source);
}

test("Cue preserves order, selectors, grouped arithmetic and quoted data",()=>{
  const [b,edit]=parse('title = compose.text("x\\n\\"y\\"",\r\n width=(2px + .5px) * -3, fill=#bA1234)\r\n'+
    'change: cards["left"].char[1:3].fill = gradient(#000000, #FFFFFF)');
  assert.ok(b.kind==="bind"&&b.value.kind==="call");
  assert.equal(b.value.name,"compose.text");
  const [text,width,fill]=b.value.args;
  assert.ok(text.value.kind==="literal"&&text.value.value==='x\n"y"');
  assert.equal(width.name,"width");
  assert.ok(width.value.kind==="binary"&&width.value.op==="*"&&width.value.right.kind==="unary");
  assert.ok(width.value.left.kind==="binary"&&width.value.left.op==="+");
  assert.ok(width.value.left.right.kind==="number");
  assert.equal(width.value.left.right.raw,".5");
  assert.equal(width.value.left.right.unit,"px");
  assert.ok(fill.value.kind==="literal"&&fill.value.value==="#bA1234");
  assert.ok(edit.kind==="change"&&edit.path.kind==="select"&&edit.path.base.kind==="select");
  assert.deepEqual(edit.path.base.key,[1,3]);
  assert.equal(edit.span.line,3);
  const call=parseValue("box(t.glyph[0]).center[1]");
  assert.ok(call.kind==="select"&&call.key===1&&call.base.kind==="select"&&call.base.key==="center");
  assert.throws(()=>parseValue("box(t)\ntrailing"),CueError);
});

test("Cue scopes tool locals and places coupled drives in the surrounding scope",()=>{
  const [tool,use,couple]=parse(
    'add_tool lift@2(a:Px, b:Track) {\n  y = field(a, b.xy)\n}\n'+
    'wave = use(lift@2, a=2px, b=hand)\ncouple(hit) {\n y = drive(x.pos, [(0f, [1,2]), (on_peak,[2,3])])\n}');
  assert.ok(tool.kind==="tool");
  assert.deepEqual(tool.params,{a:"Px",b:"Track"});
  assert.equal(tool.version,2);
  assert.ok(use.kind==="bind"&&use.value.kind==="call");
  const ref=use.value.args[0].value;
  assert.ok(ref.kind==="name"&&ref.name==="lift@2");
  assert.ok(couple.kind==="couple"&&couple.body[0].name==="y");
  rejects("x = 1\ncouple(hit) { x = drive(a, []) }","duplicate_id");
  rejects("add_tool x@1(a:Px) { a = 2 }","duplicate_id");
  rejects("x = f(a=1, a=2)","duplicate_argument");
  rejects("x = {a:1, a:2}","duplicate_argument");
  rejects("x = f(a=1, 2)");
  rejects("x = 1 y = 2");
  rejects("couple(hit) { y = f() }");
});

test("Cue reports original offsets for malformed tokens, newlines and bad selectors",()=>{
  const s="x = 1\r\ny = f(\r\n  width=20pt)";
  assert.deepEqual(rejects(s,"invalid_unit"),{start:s.indexOf("20"),end:s.length-1,line:3,column:9});
  for(const source of ['x = "bad\\e"','x = "unfinished','x = #xyz',"x = [1,2","add_tool x@0() {}",
    "change: x[i] = 1","change: x.char[-2] = 1","x = a()()","x = a; y = 1","x = 1 +\n2"])
    rejects(source);
});

test("Cue limits nesting, expression size and source length before expansion",()=>{
  rejects("x = "+"(".repeat(5000)+"1"+")".repeat(5000),"expression_limit");
  rejects("x = a"+".x".repeat(25),"expression_limit");
  rejects("x = ["+"1,".repeat(256)+"1]","expression_limit");
  rejects(" ".repeat(1048577),"cue_limit");
});
