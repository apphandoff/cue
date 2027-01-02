/** An independent caller using fractional frame boundaries, coverage and live effects. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import {client,display,inputs} from "./client.js";
import {playback} from "./playback.js";

const name=process.argv[2]??"roundtrip-"+Date.now();
assert.match(name,/^[\w-]+$/);
const {root,dir,send,save,file}=client(name);
console.log(dir);
const range:["2f","11.5f"]=["2f","11.5f"],at="7f";
const create=await send("create",{op:"create",format:{size:[540,960],fps:[30000,1001],range:["0f","13f"]},
  assets:{take:inputs.desk},fonts:{display},font:"display"});
const edit=await send("apply",{op:"apply",base:create.rev!,add:[
  {id:"talk",type:"video",asset:"take",src:["8.2s","8.7s"],gain:-3,grade:{exposure:-.06,contrast:1.05},grain:.0015},
  {id:"number",type:"text",text:"61",fill:"#14162A",width:143,position:[270,118],stroke:"#14162A",weight:1,
    shadow:{offset:[0,5],blur:5,color:"#2E1D1845"}},
  {id:"band",type:"shape",geometry:"rect",size:[200,110],position:[270,118],fill:"#F54A28",
    mask:{source:"number.glyph[0].coverage"},glow:{spread:2,strength:.08}},
  {id:"lift",target:"band.position",keys:[{at:"2f",value:[270,222]},{at:"7f",value:[270,118]},{at:"12f",value:[270,89]}]},
  {id:"soft",target:"number.glyph[1].blur",keys:[{at:"0f",value:2},{at:"7f",value:0}]}
]});
assert.equal(edit.state,"ready");
const rev=edit.rev!;
const movie=(out:string,cache?:"off"|"refresh")=>send(out,{op:"render",rev,range,kind:"mp4",lossless:true,verify:true,out:file(out+".mp4"),cache});
const wav=(out:string,cache?:"off"|"refresh")=>send(out,{op:"render",rev,range,kind:"wav",out:file(out+".wav"),cache});
const cold=await movie("without-cache","off");
const direct=await wav("direct","off");
assert.equal(cold.result.frames,10);
assert.equal(cold.result.reused,0);
assert.equal(cold.result.audit.audio.decoded,15215);
assert.equal(direct.result.verification.decoded,15215);
assert.equal(cold.result.audio.digest,direct.result.digest);
assert.equal(cold.result.audio.path,undefined);
for(const key of ["sound","picture"])assert.ok(!fs.existsSync(path.join(root,"cache",key)));
const fresh=await movie("fresh"),repeat=await movie("repeat");
assert.equal(fresh.result.reused,0);
assert.equal(repeat.result.reused,10);
for(const reply of [fresh,repeat]){
  assert.equal(reply.result.digest,cold.result.digest);
  assert.equal(reply.result.audio.digest,direct.result.digest);
  assert.equal(reply.result.audit.video.maxDriftTicks,0);
}
const png=async (rev:number,out:string)=>{
  await send(out,{op:"render",rev,at,kind:"png",out:file(out+".png")});
  return sharp(file(out+".png")).removeAlpha().raw().toBuffer();
};
const before=await png(rev,"before");
const change=await send("change",{op:"apply",base:rev,set:[{path:"band.mask.source",value:"number.glyph[1].coverage"}]},0,true);
const after=await png(change.rev!,"after");
const next=await send("after-film",{op:"render",kind:"mp4",lossless:true,verify:true,rev:change.rev!,range,out:file("shift.mp4")});
assert.notEqual(next.result.digest,fresh.result.digest);
assert.equal(next.result.audio.digest,fresh.result.audio.digest);
let left=0,right=0,other=0;
for(let k=0;k<before.length;k+=3){
  const x=k/3%540,y=Math.floor(k/(540*3));
  const delta=after[k]-before[k];
  if(!delta)continue;
  if(y>235||x<180||x>360)other++;
  else if(delta< -40)left++;
  else if(delta>40)right++;
}
assert.ok(left>1200&&right>1200&&other===0);
const pin=await send("pinned",{op:"render",rev,range,kind:"mp4",lossless:true,verify:true,out:file("reopen.mp4")},0,true);
assert.equal(pin.result.digest,cold.result.digest);
assert.equal(pin.result.reused,10);
const wrong=await send("unknown",{op:"apply",base:change.rev!,set:[{path:"number.depthBlur",value:10}]},2);
assert.equal(wrong.diagnostics[0].code,"unknown_field");
assert.equal((await send("head",{op:"inspect"})).rev,change.rev);
const summary={rev,revision:change.rev,lossOfRed:left,gainOfRed:right,other,audio:direct.result.verification,video:cold.result.audit.video};
save("measurement.json",summary);
console.log({left,right,other,uncached:cold.result.digest,warm:repeat.result.digest});
await playback(file("shift.mp4"));
