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
const normals=common+viewDepth+`
uniform sampler2D depth;
vec3 tangent(vec3 P,vec2 delta){
  float a=opticalZ(depth,uv-delta),b=opticalZ(depth,uv+delta);
  if(min(abs(a-P.z),abs(b-P.z))>.05*P.z)a=b=P.z;
  return abs(b-P.z)<=abs(a-P.z)?positionAt(uv+delta,b)-P:P-positionAt(uv-delta,a);
}
vec3 normalAt(vec3 P,vec2 delta){
  vec3 n=normalize(cross(tangent(P,vec2(delta.x,0.)),tangent(P,vec2(0.,delta.y))));
  return dot(n,P)>0.?-n:n;
}
void main(){
  vec3 P=positionAt(uv,opticalZ(depth,uv));
  vec2 stepUV=1./vec2(textureSize(depth,0));
  vec3 nearN=normalAt(P,stepUV),wideN=normalAt(P,stepUV*3.);
  result=vec4(normalize(nearN+wideN*smoothstep(.8,.96,dot(nearN,wideN))),P.z);
}`;

// Reduce conservatively. A mean depth mip would hide thin blockers.
const minimum=common+`
uniform sampler2D grid;
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy)*2,end=textureSize(grid,0)-1;
  vec2 a=vec2(texelFetch(grid,p,0).a,texelFetch(grid,min(end,p+ivec2(1,0)),0).a);
  vec2 b=vec2(texelFetch(grid,min(end,p+ivec2(0,1)),0).a,texelFetch(grid,min(end,p+1),0).a);
  result=vec4(min(min(a.x,a.y),min(b.x,b.y)));
}`;

const sources=[false,true].map(shadows=>common+irradiance+`
uniform sampler2D surface,coarse,fine;
uniform vec4 lamp;
uniform vec3 energy;
uniform float reach,softness;
uniform int samples,steps;
${shadows?`
vec2 projectPoint(vec3 p){return .5+p.xy/(p.z*rays);}
float observedZ(vec2 q){
  // Refine on connected samples only. Interpolating a large depth step
  // would invent geometry between a silhouette and the wall behind it.
  ivec2 extent=textureSize(surface,0);
  ivec2 a=clamp(ivec2(q*vec2(extent)-.5),ivec2(0),extent-1),b=min(a+1,extent-1);
  vec4 z=vec4(texelFetch(surface,a,0).a,texelFetch(surface,b,0).a,
              texelFetch(surface,ivec2(a.x,b.y),0).a,texelFetch(surface,ivec2(b.x,a.y),0).a);
  if(max(max(z.x,z.y),max(z.z,z.w))>1.06*min(min(z.x,z.y),min(z.z,z.w)))
    return texelFetch(surface,clamp(ivec2(q*vec2(extent)),ivec2(0),extent-1),0).a;
  return texture(surface,q).a;
}
float blocked(vec3 P,vec3 ray){
  vec2 grid=vec2(textureSize(surface,0));
  vec3 lo=P;
  for(int k=1;k<=steps;++k){
    float t=float(k)/float(steps);
    vec3 hi=P+ray*(t*t);
    if(hi.z<=0.)break;
    vec2 q=projectPoint(hi);
    if(any(lessThan(q,vec2(0.)))||any(greaterThanEqual(q,vec2(1.))))break;
    ivec2 pixel=ivec2(q*grid);
    if(hi.z>=texelFetch(coarse,pixel/4,0).a&&hi.z>=texelFetch(fine,pixel/2,0).a){
      float z=texture(surface,q).a;
      if(hi.z>=z){
        // A jump past an unobserved back face is not a measured intersection.
        for(int j=0;j<4;++j){
          vec3 m=(lo+hi)*.5;
          float d=texture(surface,projectPoint(m)).a;
          if(m.z>=d){hi=m;z=d;}else lo=m;
        }
        float nearZ=texture(surface,projectPoint(lo)).a;
        float ratio=(nearZ-lo.z)/max(.00001*nearZ,hi.z-z+nearZ-lo.z);
        vec3 point=mix(lo,hi,clamp(ratio,0.,1.));
        return abs(point.z-observedZ(projectPoint(point)))<=.005*point.z?1.:0.;
      }
    }
    lo=hi;
  }
  return 0.;
}
float visibility(vec3 P,vec3 N){
  vec3 origin=P+N*(.005*P.z);
  vec3 L=lamp.xyz-origin*lamp.w;
  if(dot(L,L)==0.)return 1.;
  vec3 D=normalize(L);
  vec3 ray=lamp.w==0.?D*(P.z*2.):L;
  if(samples==1)return 1.-blocked(origin,ray);
  vec3 U=normalize(cross(D,abs(D.z)<.9?vec3(0.,0.,1.):vec3(1.,0.,0.)));
  vec3 V=cross(D,U);
  float r=lamp.w==0.?length(ray)*tan(softness):softness;
  float sum=0.;
  for(int i=0;i<samples;++i){
    float a=2.39996323*float(i);
    vec3 shift=(cos(a)*U+sin(a)*V)*(r*sqrt((float(i)+.5)*.125));
    sum+=blocked(origin,ray+shift);
  }
  return 1.-sum*.125;
}`:""}
void main(){
  vec4 g=texture(surface,uv);
  vec3 P=positionAt(uv,g.a);
  vec3 E=irradianceAt(P,g.xyz,lamp,energy,reach,softness);
  float v=1.;
  ${shadows?"if(any(greaterThan(E,vec3(0.))))v=visibility(P,g.xyz);":""}
  result=vec4(E,v);
}`);

