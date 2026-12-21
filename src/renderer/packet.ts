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
  // Include a transparent texel beyond the support so CLAMP_TO_EDGE
  // reproduces the full native texture even under fractional transforms.
  let left=width,top=height,right=0,bottom=0;
  function include(index:number,count:number){
    const x=index%width,y=Math.floor(index/width);
    if(!count||x+count>width||y>=height)throw Error("invalid coverage run");
    left=Math.min(left,x);right=Math.max(right,x+count);
    top=Math.min(top,y);bottom=Math.max(bottom,y+1);
  }
  for(let j=0;j<regions.length;j+=2)include(regions[j],regions[j+1]);
  for(let j=0;j<samples.length;j+=10)include(samples[j]+65536*samples[j+1],1);
  if(!n&&!m)left=top=0;
  left=Math.max(0,left-1);top=Math.max(0,top-1);
  const w=Math.min(width,right+1)-left,h=Math.min(height,bottom+1)-top;
  const data=new Uint16Array(w*h*4);
  const local=(i:number)=>(Math.floor(i/width)-top)*w+i%width-left;
  for(let j=0;j<regions.length;j+=2){
    const start=local(regions[j]),end=start+regions[j+1];
    for(let k=start;k<end;k++)data[k*4+3]=15360;
  }
  for(let j=0;j<samples.length;j+=10){
    const i=local(samples[j]+65536*samples[j+1])*4;
    data[i]=signed(samples[j+7]);data[i+1]=signed(samples[j+8]);data[i+2]=signed(samples[j+9]);
    data[i+3]=half[samples[j+2]];
  }
  return {data,width:w,height:h,crop:[left/width,top/height,w/width,h/height]};
}

async function inflate(url:string){
  const r=await fetch(url);
  if(!r.ok||!r.body)throw Error("relight packet unavailable");
  return unpackMatte(await new Response(r.body.pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
}

// Size the working set by cropped bytes. A fixed two-frame cache thrashes
// even on a single echo delayed three frames.
type Packet=Awaited<ReturnType<typeof inflate>>;
const packets=new Map<string,Packet>();
const pending=new Map<string,Promise<Packet>>();
let bytes=0;
export function loadMatte(url:string){
  const cached=packets.get(url);
  if(cached){
    packets.delete(url);packets.set(url,cached);
    return Promise.resolve(cached);
  }
  const active=pending.get(url);
  if(active)return active;
  const reading=inflate(url).then(packet=>{
    packets.set(url,packet);
    bytes+=packet.data.byteLength;
    for(const [key,item] of packets){
      if(bytes<=128*1024*1024)break;
      packets.delete(key);
      bytes-=item.data.byteLength;
    }
    return packet;
  }).finally(()=>pending.delete(url));
  pending.set(url,reading);
  return reading;
}
