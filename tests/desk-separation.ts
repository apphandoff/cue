/** Reuse the provider's verified native cache, then ablate the foreground split on a real frame. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {inflateSync} from "node:zlib";
import {createHash} from "node:crypto";
import {client} from "./client.js";
import sharp from "sharp";

const desk=process.argv[2]??"desk",run=process.argv[3]??"separation-"+Date.now();
for(const name of [desk,run])assert.match(name,/^[\w-]+$/);
const {root,file,send,save}=client(run);
assert.ok(!fs.existsSync(path.join(root,"HEAD")),"Use a fresh project directory.");
const publicEdit=client(desk),at="42f";
const rev=JSON.parse(fs.readFileSync(publicEdit.file("pins.json"),"utf8")).original;
const {result:graph}=await publicEdit.send("separation-graph",{op:"inspect",rev});
const {result:subject}=await publicEdit.send("separation-sample",{op:"measure",rev,id:"speaker",what:"track",at});
const {result:camera}=await publicEdit.send("separation-camera",{op:"measure",rev,id:"talk",what:"source",at});
const {result:lanes}=await publicEdit.send("separation-band",{op:"measure",rev,id:"lanes",what:"box",at});
assert.deepEqual(subject.source,camera.sample);
const {lock,...talk}=graph.nodes.talk,speaker=graph.nodes.speaker;
const requests=publicEdit.file("requests");
const plan=fs.readdirSync(requests).filter(n=>n.endsWith(".json")&&!n.endsWith(".reply.json"))
  .map(n=>JSON.parse(fs.readFileSync(path.join(requests,n),"utf8")))
  .find(r=>r.op==="prepare"&&r.targets?.includes(speaker.id));
assert.ok(plan);
// Work on native pixel centers within the actual projected hair crossing.
const nativeY=(v:number)=>(v-camera.matrix[13])*1920/camera.matrix[5];
const start=Math.ceil(nativeY(lanes.box.top)),end=Math.floor(nativeY(lanes.box.bottom));
const gaps:number[][]=subject.separation.gaps;
const gap=gaps.filter(([x,y,w,h],i)=>w<=2&&h<=2&&x>10&&y>10&&x<1070&&y<1910&&
  gaps.every(([u,v,a,b],j)=>i===j||u>x+10||u+a<x-10||v>y+10||v+b<y-10))
  .sort((a,b)=>Math.abs(a[1]-start)-Math.abs(b[1]-start))[0];
assert.ok(gap,"Expected an isolated unsupported patch in the real desk matte");
const center=[gap[0]+gap[2]/2,gap[1]+gap[3]/2];
const c=await send("01-create",{op:"create",format:{size:[1080,1920],fps:[30,1],range:["0f","317f"]},
  assets:{desk:{path:graph.assets.desk.path}}});
const g=await send("02-take",{op:"apply",base:c.rev!,add:[talk,speaker,
  {id:"overlap",type:"shape",geometry:"rect",position:center,size:[10,10],behind:speaker.id,at,until:"43f"}
]});
assert.equal(g.state,"pending");
// Only copy the original provider cache, with digest and request validation on prepare.
const src=path.join("_test","runs",desk,"edit","vision");
for(const key of fs.readdirSync(src))if(/^[0-9a-f]{64}$/.test(key))
  fs.cpSync(path.join(src,key),path.join(root,"vision",key),{recursive:true});
const p=await send("03-split",{...plan,base:g.rev!});
assert.equal(p.state,"partial");
assert.equal(p.diagnostics[0].code,"background_unsupported");
assert.equal(p.result.tasks[0].state,"ready");
const unavailable=await send("03a-inspect",{op:"inspect",id:"overlap",at});
assert.equal(unavailable.state,"partial");
assert.equal(unavailable.diagnostics[0].code,"background_unsupported");
const rejected=await send("03b-render",{op:"render",rev:p.rev!,kind:"mp4",range:[at,"43f"],out:file("invalid.mp4")},3);
assert.equal(rejected.diagnostics[0].code,"background_unsupported");
assert.equal(fs.existsSync(file("invalid.mp4")),false);
const clean=await send("03c-remove",{op:"apply",base:p.rev!,remove:["overlap"]});
assert.equal(p.result.tasks[0].digest,subject.artifact);
const obs=await send("04-sample",{op:"measure",id:speaker.id,at});
const ref=await send("05-source",{op:"measure",id:"talk",at,what:"source"});
assert.deepEqual(obs.result.source,ref.result.sample);
assert.equal(obs.result.pts,129000);
assert.deepEqual(ref.result.matrix,[1080,0,0,0,0,1920,0,0,0,0,1,0,0,0,0,1]);
const png=async(label:string,rev:number)=>{
  const out=file(label+".png");
  await send(label,{op:"render",kind:"png",at,rev,out});
  return sharp(out).removeAlpha().raw().toBuffer();
};
const base=await png("06-base",clean.rev!);
const insert=await send("07-insert",{op:"apply",base:clean.rev!,add:[
  {id:"band",type:"shape",geometry:"rect",position:[540,(start+end)/2],size:[1080,end-start],fill:"#F24823",
    at,until:"43f",behind:speaker.id}
]});
const opaque=await png("08-opaque",insert.rev!);
const fade=await send("09-fade",{op:"apply",base:insert.rev!,set:[{path:"band.opacity",value:0.5}]});
const half=await png("10-half",fade.rev!);
const cut=await send("11-cut",{op:"apply",base:fade.rev!,remove:["band"],set:[{path:"talk.cutout",value:speaker.id}]});
const fg=await png("12-foreground",cut.rev!);

// Only the hole of the outline covers the observed gap.
assert.ok(obs.result.separation.gaps.some((g:number[])=>g.every((v,i)=>v===gap[i])));
const ring=await send("13-ring",{op:"apply",base:cut.rev!,set:[{path:"talk.cutout",value:null}],add:[
  {id:"ring",type:"shape",geometry:"M0 0 L14 0 L14 14 L0 14 Z M2 2 L2 12 L12 12 L12 2 Z",
   position:center,fill:"#FFFFFF",behind:speaker.id,at,until:"43f"}
]});
const filled=await send("14-filled",{op:"apply",base:ring.rev!,set:[{path:"ring.geometry",value:"M0 0 L14 0 L14 14 L0 14 Z"}]},3);
assert.equal(filled.diagnostics[0].code,"background_unsupported");
const blurred=await send("15-blurred",{op:"apply",base:ring.rev!,set:[{path:"ring.blur",value:2}]},3);
assert.equal(blurred.diagnostics[0].code,"background_unsupported");
assert.equal((await send("16-still",{op:"inspect",id:"ring"},0,true)).rev,ring.rev);

const plane=(name:string)=>{
  const d=obs.result.planes[name];
  const z=fs.readFileSync(path.join(root,"vision",d.path)),data=inflateSync(z);
  assert.ok([z,data].some(b=>createHash("sha256").update(b).digest("hex")===d.digest));
  return data;
};
const residual=plane("matte"),valid=plane("validity");
function f16(offset:number){
  const word=residual.readUInt16LE(offset*2),sign=word&32768?-1:1,exponent=word>>10&31,m=word&1023;
  return sign*(exponent?(1+m/1024)*2**(exponent-15):m*2**(-24));
}
const lin=Array.from({length:256},(_,i)=>i<=10?i/3294.6:((i/255+.055)/1.055)**2.4);
const color=[242,72,35].map(v=>lin[v]);
let hidden=0,wall=0,mixed=0,changed=0,untouched=0,total=0,naive=0,soft=0,foreground=0,worst=0;
for(let i=0;i<1080*1920;i++){
  const y=Math.floor(i/1080),a=f16(4*i+3);
  const eq=[0,1,2].every(c=>base[i*3+c]===opaque[i*3+c]);
  if(y<start||y>=end){if(!eq)untouched++;continue}
  assert.notEqual(valid[i],0);
  if(!eq)changed++;
  if(a===1){hidden++;assert.ok(eq);continue}
  if(a===0){wall++;continue}
  mixed++;
  for(let c=0;c<3;c++){
    const k=3*i+c,I=lin[base[k]],R=f16(4*i+c);
    const F=a*I+R,B=(1-a)*I-R,art=(1-a)*color[c];
    const error=Math.abs(lin[opaque[k]]-F-art);
    total+=error;worst=Math.max(worst,error);
    soft+=Math.abs(lin[half[k]]-F-.5*(B+art));
    naive+=Math.abs(lin[opaque[k]]-a*I-art);
    foreground+=Math.abs(lin[fg[k]]-F);
  }
}
const report={frame:42,pts:obs.result.pts,nativeRows:[start,end],hidden,wall,mixed,changed,changedOutsideBand:untouched,
  meanLinearError:{opaque:total/(3*mixed),half:soft/(3*mixed),alphaOnly:naive/(3*mixed),cutout:foreground/(3*mixed)},worst,
  testedUnsupported:gap,failed:[filled,blurred].map(r=>r.diagnostics[0].code)};
save("comparison.json",report);console.log(report);
assert.ok(mixed>500&&wall>10000&&hidden>5000&&changed>10000);
assert.equal(untouched,0);
assert.ok(total<naive/3&&total/(mixed*3)<.004&&soft/(mixed*3)<.004&&foreground/(mixed*3)<.004);
