/** Expand sparse native coverage and signed foreground residual into a
 * reusable RGBA16F upload. The original F and confidence stay in the packet
 * for relighting, without transporting a second RGB copy of the interior. */
const half=new Uint16Array(65536);
for(let i=1;i<65536;i++){
  const v=i/65535,e=Math.max(-14,Math.floor(Math.log2(v)));
  half[i]=(e+15)*1024+Math.round((v*2**(-e)-1)*1024);
}
function signed(v:number){
  const i=(v<<16)>>16;
  return (i<0?32768:0)|half[Math.min(65535,2*Math.abs(i))];
}

export function unpackMatte(bytes:ArrayBuffer){
  const [id,width,height,n,m]=new Uint32Array(bytes,0,5);
  if(id!==0x43554531||!width||!height||width*height>1e8||20+8*n+20*m!==bytes.byteLength)
    throw Error("invalid relight packet");
  const regions=new Uint32Array(bytes,20,n*2),samples=new Uint16Array(bytes,20+8*n,m*10);
  const data=new Uint16Array(width*height*4);
  for(let j=0;j<regions.length;j+=2){
    const end=regions[j]+regions[j+1];
    if(end>width*height)throw Error("invalid coverage run");
    for(let k=regions[j];k<end;k++)data[k*4+3]=15360;
  }
  for(let j=0;j<samples.length;j+=10){
    const i=(samples[j]+65536*samples[j+1])*4;
    data[i]=signed(samples[j+7]);data[i+1]=signed(samples[j+8]);data[i+2]=signed(samples[j+9]);
    data[i+3]=half[samples[j+2]];
  }
  return {data,width,height};
}

async function inflate(url:string){
  const r=await fetch(url);
  if(!r.ok||!r.body)throw Error("relight packet unavailable");
  return unpackMatte(await new Response(r.body.pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
}

// Freeze frames and echo taps can reference one packet hundreds of times.
// Keep a small working set, including pending requests, across tapes.
const packets=new Map<string,ReturnType<typeof inflate>>();
export function loadMatte(url:string){
  let reading=packets.get(url);
  packets.delete(url);
  if(!reading){
    reading=inflate(url);
    reading.catch(()=>{if(packets.get(url)===reading)packets.delete(url);});
  }
  packets.set(url,reading);
  if(packets.size>2)packets.delete(packets.keys().next().value!);
  return reading;
}
