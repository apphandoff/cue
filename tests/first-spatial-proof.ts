import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import path from "node:path";
import sharp from "sharp";
import {client,inputs} from "./client.js";

// Pass the checkout with the original media when running from a worktree.
process.chdir(path.resolve(process.argv[2]??"."));
const {send,file,save}=client("first-spatial","edit-"+Date.now());
const w=270,h=480,frames=9;
await send("create",{op:"create",format:{size:[w,h],fps:[30,1],range:["0f",frames+"f"]},assets:{desk:inputs.desk}});
await send("place",{op:"apply",base:0,add:[
  {id:"talk",type:"video",asset:"desk",audio:false},
  {id:"eye",type:"camera",focal:270},
  {id:"rig",type:"group",mode:"unbound",camera:"eye",z:350},
  {id:"red",type:"shape",geometry:"rectangle",size:[250,100],parent:"rig",z:-80,yaw:30,fill:"#FF0000",opacity:.7},
  {id:"card",type:"group",mode:"plate",size:[250,100],camera:"eye",z:270,yaw:-30,opacity:.7},
  {id:"blue",type:"shape",geometry:"rectangle",size:[250,100],parent:"card",fill:"#0000FF"},
  {id:"turn",target:"red.yaw",keys:[{at:"0f",value:30},{at:"8f",value:-30}]},
  {id:"turnCard",target:"card.yaw",keys:[{at:"0f",value:-30},{at:"8f",value:30}]}
]});
const movie=file("crossing.mp4");
await send("movie",{op:"render",rev:1,kind:"mp4",out:movie,cache:"off"});
const rgb=execFileSync("ffmpeg",["-nostdin","-v","error","-i",movie,"-an","-vf","scale=in_color_matrix=bt709","-pix_fmt","rgb24","-f","rawvideo","-"],
  {maxBuffer:w*h*3*(frames+1),windowsHide:true});
assert.equal(rgb.length,w*h*3*frames);
function patch(frame:number,x:number) {
  const c=[0,0,0];
  for(let j=-5;j<5;j++)for(let i=-5;i<5;i++){
    const p=((frame*h+h/2+j)*w+x+i)*3;
    for(let k=0;k<3;k++)c[k]+=rgb[p+k];
  }
  return c.map(v=>Math.round(v/100));
}
const samples=Array.from({length:frames},(_,frame)=>({frame,left:patch(frame,85),right:patch(frame,185)}));
console.table(samples);save("pixels.json",samples);
for(const {frame,left,right} of samples){
  // Positive yaw brings the right side forward. A tie preserves author order.
  for(const [p,redFront] of [[left,frame>4],[right,frame<4]] as const) {
    const [r,,b]=p;
    assert.ok(Math.min(r,b)>95&&(redFront?r-b:b-r)>55,`frame ${frame} expected both layers with ${redFront?"red":"blue"} in front of ${p}`);
  }
}

// One more crossing on a second axis, with a filter, should show every
// permutation. Verify a downscaled still with the original plate and clip.
await send("third",{op:"apply",base:1,add:[{
  id:"green",type:"shape",geometry:"rectangle",size:[200,160],camera:"eye",z:270,tilt:30,
  fill:"#00ff00",opacity:.7,blur:1
}]});
const still=file("three.png");
await send("still",{op:"render",rev:2,kind:"png",at:"0f",size:[216,384],out:still});
const pixels=await sharp(still).removeAlpha().raw().toBuffer();
const orders=new Set<string>();
for(const x of [-28,-7,7,28])for(const y of [-18,0,18]){
  const idx=((192+y)*216+108+x)*3;
  const c=[...pixels.subarray(idx,idx+3)];
  const rank=(arr:number[])=>[0,1,2].sort((a,b)=>arr[a]-arr[b]).join();
  const expected=rank([x,-y,-x]);
  assert.equal(rank(c),expected,`pixel ${x},${y} with RGB ${c}`);
  assert.ok(Math.min(...c)>65,`occluded layer missing at ${x},${y}`);
  orders.add(expected);
}
assert.equal(orders.size,6);
console.log("Verified",orders.size,"distinct three-plane orders");
