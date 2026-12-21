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
  const {data}=unpackMatte(plain.buffer.slice(plain.byteOffset,plain.byteOffset+plain.length) as ArrayBuffer);
  const at=(48*width+80)*4;
  expect(data[at+3]).toBeGreaterThan(0x3500);
  expect(data[at+3]).toBeLessThan(0x3900);
  expect(data[at]&32768).toBe(32768);
  expect(data[3]).toBe(15360);
  expect(data[width*4-1]).toBe(0);
  expect(packet.unknown).toBeLessThan(width*height/4);
  expect(unpack(pack([packet.contact]))).toEqual([packet.contact]);
});

it("rejects stale guidance on a moving hand even when logits are close",()=>{
  const now={w:1,h:1,rgb:new Uint8Array([55,80,74]),mask:new Float32Array([.5])};
  const before={...now,mask:new Float32Array([.64])};
  expect(stabilize(now,before,1).mask[0]).toBeGreaterThan(.5);
  expect(stabilize(now,{...before,rgb:new Uint8Array([116,72,54])},1).mask[0]).toBe(.5);
});
