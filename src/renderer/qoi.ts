/** Standard lossless QOI, including alpha. Leave space for the job id so the
 * worker can hand the packet back without copying its variable length body. */
export function encodeQoi(rgba:Uint8Array,width:number,height:number,prefix=0){
  if(width*height*4!==rgba.byteLength)throw Error("Mismatched QOI extent");
  const pixels=new Uint32Array(rgba.buffer,rgba.byteOffset,width*height);
  const table=new Uint32Array(64);
  const bytes=new Uint8Array(prefix+14+5*pixels.length+8);
  const header=new DataView(bytes.buffer,prefix,14);
  header.setUint32(0,0x716f6966); // qoif
  header.setUint32(4,width);header.setUint32(8,height);
  header.setUint8(12,4);
  let at=prefix+14,run=0;
  // Compare complete pixels, but read channels in memory order. An initial
  // opaque black may be encoded literally and need not seed the index.
  let last=-1,red=0,green=0,blue=0,alpha=255;
  for(let i=0;i<pixels.length;i++){
    const pixel=pixels[i];
    if(pixel===last){
      if(++run===62){bytes[at++]=0xfd;run=0}
      continue;
    }
    if(run){bytes[at++]=0xbf+run;run=0}
    const j=i*4,r=rgba[j],g=rgba[j+1],b=rgba[j+2],a=rgba[j+3];
    const key=(3*r+5*g+7*b+11*a)&63;
    if(table[key]===pixel)bytes[at++]=key;
    else{
      table[key]=pixel;
      if(alpha!==a){
        bytes[at++]=0xff;bytes[at++]=r;bytes[at++]=g;bytes[at++]=b;bytes[at++]=a;
      }else{
        // DIFF stores three signed two-bit deltas. LUMA stores a six-bit
        // green delta and two four-bit residuals, all with unsigned biases.
        const dr=r-red+2,dg=g-green+2,db=b-blue+2;
        const rg=dr-dg+8,bg=db-dg+8;
        if(((dr|dg|db)>>>2)===0)bytes[at++]=0x40|(dr<<4)|(dg<<2)|db;
        else if(((dg+30)>>>6)===0&&((rg|bg)>>>4)===0){
          bytes[at++]=0x80|(dg+30);bytes[at++]=(rg<<4)|bg;
        }else{
          bytes[at++]=0xfe;bytes[at++]=r;bytes[at++]=g;bytes[at++]=b;
        }
      }
    }
    last=pixel;red=r;green=g;blue=b;alpha=a;
  }
  if(run)bytes[at++]=0xbf+run;
  bytes[at+7]=1;
  return bytes.subarray(0,at+8);
}
