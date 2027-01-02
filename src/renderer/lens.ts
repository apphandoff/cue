import type {Device,Target} from "./device.js";
import type {Pair} from "../media/index.js";
import type {Optics} from "./plan.js";
import {lighting,viewDepth} from "./lighting.js";
import {full,header} from "./shaders.js";

export function working([w,h]:Pair):Pair{
  const k=Math.min(1,480/Math.max(w,h));
  return [Math.max(1,Math.round(w*k)),Math.max(1,Math.round(h*k))];
}
const common=header+viewDepth+`
in vec2 uv;
out vec4 result;
uniform sampler2D rgb,depth,matte,light;
uniform bool masked,lit;
uniform vec3 lens;
uniform vec2 extent;
// Monocular depth ripples inside a focus plane should not flash in and
// out of focus as the subject moves through a few percent of relative Z.
float coc(float z){
  float delta=1.-lens.x/z;
  return clamp(lens.y*delta*smoothstep(.08,.25,abs(delta)),-lens.z,lens.z);
}
float alpha(vec2 p){return masked?texture(matte,p).r:1.;}
vec3 applyLight(vec3 c){
  vec3 albedo=clamp(c/max(.125,dot(c,vec3(.2126,.7152,.0722))),0.,2.);
  vec3 sum=c+albedo*texture(light,uv).rgb*.318309886;
  // Roll off the added light near white while keeping the base exposure.
  vec3 knee=max(c,vec3(.6)),excess=max(sum-knee,0.),room=max(1.-knee,0.);
  return min(sum,knee)+excess*room/max(room+excess,vec3(.00001));
}
`;

// Pack the shot and its signed disk radius. At mixed pixels prefer the
// surface measured inside the matte over a stray background reading.
const surfaces=common+`
void main(){
  vec3 c=texture(rgb,uv).rgb;
  float r=coc(opticalZ(depth,uv)),a=alpha(uv);
  if(masked&&a>.1&&a<.995){
    vec2 d=2./vec2(textureSize(depth,0));
    float sum=0.,weight=0.;
    for(int y=-1;y<=1;y++)for(int x=-1;x<=1;x++){
      vec2 p=uv+vec2(x,y)*d;
      float w=smoothstep(.92,1.,alpha(p));
      sum+=w*coc(texture(depth,p).r);weight+=w;
    }
    if(weight>0.)r=mix(r,sum/weight,smoothstep(.1,.55,a));
  }
  result=vec4(lit?applyLight(c):c,r);
}`;

const farBlur=common+`
uniform sampler2D surfaces;
vec4 at(vec2 p){
  ivec2 size=textureSize(surfaces,0);
  return texelFetch(surfaces,clamp(ivec2(p*vec2(size)),ivec2(0),size-1),0);
}
void main(){
  float r=at(uv).a,a=alpha(uv);
  vec4 sum=vec4(0.);
  if(r>0.)for(int i=0;i<32;i++){
    float angle=float(i)*2.39996323;
    vec2 p=uv+vec2(cos(angle),sin(angle))*sqrt((float(i)+.5)/32.)*r/extent;
    vec4 q=at(p);
    // Extend the far image only from its own surface. Leave a small
    // margin at the matte boundary for mixed hair and motion blur.
    vec2 margin=1./vec2(textureSize(matte,0));
    float diff=max(abs(a-alpha(p-margin)),abs(a-alpha(p+margin)));
    if(q.a>0.&&diff<.02)
      sum+=vec4(q.rgb,1.);
  }
  result=sum.a>0.?vec4(sum.rgb/sum.a,1.):vec4(0.);
}`;

const nearBlur=common+`
uniform sampler2D surfaces;
void main(){
  float pixel=max(1.,extent.y/float(textureSize(surfaces,0).y));
  float radius=0.;
  // A sharp receiver can still be covered by defocused foreground. Find
  // the largest nearby near disk that can reach this pixel.
  for(int y=-2;y<=2;y++)for(int x=-2;x<=2;x++){
    vec2 d=vec2(x,y)*((abs(x)+abs(y)<=1?.22:.47)*lens.z);
    float s=-texture(surfaces,uv+d/extent).a;
    if(s+pixel>length(d))radius=max(radius,s);
  }
  if(radius<=0.){result=vec4(0.);return;}
  vec4 foreground=vec4(0.),extension=vec4(0.);
  const int taps=48;
  for(int i=0;i<taps;i++){
    float angle=float(i)*2.39996323;
    float d=radius*sqrt((float(i)+.5)/float(taps));
    vec4 q=texture(surfaces,uv+vec2(cos(angle),sin(angle))*d/extent);
    float w=smoothstep(-pixel,0.,-q.a-d)*smoothstep(0.,pixel,-q.a);
    foreground+=vec4(q.rgb,1.)*w;
    extension+=vec4(q.rgb,1.)*(1.-w);
  }
  // Divide RGB and coverage by the whole aperture. Around an edge the
  // unoccluded rays extend the far image under the original foreground.
  // Prefer that extension when the center color is itself contaminated.
  foreground/=float(taps);
  result=foreground+extension/float(taps)*smoothstep(.04,.35,foreground.a);
}`;

const resolve=common+`
uniform sampler2D farImage,nearImage;
uniform bool defocus;
void main(){
  vec4 original=texture(rgb,uv);
  vec3 sharp=lit?applyLight(original.rgb):original.rgb;
  if(defocus){
    vec4 farLayer=texture(farImage,uv);
    float pixel=max(1.,extent.y/float(textureSize(farImage,0).y));
    float blur=smoothstep(0.,pixel,coc(opticalZ(depth,uv)));
    float pure=smoothstep(.6,.98,max(alpha(uv),1.-alpha(uv)));
    if(farLayer.a>0.)sharp=mix(sharp,farLayer.rgb/farLayer.a,blur*pure);
    vec4 front=texture(nearImage,uv);
    sharp=front.rgb+sharp*(1.-front.a);
  }
  result=vec4(sharp,original.a);
}`;

export function captured(d:Device,rgb:Target,z:Target,matte:Target|undefined,o:Optics){
  const {extent,rays}=o.capture!,g=d.gl,size=working(rgb.size),lens=o.lens;
  const E=o.lights.length?lighting(d,size,z,matte,rays,o.lights):undefined;
  function pass(out:Target,key:string,shader:string){
    d.begin(out);d.use(key,full,shader);
    d.bind("rgb",0,rgb.texture);d.bind("depth",1,z.texture);
    d.bind("matte",2,matte?.texture);d.bind("light",3,E?.texture);
    g.uniform1i(d.u("masked"),+!!matte);g.uniform1i(d.u("lit"),+!!E);
    g.uniform2fv(d.u("extent"),extent);
    if(lens)g.uniform3f(d.u("lens"),lens.focus,lens.gain,lens.limit);
  }
  let back:Target|undefined,front:Target|undefined;
  if(lens){
    const layers=d.target(size);
    pass(layers,"surfaces",surfaces);d.screen();
    back=d.target(size);front=d.target(size);
    pass(back,"farBlur",farBlur);d.bind("surfaces",4,layers.texture);d.screen();
    pass(front,"nearBlur",nearBlur);d.bind("surfaces",4,layers.texture);d.screen();
    d.release(layers);
  }
  const out=d.target(rgb.size);
  pass(out,"resolve",resolve);
  d.bind("farImage",4,back?.texture);d.bind("nearImage",5,front?.texture);
  g.uniform1i(d.u("defocus"),+!!lens);d.screen();
  if(back)d.release(back);
  if(front)d.release(front);
  if(E)d.release(E);
  return out;
}
