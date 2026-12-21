import {it,expect} from "vitest";
import {inflateSync} from "node:zlib";
import {recover,stabilize} from "../src/media/trimap.js";
import {unpackMatte} from "../src/renderer/packet.js";
import {unpack,pack} from "../src/renderer/pack.js";

it("solves subpixel coverage and foreground colour against a known two-tone edge",()=>{
  const w=40,h=24,width=160,height=96;
  const rgb=Buffer.alloc(width*height*3);
  for(let i=0;i<width*height;i++)rgb.fill(i%width<80?20:i%width===80?180:245,i*3,i*3+3);
  const mask=Float32Array.from({length:w*h},(_,i)=>i%w<20?1:0);
  const packet=recover(rgb,width,height,{w,h,rgb:Buffer.alloc(w*h*3),mask});
  const plain=inflateSync(packet.data);
  const {data,width:stride,crop}=unpackMatte(plain.buffer.slice(plain.byteOffset,plain.byteOffset+plain.length) as ArrayBuffer);
  expect(stride).toBeLessThan(width);
  expect(crop).toEqual([0,0,stride/width,1]);
  const at=(48*stride+80)*4;
  expect(data[at+3]).toBeGreaterThan(0x3500);
  expect(data[at+3]).toBeLessThan(0x3900);
  expect(data[at]&32768).toBe(32768);
  expect(data[3]).toBe(15360);
  expect(data[stride*4-1]).toBe(0);
  expect(packet.unknown).toBeLessThan(width*height/4);
  expect(unpack(pack([packet.contact]))).toEqual([packet.contact]);
});

it("maps an off-centre island and its transparent apron back to native coordinates",()=>{
  const bytes=new Uint32Array([0x43554531,3840,2160,1,0,3840*1700+900,2]);
  const {data,width,height,crop}=unpackMatte(bytes.buffer);
  expect([width,height]).toEqual([4,3]);
  expect(crop).toEqual([899/3840,1699/2160,4/3840,3/2160]);
  expect([...data.filter((_,i)=>i%4===3)]).toEqual([0,0,0,0,0,15360,15360,0,0,0,0,0]);
  bytes[6]=3840;
  expect(()=>unpackMatte(bytes.buffer)).toThrow("invalid coverage run");
});

it("rejects stale guidance on a moving hand even when logits are close",()=>{
  const now={w:1,h:1,rgb:new Uint8Array([55,80,74]),mask:new Float32Array([.5])};
  const before={...now,mask:new Float32Array([.64])};
  expect(stabilize(now,before,1).mask[0]).toBeGreaterThan(.5);
  expect(stabilize(now,{...before,rgb:new Uint8Array([116,72,54])},1).mask[0]).toBe(.5);
});
