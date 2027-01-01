import assert from "node:assert/strict";
import test from "node:test";
import {applyDirect,type GraphMutation} from "../src/direct.js";
import {newProject} from "../src/project.js";
import {stable} from "../src/io.js";
import {inspect} from "../src/queries.js";
import {CueError} from "../src/errors.js";
import {Session} from "../src/evaluation.js";

const empty=newProject({range:["0s","1s"]});
const dot={id:"dots",type:"shape",geometry:"rect",size:[10,10],fill:"$color",rotation:{each:{z:30,a:40}}};
const dots={type:"add_tool",id:"dots",version:1,params:{color:"color",step:"number"},body:[
  dot,{id:"layout",type:"distribute_collection",items:"@dots",rule:"line",step:["$step",0]},
  {id:"weight",type:"field",items:"@dots",expression:"i + $step"},
  {id:"raise",type:"property_relationship",target:"@dots.position.y",expression:"-@weight",mode:"add"}
]};
const use={type:"use",id:"mark",tool:"dots@1",args:{color:"#ff0000",step:20}};
const apply=(m:GraphMutation)=>applyDirect(empty,m);
const at=(value:unknown)=>({path:"mark.color",value});

test("pinned tools round trip with ordered slots, linked expressions and inheritable local edits",()=>{
  const built=apply({add:[dots,use]}),p=JSON.parse(stable(built.project));
  assert.equal(stable(apply(JSON.parse(stable(built.patch))).project),stable(p));
  assert.deepEqual(p.nodes.mark__dots.slots.map((x:{key:string})=>x.key),["z","a"]);
  assert.equal(p.nodes.mark__raise.expression,"-mark__weight");
  assert.equal(p.nodes.mark__raise.target,"mark__dots.position.y");
  const info=inspect(new Session(".",p),{id:"mark__dots.a"}).result;
  assert("origin" in info);
  assert.deepEqual(info.origin,{author:"tool",instance:"mark",version:"dots@1",localID:"dots",slot:"a",
    digest:p.tools["dots@1"].digest});
  const edit=applyDirect(p,{set:[{path:"mark__dots.a.fill",value:"#ff0000"}]}).project;
  const active=applyDirect(edit,{set:[at("#0000ff"),{path:"mark.step",value:12}]}).project;
  assert.equal((active.nodes.mark__dots__a as any).fill,"#ff0000");
  assert.equal((active.nodes.mark__dots__z as any).fill,"#0000ff");
  assert.deepEqual((active.nodes.mark__layout as any).step,[12,0]);
  assert.equal((active.nodes.mark__weight as any).expression,"i + (12)");
  const reset=applyDirect(active,{unset:["mark__dots.a.fill"]}).project;
  assert.equal((reset.nodes.mark__dots__a as any).fill,"#0000ff");
  const v2={...dots,version:2,body:[{...dot,size:[20,20]}]};
  const next=applyDirect(reset,{add:[v2,{...use,id:"other",tool:"dots@2"}],set:[at("#00ff00")]}).project;
  assert.equal((next.nodes.mark__dots__a as any).fill,"#00ff00");
  assert.deepEqual((next.nodes.mark__dots__a as any).size,[10,10]);
  assert.deepEqual((next.nodes.other__dots__a as any).size,[20,20]);
  assert.throws(()=>applyDirect(next,{add:[dots]}),{code:"tool_pinned"});
});

test("ordinary overrides revert and removal names every remaining owner",()=>{
  const p=apply({add:[{...dot,fill:"#00ff00"},dots,use],set:[{path:"dots.a.fill",value:"#ffffff"}]}).project;
  const reset=applyDirect(p,{unset:["dots.a.fill"],remove:["mark"]}).project;
  assert.equal((reset.nodes.dots__a as any).fill,"#00ff00");
  assert.deepEqual(reset.order,["dots","dots__z","dots__a"]);
  assert.throws(()=>applyDirect(reset,{unset:["dots.a.fill"]}),{code:"no_inheritance"});
  const desc=apply({add:[{id:"g",type:"group"},...["a","b"].map(id=>({type:"shape",id,parent:"g",geometry:"rect",size:[2,2]}))]}).project;
  assert.throws(()=>applyDirect(desc,{remove:["g"]}),err=>{
    assert(err instanceof CueError&&err.code==="unknown_id");
    assert.deepEqual(err.diagnostic.observed,{owners:["a","b"],removed:["g"]});
    return true;
  });
});

test("bounded definitions reject recursion, unknown inputs, undeclared resources and unsafe substitutions",()=>{
  const invalid=(body:object[],code:string)=>assert.throws(()=>apply({add:[{...dots,body}]}),{code});
  invalid([use],"tool_cycle");
  invalid([{id:"bad",type:"field",items:"labels",expression:"Date.now()"}],"expression_invalid");
  invalid([{id:"hack",type:"eval",expression:"1"}],"tool_invalid");
  invalid([{id:"bad",type:"image",asset:"other"}],"tool_asset");
  invalid([{...dot,fill:"$missing"}],"tool_parameter");
  invalid([{...dot,rotation:{each:Object.fromEntries(Array.from({length:129},(_,i)=>["a"+i,i]))}}],"tool_limit");
  assert.throws(()=>apply({add:[dots,{...use,args:{color:35,step:"bad"}}]}),{code:"tool_argument"});
  const large={...dots,version:2,body:Array.from({length:17},(_,i)=>({...dot,id:"d"+i,
    rotation:{each:Object.fromEntries(Array.from({length:128},(_,j)=>["a"+j,j]))}}))};
  assert.throws(()=>apply({add:[large]}),{code:"tool_limit"});
  const defs:object[]=[dots];
  for(let i=2;i<=9;i++)defs.push({...dots,version:i,body:[{...use,tool:"dots@"+(i-1)}]});
  assert.throws(()=>apply({add:defs as GraphMutation["add"]}),{code:"tool_limit"});
});

test("nested instances keep child argument overrides and removed local channels stay removed",()=>{
  const tone={type:"add_tool",id:"tone",version:1,params:{ink:"color"},body:[
    {type:"shape",id:"block",geometry:"rect",size:[4,4],fill:"$ink"},
    {type:"motion",id:"fade",target:"@block.opacity",keys:[{at:"0f",value:0},{at:"6f",value:1}]}
  ]};
  const wrapper={type:"add_tool",id:"wrap",version:1,params:{color:"color"},body:[
    {type:"use",id:"inside",tool:"tone@1",args:{ink:"$color"}}
  ]};
  const p=apply({add:[tone,wrapper,{...use,tool:"wrap@1",args:{color:"#000000"}}]}).project;
  const child=applyDirect(p,{set:[{path:"mark__inside.ink",value:"#ffffff"}]}).project;
  const removed=applyDirect(child,{remove:["mark__inside__fade"]}).project;
  const next=applyDirect(removed,{set:[at("#ff0000")]}).project;
  assert(!next.nodes.mark__inside__fade);
  const block=next.nodes.mark__inside__block;
  assert(block.type==="shape"&&block.fill==="#ffffff");
  const reset=applyDirect(next,{unset:["mark__inside.ink"]}).project.nodes.mark__inside__block;
  assert(reset.type==="shape"&&reset.fill==="#ff0000");
});
