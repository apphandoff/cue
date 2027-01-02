import type {Device,Target} from "./device.js";
import type {Pair} from "../media/index.js";
import type {Optics} from "./plan.js";
import {lighting,viewDepth} from "./lighting.js";
import {full,header} from "./shaders.js";

export function working([w,h]:Pair):Pair{
  const k=Math.min(1,480/Math.max(w,h));
  return [Math.max(1,Math.round(k*w)),Math.max(1,Math.round(k*h))];
}
const common=header+viewDepth+`
in vec2 uv;
out vec4 result;
uniform sampler2D rgb,depth,matte,light;
uniform bool masked,lit;
uniform vec3 lens;
float coc(float z){return clamp(lens.y*(1.-lens.x/z),-lens.z,lens.z);}
float alpha(vec2 p){return masked?texture(matte,p).r:1.;}
vec3 applyLight(vec3 c,vec4 E){
  return c+clamp(c/max(.08,E.a),0.,2.)*E.rgb*.318309886;
}
`;

// Encode the two observed surfaces separately by the sign of Z. Exclude
// mixed samples from the aperture support. Retain their original coverage
// at the final resolve instead of treating them as opaque background.
const surfaces=common+`
void main(){
  float a=alpha(uv),z=opticalZ(depth,uv);
  vec3 c=texture(rgb,uv).rgb;
  if(lit)c=applyLight(c,texture(light,uv));
  // A work texel must belong to one surface across its footprint. A
  // center-only test can admit hair or a chair edge through the aperture.
  vec2 d=masked?1./vec2(textureSize(matte,0)):vec2(0.);
  vec4 nearby=vec4(alpha(uv+d),alpha(uv-d),alpha(uv+vec2(d.x,-d.y)),alpha(uv+vec2(-d.x,d.y)));
  bool front=a>.98&&all(greaterThan(nearby,vec4(.98)));
  bool back=a<.02&&all(lessThan(nearby,vec4(.02)));
  result=vec4(c,front?z:back?-z:0.);
}`;

const integrate=common+`
uniform sampler2D surfaces;
uniform vec2 extent;
vec4 at(vec2 p){
  ivec2 size=textureSize(surfaces,0);
  return texelFetch(surfaces,clamp(ivec2(p*vec2(size)),ivec2(0),size-1),0);
}
bool connected(float a,float b){return abs(a-b)<.055*abs(a);}
void main(){
  vec4 center=at(uv);
  float z=center.a;
  if(z==0.){result=center;return;}
  float r=coc(abs(z));
  vec3 sum=vec3(0.);
  float weight=0.;
  // Invert the lens shift on each connected surface. A second evaluation
  // follows sloped geometry. Neither a depth jump nor a matte edge joins
  // samples, even when both ends of a ray land on the same wall.
  for(int i=0;i<24;i++){
    float angle=float(i)*2.39996323;
    vec2 v=vec2(cos(angle),sin(angle))*sqrt((float(i)+.5)/24.)/extent;
    vec2 q=uv-v*r;
    vec4 hit=at(q);
    if(!connected(z,hit.a))continue;
    q=uv-v*coc(abs(hit.a));
    hit=at(q);
    if(!connected(z,hit.a)||!connected(z,at(mix(uv,q,.5)).a))continue;
    sum+=hit.rgb;weight++;
  }
  result=vec4(weight>0.?sum/weight:center.rgb,z);
}`;

const resolve=common+`
uniform sampler2D disk;
uniform bool defocus;
uniform vec2 grid;
void main(){
  vec4 original=texture(rgb,uv);
  float a=alpha(uv);
  float z=opticalZ(depth,uv);
  // Below one working texel, retain the unresolved native frequencies.
  // Jumping to the low-resolution disk at one output pixel softens focus.
  float blur=defocus?smoothstep(0.,max(1.,float(textureSize(rgb,0).y)/grid.y),abs(coc(z))):0.;
  if(!lit&&blur==0.){result=original;return;}
  vec2 p=uv*grid-.5,f=fract(p);
  vec3 blurred=vec3(0.);
  vec4 E=vec4(0.);
  float weight=0.,support=0.;
  for(int j=0;j<4;j++){
    vec2 bit=vec2(j&1,j>>1);
    vec2 q=(floor(p)+bit+.5)/grid;
    vec2 b=mix(1.-f,f,bit);
    float delta=abs(opticalZ(depth,q)-z)/z;
    float w=b.x*b.y*(1.-smoothstep(.015,.055,delta))*
      (1.-smoothstep(.05,.45,abs(a-alpha(q))));
    if(lit)E+=texture(light,q)*w;
    weight+=w;
    if(defocus){
      vec4 d=texture(disk,q);
      if(d.a*(a-.5)>0.){blurred+=d.rgb*w;support+=w;}
    }
  }
  // Add only the illumination change at native resolution, preserving the
  // original residual. Do not resample sharp color through the work grid.
  vec3 sharp=original.rgb;
  if(lit&&weight>0.)sharp=applyLight(sharp,E/weight);
  float pure=smoothstep(.6,.98,max(a,1.-a));
  result=vec4(support>0.?mix(sharp,blurred/support,blur*pure*smoothstep(0.,.5,support)):sharp,original.a);
}`;

export function captured(d:Device,rgb:Target,z:Target,matte:Target|undefined,o:Optics){
  const {extent,rays}=o.capture!,g=d.gl,size=working(rgb.size),lens=o.lens;
  const E=o.lights.length?lighting(d,size,rgb,z,matte,rays,o.lights):undefined;
  function pass(out:Target,key:string,shader:string){
    d.begin(out);d.use(key,full,shader);
    d.bind("rgb",0,rgb.texture);d.bind("depth",1,z.texture);
    d.bind("matte",2,matte?.texture);d.bind("light",3,E?.texture);
    g.uniform1i(d.u("masked"),+!!matte);g.uniform1i(d.u("lit"),+!!E);
    if(lens)g.uniform3f(d.u("lens"),lens.focus,lens.gain,lens.limit);
  }
  let disk:Target|undefined;
  if(lens){
    const layers=d.target(size);
    pass(layers,"surfaces",surfaces);d.screen();
    disk=d.target(size);
    pass(disk,"aperture",integrate);d.bind("surfaces",4,layers.texture);
    g.uniform2fv(d.u("extent"),extent);d.screen();d.release(layers);
  }
  const out=d.target(rgb.size);
  pass(out,"resolve",resolve);d.bind("disk",4,disk?.texture);
  g.uniform2fv(d.u("grid"),size);g.uniform1i(d.u("defocus"),+!!disk);d.screen();
  if(disk)d.release(disk);
  if(E)d.release(E);
  return out;
}