// Smooth irradiance and visibility only within the same normal and depth neighborhood.
// Only the first light writes the guide. Later draws add irradiance in linear RGB.
const filter=common+`
uniform sampler2D surface,light,rgb,matte;
uniform bool guided,masked,shadows;
uniform int radius;
uniform vec3 fill;
float contact(vec4 g,vec2 stepUV){
  vec3 P=positionAt(uv,g.a);
  float total=0.;
  for(int i=0;i<8;++i){
    float a=.78539816*float(i);
    vec2 d=vec2(cos(a),sin(a))*stepUV;
    float horizon=0.;
    for(int j=0;j<3;++j){
      vec2 q=uv+d;
      float z=texture(surface,q).a;
      vec3 v=positionAt(q,z)-P;
      float dist=length(v);
      float w=1.-smoothstep(.01,.08,dist/g.a);
      horizon=max(horizon,w*(dot(g.xyz,v)/max(dist,.00001*g.a)-.05));
      d*=3.;
    }
    total+=horizon;
  }
  return 1.-total*.125;
}
void main(){
  vec4 g=texture(surface,uv);
  vec2 stepUV=1./vec2(textureSize(surface,0));
  float alpha=masked?texture(matte,uv).r:0.;
  float sum=0.,lum=0.,visible=0.;
  vec3 direct=vec3(0.);
  for(int y=-radius;y<=radius;++y)for(int x=-radius;x<=radius;++x){
    vec2 p=uv+vec2(x,y)*stepUV;
    vec4 h=texture(surface,p);
    float w=exp2(-.4*float(x*x+y*y)-80.*abs(h.a/g.a-1.));
    w*=smoothstep(.7,1.,dot(g.xyz,h.xyz));
    if(masked)w*=1.-abs(alpha-texture(matte,p).r);
    sum+=w;
    vec4 incident=texture(light,p);
    direct+=w*incident.rgb;
    if(shadows)visible+=w*incident.a;
    if(guided)lum+=w*dot(texture(rgb,p).rgb,vec3(.2126,.7152,.0722));
  }
  float ao=shadows&&any(greaterThan(fill,vec3(0.)))?contact(g,stepUV):1.;
  vec3 E=sum>0.?direct/sum:texture(light,uv).rgb;
  result=vec4(E*(shadows?visible/sum:1.)+ao*fill,guided?lum/sum:0.);
}`;

export function lighting(d:Device,size:Pair,rgb:Target,z:Target,matte:Target|undefined,rays:Pair,lights:Light[]):Target{
  const gl=d.gl;
  const sum=d.target(size);
  if(!lights.length){d.begin(sum,[0,0,0,0]);return sum}
  const surface=d.target(size),raw=d.target(size);
  d.begin(surface);d.use("normals",full,normals);
  d.bind("depth",0,z.texture);gl.uniform2fv(d.u("rays"),rays);
  d.screen();
  function reduce(t:Target){
    const out=d.target([Math.ceil(t.size[0]/2),Math.ceil(t.size[1]/2)]);
    d.begin(out);d.use("minimumZ",full,minimum);
    d.bind("grid",0,t.texture);d.screen();
    return out;
  }
  const fine=lights.some(l=>l.shadows==="visible")?reduce(surface):undefined;
  const coarse=fine&&reduce(fine);
  for(const [i,l] of lights.entries()){
    const shadows=l.shadows==="visible",energy=l.color.slice(0,3).map(c=>c*l.power);
    d.begin(raw);d.use("irradiance/"+shadows,full,sources[+shadows]);
    d.bind("surface",0,surface.texture);d.bind("fine",1,fine?.texture);d.bind("coarse",2,coarse?.texture);
    gl.uniform2fv(d.u("rays"),rays);
    gl.uniform4fv(d.u("lamp"),[...(l.pos??l.direction!),l.pos?1:0]);
    gl.uniform3fv(d.u("energy"),energy);
    gl.uniform1f(d.u("reach"),l.reach);gl.uniform1f(d.u("softness"),l.softness);
    gl.uniform1i(d.u("steps"),24);
    gl.uniform1i(d.u("samples"),shadows?l.softness>0?8:1:0);
    d.screen();
    d.begin(sum,undefined,i?"sum":"off");d.use("visibility",full,filter);
    d.bind("surface",0,surface.texture);d.bind("light",1,raw.texture);
    d.bind("rgb",2,rgb.texture);d.bind("matte",3,matte?.texture);
    gl.uniform2fv(d.u("rays"),rays);
    gl.uniform3fv(d.u("fill"),energy.map(c=>c*(l.ambient??0)));
    gl.uniform1i(d.u("shadows"),+shadows);gl.uniform1i(d.u("guided"),i?0:1);
    gl.uniform1i(d.u("masked"),matte?1:0);gl.uniform1i(d.u("radius"),2);
    d.screen();
  }
  d.release(raw);d.release(surface);
  if(fine)d.release(fine);
  if(coarse)d.release(coarse);
  return sum;
}
