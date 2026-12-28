import assert from "node:assert/strict";
import test from "node:test";
import {literal,rat,decimal,tick,frame,sub,add,mul} from "../src/clock.js";
import {displayIndex} from "../src/media/index.js";
import {inv3} from "../src/renderer/mat.js";

test("decimals and rational project grids remain exact until sampling",()=>{
  assert.deepEqual(literal("60ms",[30,1]),[3,50]);
  assert.deepEqual(literal("-2f",[30000,1001]),[-1001,15000]);
  assert.deepEqual(add(decimal(".11"),decimal("0.89")),[1,1]);
  assert.deepEqual(sub(rat("9007199254740992"),rat(1)),[9007199254740991,1]);
  assert.equal(tick(frame(30000,[30000,1001])),48048000);
  assert.equal(tick(frame(-1,[30000,1001])),-1601);
  assert.deepEqual(mul([9,16],[8,27]),[1,6]);
  assert.throws(()=>rat(1,0),{code:"division_by_zero"});
  assert.throws(()=>inv3(new Array(9).fill(0)),/singular/);
});
test("discard references stay in decoding order but out of the presentation timeline",()=>{
  const index=displayIndex({index:0,codec:"h264",timeBase:[1,600],startPTS:0,endPTS:60},
    [-20,20,0,40].map((pts,i)=>({stream_index:0,dts:i*20-40,pts,flags:i?"___":"KD_",pos:"0",size:"4",duration:20})));
  assert.deepEqual(index.frames.map(f=>[f.pts,f.endPTS,f.keyPacket,f.packet]),[[0,20,0,2],[20,40,0,1],[40,60,0,3]]);
});
