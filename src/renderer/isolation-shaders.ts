import { HEAD } from "./shaders.js";

// Key in display RGB (author-facing threshold), then work in scene-linear
// premultiplied color. Store the raw coverage independently of layer opacity.
export const KEY=HEAD+`
uniform sampler2D u_mask,u_prev,u_next;
uniform int u_mode;
uniform vec4 u_keyColor;
uniform float u_threshold,u_softness,u_invert,u_smooth;
float keyer(vec4 s){
  vec3 c=lin2srgb(unpm(s));
  float x=luma(c);
  if(u_mode==2)x=min(min(c.r,c.g),c.b)-.45*(max(c.r,max(c.g,c.b))-min(c.r,min(c.g,c.b)));
  if(u_mode==3)x=max(max(c.r,c.g),c.b);
  if(u_mode==5){
    vec3 k=u_keyColor.rgb;
    x=length((c-luma(c))-(k-luma(k)));
  }
  float d=max(.0001,u_softness);
  float v=smoothstep(u_threshold-d,u_threshold+d,x);
  return u_mode==2?1.-v:v;
}
void main(){
  vec4 base=S(v_uv);
  float a;
  if(u_mode<2)a=lin2srgb(texture(u_mask,v_uv).rrr).r;
  else{
    a=keyer(base);
    if(u_smooth>0.){
      float left=keyer(texture(u_prev,v_uv)),right=keyer(texture(u_next,v_uv));
      float avg=(left+right)*.5;
      // Gate on both temporal neighbours to avoid trails on moving limbs.
      a=mix(a,avg,.65*u_smooth*(1.-smoothstep(.06,.55,max(abs(left-a),abs(right-a)))));
    }
  }
  a=mix(a,1.-a,u_invert);
  o=vec4(unpm(base),a*step(.0001,base.a));
}`;

// Morphological reconstruction from the outside. Alternate row and column
// scans so an occluded piece of the backdrop can escape around a chair leg.
// r = connected to the exterior, g = permeable, b = foreground support.
export const PATCH_HOLES=HEAD+`
uniform int u_axis;
void main(){
  if(u_axis==0){
    float a=S(v_uv).a;
    float nearby=a;
    for(int y=-2;y<=2;y++)for(int x=-2;x<=2;x++)nearby=max(nearby,S(v_uv+vec2(x,y)/u_res).a);
    float wall=step(.46,nearby);
    bool edge=any(lessThan(min(v_uv,1.-v_uv)*u_res,vec2(1.)));
    o=vec4(edge?1.-wall:0.,1.-wall,step(.45,a),1.);return;
  }
  vec3 v=S(v_uv).rgb;
  vec2 stepBy=(u_axis==1?vec2(1.,0.):vec2(0.,1.))/u_res;
  if(v.g>.5&&v.r<.5) {
    bool neg=true,pos=true;
    for(int i=1;i<=384;i++){
      vec2 d=stepBy*float(i);
      if(neg){
        vec2 s=S(v_uv-d).rg;
        neg=s.y>.5;
        v.r=max(v.r,s.x);
      }
      if(pos){
        vec2 s=S(v_uv+d).rg;
        pos=s.y>.5;
        v.r=max(v.r,s.x);
      }
      if(v.r>.5||(!neg&&!pos))break;
    }
  }
  o=vec4(step(.5,v),1.);
}`;

