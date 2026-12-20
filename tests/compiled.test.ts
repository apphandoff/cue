import {expect,it} from "vitest";
import {pack,unpack} from "../src/renderer/pack.js";

it("round trips structural changes, nested uniforms, variable shutter samples and UTF-8",()=>{
  const frames=Array.from({length:64},(_,i)=>({
    plate:{ink:"fi — नमस्ते — ﻻ",clip:[0,0,1920,1080],stops:[1,0,.5],media:"source/"+i%7},
    passes:i===17?[]:[{active:i>16,uniforms:[{time:i/30,gain:1+Math.sin(i)}]}],
    taps:[0,...(i<3?[1]:[.5,1])],
  }));
  const bytes=pack(frames);
  expect(bytes.length).toBeLessThan(JSON.stringify(frames).length*.65);
  const copy=unpack<typeof frames[number]>(bytes);
  expect(copy).toEqual(frames);
  copy[2].plate.stops[0]=7;
  expect(copy[3].plate.stops[0]).toBe(1);
});
