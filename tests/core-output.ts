/** Public film and direct seek. Use a fresh suffix for every run. */
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import sharp from "sharp";
import {client,display} from "./client.js";

const suffix=process.argv[2]??Date.now().toString();
assert.match(suffix,/^[\w-]+$/);
const {file,send,save}=client("core-check-output-"+suffix);
const transparent=await send("transparent",{op:"create",format:{background:"#0000"}},2);
assert.equal(transparent.diagnostics[0].code,"background");
const w=96,h=64,sigma=2;
await send("create",{op:"create",format:{size:[w,h],range:["0f","26f"]},fonts:{display},font:"display"});
const focus=await send("focus",{op:"apply",base:0,add:[{id:"camera",type:"camera",focus:1}]},2);
assert.equal(focus.diagnostics[0].code,"unknown_field");
assert.deepEqual(focus.diagnostics[0].observed,["focus"]);

// The last two glyphs repeat the first two after the 24-frame batch retires.
const letters="ABCDEFGHIJKLMNOPQRSTUVWXAB";
const edit=await send("apply",{op:"apply",base:0,add:[
  ...[[.5,h/2,1,h],[w-.5,h/2,1,h],[w/2,.5,w,1],[w/2,h-.5,w,1]].map(([x,y,a,b],i)=>
    ({id:"line"+i,type:"shape",geometry:"rect",size:[a,b],position:[x,y],fill:"white",blur:sigma})),
  {id:"interior",type:"shape",geometry:"rect",size:[1,16],position:[16.5,32],fill:"white",blur:sigma},
  {id:"patch",type:"shape",geometry:"rect",size:[48,20],position:[w/2,h/2],fill:"white",opacity:.5},
  ...[...letters].map((text,i)=>({id:"g"+i,type:"text",text,size:12,position:[w/2,51],at:i+"f",until:(i+1)+"f"}))
]});
assert.equal(edit.rev,1);

const radius=Math.ceil(3*sigma);
const weights=Array.from({length:radius+1},(_,i)=>Math.exp(-i*i/(2*sigma*sigma)));
const norm=weights.reduce((sum,v)=>sum+2*v,-1);
async function check(transfer:"srgb"|"bt709"){
  const out=file(transfer+".png");
  await send(transfer,{op:"render",kind:"png",at:"0f",rev:1,out,transfer});
  const pixels=await sharp(out).raw().toBuffer();
  const get=(x:number,y:number)=>pixels[4*(w*y+x)];
  const encode=(x:number)=>255*(transfer==="srgb"
    ?x<=.0031308?12.92*x:1.055*x**(1/2.4)-.055
    :x<.018?4.5*x:1.099*x**.45-.099);
  const expected=weights.map(v=>encode(v/norm)).concat(0);
  const sides=[expected.map((_,i)=>get(i,32)),expected.map((_,i)=>get(w-1-i,32)),
    expected.map((_,i)=>get(16,i)),expected.map((_,i)=>get(16,h-1-i))];
  const errors=(side:number[])=>side.map((v,i)=>Math.abs(v-expected[i]));
  const edgeError=Math.max(...sides.flatMap(errors));
  const interiorError=Math.max(...[-1,1].flatMap(sign=>errors(expected.map((_,i)=>get(16+sign*i,32)))));
  // At a corner each perpendicular line loses support along its long axis.
  // Convolve separately, then composite the two translucent white layers.
  const support=weights.map((_,d)=>(norm+1+2*weights.slice(1,d+1).reduce((sum,v)=>sum+v,0))/(2*norm));
  let cornerError=0;
  for(const [x,u] of weights.entries())for(const [y,v] of weights.entries()){
    const corner=encode(1-(1-u*support[y]/norm)*(1-v*support[x]/norm));
    for(const i of [x,w-1-x])for(const j of [y,h-1-y])cornerError=Math.max(cornerError,Math.abs(corner-get(i,j)));
  }
  const patch:number[]=[];
  for(let y=22;y<42;y++)for(let x=24;x<72;x++)patch.push(get(x,y));
  const codes=[...new Set(patch)].sort((a,b)=>a-b),mean=patch.reduce((a,b)=>a+b)/patch.length;
  const alpha=pixels.every((v,i)=>i%4!==3||v===255);
  return {transfer,expected,sides,edgeError,interiorError,cornerError,codes,mean,target:encode(.5),alpha};
}

const stills=[await check("srgb"),await check("bt709")];
const out=file("letters.mp4");
const movie=await send("movie",{op:"render",kind:"mp4",rev:1,out,cache:"off"});
const gray=execFileSync("ffmpeg",["-v","error","-xerror","-i",out,"-map","0:v:0","-an","-f","rawvideo","-pix_fmt","gray","-"],
  {windowsHide:true});
assert.equal(gray.length,letters.length*w*h);
const hashes=[...letters].map((_,i)=>createHash("sha256").update(gray.subarray(i*w*h,(i+1)*w*h)).digest("hex"));
const decoded=stills[1].expected.map((_,i)=>gray[32*w+i]);
const filmError=Math.max(...decoded.map((v,i)=>Math.abs(v-stills[1].expected[i])));
save("measurement.json",{stills,device:movie.result.device,hashes,decoded,filmError});
assert.equal(movie.result.reused,0);
assert.equal(hashes.length,letters.length);
assert.equal(new Set(hashes).size,24);
assert.deepEqual(hashes.slice(24),hashes.slice(0,2));
assert.ok(filmError<=5,"decoded BT.709 blur error "+filmError);
for(const {transfer,edgeError,cornerError,interiorError,codes,mean,target,alpha} of stills){
  assert.ok(interiorError<=1.1,transfer+" interior blur error "+interiorError);
  assert.ok(edgeError<=1.1,transfer+" edge blur error "+edgeError);
  assert.ok(cornerError<=1.1,transfer+" corner blur error "+cornerError);
  assert.ok(alpha);
  assert.deepEqual(codes,[Math.floor(target),Math.ceil(target)]);
  // Allow one half-float ULP in linear light at 0.5 after dither and quantization.
  const y=mean/255,linear=transfer==="srgb"?((y+.055)/1.055)**2.4:((y+.099)/1.099)**(1/.45);
  assert.ok(Math.abs(linear-.5)<=2**-11);
}