export const CLEAN=HEAD+`
uniform sampler2D u_main,u_holes;
uniform int u_mode;
uniform float u_invert;
uniform vec4 u_edge;
float alpha(vec2 p){return S(p).a;}
void main(){
  vec4 src=S(v_uv);
  vec2 px=1./u_res;
  float a=src.a,clean=u_edge.z,choke=u_edge.x;
  // Erosion cannot add coverage. Most of a portrait is empty space.
  if(a==0.&&choke>=0.&&(u_mode<2||u_mode>3||u_invert>.5)){o=vec4(0.);return;}
  vec2 grad=vec2(0.);
  float best=a;
  vec3 interior=src.rgb;
  bool solidCore=a==1.&&abs(choke)<=2.;
  if(solidCore){
    vec2 d=px*max(1.,abs(choke));
    solidCore=min(min(alpha(v_uv+d),alpha(v_uv-d)),min(alpha(v_uv+vec2(d.x,-d.y)),alpha(v_uv+vec2(-d.x,d.y))))==1.
      &&min(min(alpha(v_uv+vec2(d.x,0)),alpha(v_uv-vec2(d.x,0))),min(alpha(v_uv+vec2(0,d.y)),alpha(v_uv-vec2(0,d.y))))==1.;
    if(solidCore&&clean>0.){
      d=px*5.;
      solidCore=min(min(alpha(v_uv+d),alpha(v_uv-d)),min(alpha(v_uv+vec2(d.x,-d.y)),alpha(v_uv+vec2(-d.x,d.y))))==1.;
    }
  }
  if(!solidCore&&(abs(choke)>.01||clean>.0)){
    float radius=max(1.,abs(choke));
    for(int i=0;i<8;i++){
      float theta=PI*.25*float(i);
      vec2 d=vec2(cos(theta),sin(theta));
      vec4 v=S(v_uv+d*px*radius);
      grad+=d*v.a;
      if(clean>0.)grad+=d*alpha(v_uv+4.*d*px)+d*alpha(v_uv+12.*d*px)*.36;
      if(v.a>best){best=v.a;interior=v.rgb;}
      float c=mix(src.a,v.a,min(1.,abs(choke)));
      a=choke>0.?min(a,c):max(a,c);
    }
  }
  if(clean>0.&&a>.001&&(src.a<.999||length(grad)>.02)){
    // Follow the local normal to the nearest fully covered interior sample.
    vec2 n=grad/max(length(grad),.00001);
    float footprint=max(8.,min(u_res.x,u_res.y)*.03);
    vec4 outside=S(v_uv-footprint*px*n);
    vec4 deep=S(v_uv+footprint*px*n);
    if(u_mode<2&&deep.a>.94&&outside.a<.06&&length(grad)>.22){
      vec3 v=deep.rgb-outside.rgb;
      float contrast=dot(v,v);
      float coverage=clamp(dot(src.rgb-outside.rgb,v)/max(.0001,contrast),0.,1.);
      float fringe=(1.-smoothstep(.08,.42,coverage))*smoothstep(.03,.16,contrast);
      a*=1.-fringe*clean;
      src.rgb=mix(src.rgb,deep.rgb,clean*(1.-smoothstep(.16,.95,coverage))*smoothstep(.02,.15,contrast));
    }
    for(int i=1;i<=12;i++){
      vec4 v=S(v_uv+px*n*float(i));
      if(v.a>best||v.a>.993){best=v.a;interior=v.rgb;}
      if(best>.993&&i>=3)break;
    }
    src.rgb=mix(src.rgb,interior,clean*smoothstep(0.,.65,best)*(1.-smoothstep(.60,1.,src.a)));
  }
  if(a<1.&&(u_mode==2||u_mode==3)&&u_invert<.5){
    vec3 v=texture(u_holes,v_uv).rgb;
    vec2 delta=3.3/vec2(textureSize(u_holes,0));
    float beyond=max(max(texture(u_holes,v_uv+vec2(delta.x,0.)).r,texture(u_holes,v_uv-vec2(delta.x,0.)).r),
                     max(texture(u_holes,v_uv+vec2(0.,delta.y)).r,texture(u_holes,v_uv-vec2(0.,delta.y)).r));
    for(int i=0;i<8;i++){
      float theta=PI*.25*float(i);
      beyond=max(beyond,texture(u_holes,v_uv+delta*vec2(cos(theta),sin(theta))).r);
    }
    float infill=1.-smoothstep(.001,.05,max(v.r,beyond));
    a=max(a,infill);
    if(infill>.5)src.rgb=S(v_uv).rgb;
  }
  a*=texture(u_main,v_uv).a;
  o=vec4(src.rgb*a,a);
}`;

