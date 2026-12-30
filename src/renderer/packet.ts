import {encodeQoi} from "./qoi.js";
import type {Pair} from "../media/index.js";

type Job={serial:number;size:Pair;pixels:Uint8Array};
self.onmessage=({data:{serial,size,pixels}}:MessageEvent<Job>)=>{
  const packet=encodeQoi(pixels,...size,4);
  new DataView(packet.buffer).setUint32(0,serial);
  self.postMessage(packet,{transfer:[packet.buffer]});
};
