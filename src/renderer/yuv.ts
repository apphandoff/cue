import type {Device,Target} from "./device.js";
import {full,header} from "./shaders.js";

// Match the FFmpeg delivery path: full RGB8 -> limited BT.709, bicubic
// chroma (B=0, C=.6) sampled at 2x2 centers. Preserve the fixed-point
// rounding at RGB->14 bit, horizontal->15 bit, and vertical->8 bit.
const common=header+`
uniform sampler2D image;
out vec4 result;
ivec3 pixel(ivec2 p){
  return ivec3(texelFetch(image,p,0).rgb*255.+.5);
}
`;
const horizontal=common+`
const int weights[8]=int[](-230,-692,1972,7142,7142,1972,-692,-230);
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy),sum=ivec2(0);
  int right=textureSize(image,0).x-1;
  for(int i=0;i<8;i++){
    ivec3 c=pixel(ivec2(clamp(2*p.x+i-3,0,right),p.y));
    ivec2 uv=ivec2(-3298,14392)*c.r+ivec2(-11094,-13073)*c.g+ivec2(14392,-1320)*c.b;
    sum+=((uv+((128<<15)+256))>>9)*weights[i];
  }
  sum>>=13;
  result=vec4(sum&255,sum>>8)/255.;
}`;
const planar=common+`
uniform sampler2D chroma;
const int weights[8]=int[](-58,-172,492,1786,1786,492,-172,-58);
int sampleByte(int index,ivec2 size){
  int count=size.x*size.y;
  if(index<count){
    ivec3 c=pixel(ivec2(index%size.x,index/size.x));
    return 16+((5983*c.r+20127*c.g+2032*c.b+(1<<14)+256)>>15);
  }
  index-=count;
  int channel=index/(count/4);
  if(channel>1)return 0;
  int x=index%(size.x/2),y=(index%(count/4))/(size.x/2),sum=0;
  for(int i=0;i<8;i++){
    ivec2 p=ivec2(x,clamp(2*y+i-3,0,size.y-1));
    ivec4 c=ivec4(texelFetch(chroma,p,0)*255.+.5);
    sum+=(c[channel]+256*c[channel+2])*weights[i];
  }
  return (sum+(1<<18))>>19;
}
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy),size=textureSize(image,0);
  int base=4*(p.y*(size.x/2)+p.x);
  result=vec4(sampleByte(base,size),sampleByte(base+1,size),sampleByte(base+2,size),sampleByte(base+3,size))/255.;
}`;

/** Pack a continuous Y,U,V byte stream, four bytes per RGBA readback
 * texel. Only the last row can have padding, even for width = 2 mod 4. */
export function pack420(device:Device,input:Target){
  const [w,h]=input.size;
  const uv=device.target([w/2,h],"out");
  device.begin(uv);device.use("chroma",full,horizontal);
  device.bind("image",0,input.texture);device.screen();
  const out=device.target([w/2,Math.ceil(3*h/4)],"out");
  device.begin(out);device.use("planar",full,planar);
  device.bind("image",0,input.texture);device.bind("chroma",1,uv.texture);
  device.screen();device.release(uv);device.release(input);
  return out;
}
