import {readAt,type Packet} from "./iso.js";
import type {ColorTag} from "./integrity.js";

// H.265 7.3.2.2.1. Walk the SPS to vui_parameters() rather than accepting
// ffprobe's merged colour metadata (which may come entirely from nclx).
export function hevcColor(nal:Buffer):ColorTag{
  if((nal[0]>>1&63)!==33)throw Error("expected HEVC SPS");
  const bytes:number[]=[];
  for(let i=2;i<nal.length;i++){
    if(nal[i]===3&&nal[i-2]===0&&nal[i-1]===0)continue;
    bytes.push(nal[i]);
  }
  let pos=0;
  const bits=(n=1)=>{
    if(pos+n>bytes.length*8)throw Error("truncated HEVC SPS");
    let v=0;
    while(n--){v=v*2+(bytes[pos>>3]>>(7-(pos&7))&1);pos++;}
    return v;
  };
  const ue=()=>{
    let n=0;
    while(!bits())if(++n>31)throw Error("invalid HEVC Exp-Golomb code");
    return (2**n-1)+bits(n);
  };
  bits(4);
  const layers=bits(3);
  bits(1+96);
  const sub=Array.from({length:layers},()=>[bits(),bits()]);
  if(layers)bits(2*(8-layers));
  for(const [profile,level] of sub){if(profile)bits(88);if(level)bits(8);}
  ue();
  if(ue()===3)bits();
  ue();ue();
  if(bits()){ue();ue();ue();ue();}
  ue();ue();
  const poc=ue()+4;
  for(let i=bits()?0:layers;i<=layers;i++){ue();ue();ue();}
  for(let i=0;i<6;i++)ue();
  if(bits()&&bits()){
    for(let size=0;size<4;size++)for(let j=0;j<6;j+=size===3?3:1){
      if(!bits())ue();
      else{
        if(size>1)ue();
        for(let n=0;n<(size===0?16:64);n++)ue();
      }
    }
  }
  bits(2);
  if(bits()){bits(8);ue();ue();bits();}
  const sets=ue();
  if(sets>64)throw Error("invalid HEVC reference sets");
  let previous=0;
  for(let i=0;i<sets;i++){
    if(i&&bits()){
      bits();ue();
      let count=0;
      for(let j=0;j<=previous;j++)if(bits()||bits())count++;
      previous=count;
    }else{
      previous=ue()+ue();
      if(previous>64)throw Error("invalid HEVC short term refs");
      for(let j=0;j<previous;j++){ue();bits();}
    }
  }
  if(bits()){
    const n=ue();
    if(n>32||poc>32)throw Error("invalid HEVC long term refs");
    bits(n*(poc+1));
  }
  bits(2);
  if(!bits())throw Error("missing HEVC SPS VUI");
  if(bits()&&bits(8)===255)bits(32);
  if(bits())bits();
  if(!bits())throw Error("missing HEVC video signal type");
  bits(3);
  const full_range=!!bits();
  if(!bits())throw Error("missing HEVC colour description");
  return {primaries:bits(8),transfer:bits(8),matrix:bits(8),full_range};
}

export function hevcSets(fd:number,config:Buffer,packets:Packet[]){
  const tags:ColorTag[]=[],len=1+(config[21]&3);
  for(let i=0,k=23;i<config[22];i++){
    const kind=config[k++]&63,count=config.readUInt16BE(k);k+=2;
    for(let j=0;j<count;j++){
      const n=config.readUInt16BE(k);k+=2;
      if(k+n>config.length)throw Error("invalid HEVC configuration");
      if(kind===33)tags.push(hevcColor(config.subarray(k,k+n)));
      k+=n;
    }
  }
  if(!tags.length)throw Error("missing hvcC SPS");
  for(const packet of packets)if(packet.flags.includes("K")){
    const b=readAt(fd,Number(packet.pos),Number(packet.size));
    for(let k=0;k<b.length;){
      const n=b.readUIntBE(k,len);k+=len;
      if(n<2||k+n>b.length)throw Error("invalid HEVC sample");
      if((b[k]>>1&63)===33)tags.push(hevcColor(b.subarray(k,k+n)));
      k+=n;
    }
  }
  return tags;
}
