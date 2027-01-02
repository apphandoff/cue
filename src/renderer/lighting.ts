import type {Pair} from "../media/index.js";
import type {Device,Target} from "./device.js";
import {full,header} from "./shaders.js";

export type Light={
  pos?:number[];direction?:number[];color:number[];power:number;reach:number;softness:number;
  shadows:"visible"|"none";ambient?:number
};

// lamp.w distinguishes a position from a direction towards a distant source.
// Clamp by a fraction of reach, so a change of scene units cancels exactly.
export const irradiance=`
vec3 irradianceAt(vec3 P,vec3 N,vec4 lamp,vec3 energy,float reach,float softness){
  vec3 L=lamp.xyz-P*lamp.w;
  float r2=dot(L,L);
  if(r2==0.)return vec3(0.);
  float s=max(reach*.001,softness);
  float attenuation=lamp.w==0.?1.:(reach*reach+s*s)/(r2+s*s);
  return energy*(max(0.,dot(N,L)*inversesqrt(r2))*attenuation);
}`;
const common=header+`
in vec2 uv;
out vec4 result;
uniform vec2 rays;
vec3 positionAt(vec2 pixel,float z){return vec3((pixel-.5)*rays,1.)*z;}
`;

// Geometry is independent of RGB. Sample at the measured grid spacing even
// when the irradiance buffer is larger, avoiding flat steps in upscaled Z.
// The optical plane is R32F with NEAREST sampling in WebGL2. Interpolate
// within the observed surface only, leaving silhouette jumps disconnected.
export const viewDepth=`
float opticalZ(sampler2D depth,vec2 p){
  vec2 grid=vec2(textureSize(depth,0)),q=p*grid-.5;
  vec2 f=fract(q);
  float center=texture(depth,p).r;
  vec2 lo=(floor(q)+.5)/grid,hi=lo+1./grid;
  vec4 samples=vec4(texture(depth,lo).r,texture(depth,vec2(hi.x,lo.y)).r,
                    texture(depth,vec2(lo.x,hi.y)).r,texture(depth,hi).r);
  vec4 b=vec4(1.-f.x,f.x,1.-f.x,f.x)*vec4(1.-f.y,1.-f.y,f.y,f.y);
  b*=1.-smoothstep(.015,.055,abs(samples/center-1.));
  return dot(b,samples)/dot(b,vec4(1.));
}
`;
// A monocular map describes the broad surface. Smooth it at the measured
// spacing, avoiding jumps to other objects, before estimating a single slope.
const smooth=common+`
uniform sampler2D grid,matte;
uniform bool masked;
uniform vec2 axis;
void main(){
  float z=texture(grid,uv).r,a=masked?texture(matte,uv).r:0.;
  float sum=z,weight=1.;
  for(int i=-6;i<=6;i++){
    if(i==0)continue;
    vec2 q=uv+float(i)*axis;
    float h=texture(grid,q).r;
    float w=exp2(-.075*float(i*i))*(1.-smoothstep(.12,.35,abs(h/z-1.)));
    if(masked)w*=1.-abs(texture(matte,q).r-a);
    sum+=w*h;
    weight+=w;
  }
  result=vec4(sum/weight,0.,0.,1.);
}`;

const sources=common+irradiance+`
uniform sampler2D surface;
uniform vec4 lamp;
uniform vec3 energy;
uniform float reach,softness,ambient;
uniform bool shadows;
float slope(float z,vec2 d){
  vec2 r=vec2(texture(surface,uv+d).r,texture(surface,uv-d).r)/z-1.;
  // Broad, central tangents. At a silhouette fade toward camera-facing
  // instead of taking the derivative between the speaker and the wall.
  r*=1.-smoothstep(.09,.28,abs(r));
  return (r.x-r.y)*.5/length(d*rays);
}
float visibility(vec3 P){
  // Only a distinctly closer observed surface can cast a shadow. A
  // centimeter-scale ripple in relative depth carries no such evidence.
  vec3 L=lamp.xyz-P*lamp.w;
  vec3 ray=lamp.w==0.?normalize(L)*P.z:L;
  float occ=0.;
  float penumbra=min(.18,lamp.w==0.?softness:softness/P.z);
  for(int i=1;i<=12;i++){
    vec3 h=P+ray*(float(i)/12.);
    if(h.z<=0.)break;
    vec2 q=.5+h.xy/(h.z*rays);
    if(any(lessThan(q,vec2(0.)))||any(greaterThan(q,vec2(1.))))break;
    float blocker=texture(surface,q).r;
    float separated=smoothstep(.10,.24,1.-blocker/P.z);
    occ=max(occ,separated*smoothstep(.02,.08+penumbra,(h.z-blocker)/P.z));
  }
  return 1.-occ;
}
void main(){
  float z=texture(surface,uv).r;
  vec2 d=12./vec2(textureSize(surface,0));
  vec3 P=positionAt(uv,z);
  vec3 N=normalize(vec3(slope(z,vec2(d.x,0.)),slope(z,vec2(0.,d.y)),-1.));
  vec3 E=irradianceAt(P,N,lamp,energy,reach,softness);
  if(shadows&&any(greaterThan(E,vec3(0.))))E*=visibility(P);
  result=vec4(E+ambient*energy,0.);
}`;

// Smooth the lighting field only. The shot's own texture stays full resolution.
const filter=common+`
uniform sampler2D light,surface;
void main(){
  float z=texture(surface,uv).r,weight=0.;
  vec3 sum=vec3(0.);
  for(int y=-2;y<=2;y++)for(int x=-2;x<=2;x++){
    vec2 p=uv+vec2(x,y)*2./vec2(textureSize(light,0));
    float w=exp2(-.28*float(x*x+y*y))*(1.-smoothstep(.08,.25,abs(texture(surface,p).r/z-1.)));
    sum+=w*texture(light,p).rgb;
    weight+=w;
  }
  result=vec4(sum/weight,1.);
}`;

export function lighting(d:Device,size:Pair,z:Target,matte:Target|undefined,rays:Pair,lights:Light[]):Target{
  const gl=d.gl;
  const sum=d.target(size),surface=d.target(size),tmp=d.target(size);
  for(const horizontal of [true,false]){
    d.begin(horizontal?tmp:surface);d.use("smoothZ",full,smooth);
    d.bind("grid",0,horizontal?z.texture:tmp.texture);
    d.bind("matte",1,matte?.texture);gl.uniform1i(d.u("masked"),+!!matte);
    gl.uniform2f(d.u("axis"),horizontal?2/size[0]:0,horizontal?0:2/size[1]);
    d.screen();
  }
  for(const [i,l] of lights.entries()){
    d.begin(sum,undefined,i?"sum":"off");d.use("irradiance",full,sources);
    d.bind("surface",0,surface.texture);
    gl.uniform2fv(d.u("rays"),rays);
    gl.uniform4fv(d.u("lamp"),[...(l.pos??l.direction!),l.pos?1:0]);
    gl.uniform3fv(d.u("energy"),l.color.slice(0,3).map(c=>c*l.power));
    gl.uniform1f(d.u("reach"),l.reach);gl.uniform1f(d.u("softness"),l.softness);
    gl.uniform1f(d.u("ambient"),l.ambient??0);gl.uniform1i(d.u("shadows"),+(l.shadows==="visible"));
    d.screen();
  }
  d.begin(tmp);d.use("light",full,filter);
  d.bind("light",0,sum.texture);d.bind("surface",1,surface.texture);d.screen();
  d.release(sum);d.release(surface);
  return tmp;
}