export const HINGE=HEAD+`
uniform mat3 u_inv,u_forward;
uniform vec2 u_size,u_pivot,u_open,u_ao,u_wave,u_gradient;
uniform int u_line,u_textureFill;
uniform vec4 u_seam,u_innerA,u_innerB;
uniform sampler2D u_inside;
float seam(vec2 p){
  vec2 v=p-u_size*u_seam.xy;
  float d=dot(v,vec2(-u_seam.w,u_seam.z));
  float x=dot(v,u_seam.zw)/u_size.x;
  if(u_line==2)d-=u_wave.x*u_size.y*(1.-4.*x*x);
  if(u_line==3)d-=u_wave.x*u_size.y*(abs(fract(x*u_wave.y)-.5)*4.-1.);
  return d;
}
void main(){
  vec3 pt=u_inv*vec3(v_uv*u_res,1.);
  vec2 p=pt.xy/pt.z;
  vec2 pivot=u_pivot*u_size;
  vec2 q=pivot+mat2(u_open.x,-u_open.y,u_open.y,u_open.x)*(p-pivot);
  vec3 sampleAt=u_forward*vec3(q,1.);
  vec2 uv=sampleAt.xy/sampleAt.z/u_res;
  float d=seam(p),e=seam(q);
  vec4 base=S(v_uv),lid=S(uv);
  if(any(lessThan(uv,vec2(0.)))||any(greaterThan(uv,vec2(1.))))lid=vec4(0.);
  float open=smoothstep(0.,.13,length(u_open-vec2(1.,0.)));
  // Show a shallow return on the stationary half. A copy of the
  // entire lifted silhouette makes the lid look painted on a wall.
  float depth=max(2.,min(u_size.x,u_size.y)*.041);
  float phase=dot(vec2(p.x/u_size.x-.5,clamp(d/depth+.5,-.5,.5)),u_gradient)+.5;
  vec4 color=mix(u_innerA,u_innerB,clamp(phase,0.,1.));
  vec4 inside=u_textureFill!=0?texture(u_inside,v_uv):vec4(srgb2lin(color.rgb)*color.a,color.a);
  float aa=max(.5,.65*fwidth(d));
  float cap=1.-smoothstep(-aa,aa,d);
  float back=smoothstep(-depth-aa,-depth+aa,d);
  float radius=max(.001,u_ao.x);
  float ao=u_ao.y*open;
  inside.rgb*=1.-ao*exp(-abs(d+depth)/radius);
  vec4 body=mix(base,inside*(base.a*back),cap);
  body.rgb*=1.-ao*exp(-abs(d)/radius)*(.52+.48*lid.a);
  lid*=1.-smoothstep(-aa,aa,e);
  lid.rgb*=1.-ao*.65*exp(-abs(e)/radius);
  o=mix(base,lid+body*(1.-lid.a),open);
}`;

export const MATERIAL=HEAD+`
uniform int u_style;
uniform vec4 u_fill,u_glow,u_halo,u_tint,u_shade,u_shadow;
uniform vec2 u_wrap,u_bloom,u_brush;
uniform sampler2D u_shadowMap,u_background,u_glowMap;
uniform float u_opacity;
vec4 paint(vec4 c,float a){return vec4(srgb2lin(c.rgb)*a*c.a,a*c.a);}
void main(){
  vec4 src=S(v_uv);
  vec3 c=unpm(src);
  float a=src.a;
  vec2 p=v_uv*u_res;
  float edge=0.,dilate=0.;
  if(u_style==3||(a>0.&&(u_style==4||u_wrap.y>0.))){
    float brush=u_style==3?u_brush.x*(1.+u_brush.y*(noise2(p*.14)-.5)*.9):0.;
    for(int i=0;i<12;i++){
      float theta=PI/6.*float(i);
      vec2 d=vec2(cos(theta),sin(theta))/u_res;
      float outer=S(v_uv+d*max(u_wrap.x,2.)).a;
      edge+=max(a-outer,0.)/6.;
      if(u_style==3)dilate=max(dilate,S(v_uv+d*brush).a);
    }
  }
  if(u_style==1){c=srgb2lin(u_fill.rgb);a*=u_fill.a;}
  if(u_style==2){
    float v=clamp((lin2srgb(c).r*.25+lin2srgb(c).g*.65+lin2srgb(c).b*.1-.46)*1.75+.5,0.,1.);
    c=srgb2lin(vec3(clamp(v+(hash12(p+floor(u_time*12.))-.5)*.115,0.,1.)));
  }
  if(u_style==4){
    float y=luma(c);
    c=mix(c,vec3(.72,.89,1.),clamp(edge*.9+.16,0.,1.));
    a*=clamp(.10+.7*sqrt(y)+edge*.86,0.,1.);
  }
  if(u_wrap.y>0.)c=mix(c,unpm(texture(u_background,v_uv)),clamp((edge+.35*(1.-a))*u_wrap.y,0.,1.));
  c=mix(c,srgb2lin(u_tint.rgb),u_tint.a);
  vec4 outp=vec4(c*a,a);
  if(u_style==3)outp+=paint(u_halo,dilate)*(1.-a);
  if(u_style==1){
    float glowAlpha=texture(u_glowMap,v_uv).a*u_bloom.y;
    outp+=paint(u_glow,min(1.,glowAlpha))*(1.-a);
    outp.rgb+=srgb2lin(u_glow.rgb)*glowAlpha*a*.25;
  }
  if(u_shade.w>0.){
    float shadow=texture(u_shadowMap,v_uv-u_shade.xy/u_res).a*u_shade.w;
    outp+=paint(u_shadow,shadow)*(1.-outp.a);
  }
  o=outp*u_opacity;
}`;
