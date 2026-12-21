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
  if(u_mode<2)a=texture(u_mask,v_uv).a;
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
  vec3 f=unpm(base);
  if(u_mode<2&&u_invert<.5)f=clamp(f+texture(u_mask,v_uv).rgb/max(.002,a),0.,1.);
  o=vec4(f,a*step(.0001,base.a));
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
uniform int u_mode,u_style;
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
  // Person and object packets already contain native foreground recovery.
  // Film keys use a local foreground / background colour model, never a
  // uniform desaturation or the RGB of a neighbouring opaque pixel.
  if(abs(choke)>.001||clean>0.){
    float radius=max(1.,abs(choke));
    float lo=src.a,hi=src.a;
    for(int i=0;i<8;i++){
      float theta=PI*.25*float(i);
      vec2 d=vec2(cos(theta),sin(theta));
      float v=alpha(v_uv+d*px*radius);
      float c=mix(src.a,v,min(1.,abs(choke)));
      lo=min(lo,c);hi=max(hi,c);grad+=d*v;
      if(u_mode>=2&&clean>0.)grad+=d*alpha(v_uv+4.*d*px);
    }
    a=choke>0.?lo:hi;
  }
  if(clean>0.&&u_mode>=2&&u_invert<.5&&length(grad)>.12&&a>.001){
    vec2 n=normalize(grad)*px;
    vec3 F=vec3(0.),B=vec3(0.);
    float wf=0.,wb=0.;
    for(int i=1;i<=8;i++){
      float r=float(i);
      vec4 fg=S(v_uv+n*r),bg=S(v_uv-n*r);
      float f=smoothstep(.93,.995,fg.a)/r,b=(1.-smoothstep(.01,.08,bg.a))/r;
      F+=f*fg.rgb;wf+=f;B+=b*bg.rgb;wb+=b;
    }
    if(wf>.02&&wb>.02){
      F/=wf;B/=wb;
      vec3 line=F-B;
      float l=dot(line,line);
      float t=clamp(dot(src.rgb-B,line)/max(.00001,l),0.,1.);
      vec3 residual=src.rgb-mix(B,F,t);
      float trust=clean*l/(l+.004)/(1.+dot(residual,residual)/(.015+.03*l));
      float coverage=mix(src.a,t,trust);
      a=clamp(a+coverage-src.a,0.,1.);
      float k=.016*(1.-coverage);
      vec3 fg=(coverage*(src.rgb-(1.-coverage)*B)+k*F)/(coverage*coverage+k);
      src.rgb=mix(src.rgb,clamp(fg,0.,1.),trust);
    }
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
  // Ink belongs to the uncut stock. The socket, lining and reflected
  // light have their own albedo and must never inherit this transfer.
  if(u_style==2){
    float y=dot(lin2srgb(src.rgb),vec3(.26,.63,.11));
    float print=.012+.968*mix(y,log(1.+4.*y)/log(5.),.32);
    src.rgb=srgb2lin(vec3(print));
  }
  a*=texture(u_main,v_uv).a;
  o=vec4(src.rgb*a,a);
}`;

export const HINGE=HEAD+`
uniform mat3 u_inv,u_forward;
uniform vec2 u_size,u_pivot,u_open,u_ao,u_wave,u_gradient,u_light;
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
// A cavity needs solid material on BOTH sides of the cut. A stray
// strand or the frame of a pair of glasses cannot extrude a full wall.
float stock(vec2 p,vec2 n){
  vec3 a=u_forward*vec3(p+n,1.),b=u_forward*vec3(p-n,1.);
  return smoothstep(.18,.88,min(S(a.xy/a.z/u_res).a,S(b.xy/b.z/u_res).a));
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
  // A projected elliptical socket on the actual cross-section. Its
  // width follows the silhouette (including an off-centre moving subject).
  float aa=max(.6,fwidth(d));
  float depth=max(.001,min(u_size.x,u_size.y)*.054*open);
  float rim=max(1.5,.105*depth);
  float radius=max(.001,u_ao.x);
  float ao=u_ao.y*open;
  vec4 body=base*smoothstep(-aa,aa,d);
  vec2 normal=vec2(-u_seam.w,u_seam.z);
  vec2 key=normalize(u_light+vec2(1.e-6));
  vec2 light=vec2(dot(key,u_seam.zw),dot(key,normal));
  if(abs(d)<depth+aa){
    vec2 axis=p-normal*d;
    vec3 m=u_forward*vec3(axis,1.);
    vec2 mid=m.xy/m.z/u_res;
    vec2 thick=normal*max(aa,rim*1.6);
    float coverage=S(mid).a*stock(axis,thick);
    if(coverage>.001){
      // Refine both contour crossings. A fixed stride alone makes the rim
      // walk sideways by a whole probe interval on each frame of a push.
      vec2 side=vec2(0.);
      float span=max(1.,min(u_size.x,u_size.y)*.009);
      for(int signIndex=0;signIndex<2;signIndex++){
        vec2 stepBy=u_seam.zw*(signIndex==0?-1.:1.);
        float reach=span;
        for(int i=1;i<64;i++){
          if(stock(axis+stepBy*reach,thick)<.43)break;
          reach+=span;
        }
        float lo=reach-span;
        for(int i=0;i<5;i++){
          float at=(lo+reach)*.5;
          if(stock(axis+stepBy*at,thick)<.43)reach=at;else lo=at;
        }
        side[signIndex]=reach;
      }
      float hw=max(1.,.5*(side.x+side.y));
      vec2 crossSection=vec2(.5*(side.x-side.y)/hw,d/depth);
      float rho=length(crossSection);
      float edgeAA=min(.35,aa/depth);
      float mask=coverage*(1.-smoothstep(1.-edgeAA,1.+edgeAA,rho));
      float inset=clamp(rim/depth,.055,.24);
      float lip=smoothstep(1.-inset-edgeAA,1.-inset+edgeAA,rho);
      // The lower ellipse is displaced behind the near lip. Its exposed
      // wall faces inward. Grazing light catches the bevel, not the well.
      vec2 floorP=crossSection-vec2(0.,.245);
      float wall=smoothstep(.68-edgeAA,.68+edgeAA,length(floorP));
      vec2 n=crossSection/max(.001,rho);
      float facing=dot(-n,light);
      float diffuse=.42+.46*facing;
      vec2 coord=.5+.5*crossSection;
      vec4 color=mix(u_innerA,u_innerB,clamp(dot(.5*crossSection,u_gradient)+.5,0.,1.));
      vec3 albedo=u_textureFill!=0?unpm(texture(u_inside,coord)):srgb2lin(color.rgb);
      float bevel=exp(-pow(abs(rho-1.+inset*.52)/max(.005,inset*.32),2.));
      float occlusion=exp(-abs(length(floorP)-.68)*depth/radius);
      float well=(.12+.24*max(0.,1.-length(floorP)))*(1.-ao*occlusion);
      float sideLight=(.22+.86*diffuse)*(1.-.74*ao*occlusion);
      vec3 interior=albedo*mix(well,sideLight,wall);
      vec3 rimColor=mix(unpm(S(mid)),albedo,.38)*(.72+.4*diffuse)+(.06+.45*max(facing,0.))*bevel;
      body=mix(body,vec4(mix(interior,rimColor,lip),1.),mask);
    }
  }
  body.rgb*=1.-ao*exp(-abs(d)/radius)*(.32+.48*lid.a);
  lid*=1.-smoothstep(-aa,aa,e);
  lid.rgb*=1.-ao*.65*exp(-abs(e)/radius);
  // Give the moving half a real cut edge in its own rotating coordinates.
  float thickness=rim*1.5*open;
  if(e> -aa&&e<thickness+aa){
    vec3 under=u_forward*vec3(q-normal*(e+aa),1.);
    float coverage=stock(q-normal*e,normal*max(aa,rim*1.6))*S(under.xy/under.z/u_res).a*(1.-smoothstep(thickness-aa,thickness+aa,e));
    float illumination=.24+.48*max(0.,dot(light,u_open))+.14*e/max(.01,thickness);
    vec3 lining=u_textureFill!=0?unpm(texture(u_inside,vec2(.5,.05))):srgb2lin(u_innerA.rgb);
    lid+=vec4(lining*illumination,1.)*(1.-lid.a)*coverage;
  }
  o=mix(base,lid+body*(1.-lid.a),open);
}`;

export const MATERIAL=HEAD+`
uniform int u_style,u_mode;
uniform vec4 u_fill,u_glow,u_halo,u_tint,u_shade,u_shadow;
uniform vec2 u_wrap,u_bloom,u_brush,u_light,u_contact,u_extent;
uniform sampler2D u_shadowMap,u_background,u_glowMap,u_main;
uniform float u_opacity;
vec4 paint(vec4 c,float a){return vec4(srgb2lin(c.rgb)*a*c.a,a*c.a);}
void main(){
  vec4 src=S(v_uv);
  vec3 c=unpm(src);
  float a=src.a;
  vec2 p=v_uv*u_res;
  float edge=0.,dilate=0.,energy=0.;
  vec2 outward=vec2(0.);
  vec3 bounce=vec3(0.);
  vec2 key=normalize(u_light+vec2(1.e-6));
  if(u_style==3||(a>0.&&(u_style==4||u_wrap.y>0.))){
    float brush=u_style==3?u_brush.x*(1.+u_brush.y*(noise2(p*.14)-.5)*.9):0.;
    for(int i=0;i<12;i++){
      float theta=PI/6.*float(i);
      vec2 d=vec2(cos(theta),sin(theta))/u_res;
      float outer=S(v_uv+d*max(u_wrap.x,2.)).a;
      float exposure=max(a-outer,0.);
      edge+=exposure/6.;
      outward+=d*u_res*exposure;
      if(exposure>0.&&u_wrap.y>0.){
        float w=exposure*(.35+.65*max(0.,dot(d*u_res,key)));
        vec4 bg=texture(u_background,v_uv+d*max(u_wrap.x,2.));
        bounce+=bg.rgb*w;energy+=w*bg.a;
      }
      if(u_style==3)dilate=max(dilate,S(v_uv+d*brush).a);
    }
  }
  if(u_style==1){c=srgb2lin(u_fill.rgb);a*=u_fill.a;}
  if(u_style==4){
    // Thin curved interface, displace the receiving plane in the local
    // silhouette normal. Thickness tapers towards the contact line.
    vec2 normal=outward/max(1.,length(outward));
    vec2 slope=vec2(dFdx(luma(c)),dFdy(luma(c)));
    float thickness=(1.-min(edge,.96))*(.65+.35*luma(c));
    vec2 offset=(normal*19.+slope*24.)*thickness/u_res;
    vec4 refracted=texture(u_background,clamp(v_uv-offset,vec2(0.),vec2(1.)));
    float fresnel=.035+.64*pow(clamp(edge,0.,1.),2.);
    c=mix(mix(unpm(refracted)*vec3(.89,.96,.99),c,.24),vec3(.82,.94,1.),fresnel);
    a*=mix(.88,1.,fresnel);
  }
  if(energy>.001){
    vec3 incident=bounce/energy;
    float power=clamp(energy/5.*u_wrap.y,0.,.8);
    vec3 adapted=c*clamp((incident+.04)/(luma(incident)+.04),.55,1.5);
    // A dark edge receives diffuse spill, not a bright strip of backdrop.
    float response=.09+.32*sqrt(clamp(luma(c),0.,1.));
    c=mix(c,mix(adapted,incident,response),power);
  }
  c=mix(c,srgb2lin(u_tint.rgb),u_tint.a);
  vec4 outp=vec4(c*a,a);
  if(u_style==3)outp+=paint(u_halo,dilate)*(1.-a);
  if(u_style==1){
    float glowAlpha=texture(u_glowMap,v_uv).a*u_bloom.y;
    outp+=paint(u_glow,min(1.,glowAlpha))*(1.-a);
    outp.rgb+=srgb2lin(u_glow.rgb)*glowAlpha*a*.25;
  }
  // A white plate records the floor illumination *times* the subject's
  // visibility to the source. Transfer that ratio onto the new receiver.
  // Lateral same-height probes reject the cyclorama's vertical falloff.
  if(u_contact.y>=0.&&u_mode==2&&a<.999){
    float span=max(1.,min(u_extent.x,u_extent.y));
    vec2 q=(p-u_contact)/span;
    float plane=smoothstep(-.26,-.12,q.y)*(1.-smoothstep(.035,.14,q.y))*(1.-smoothstep(.28,.52,abs(q.x)));
    if(plane>.0){
      vec4 plate=texture(u_main,v_uv);
      vec3 floorRGB=unpm(plate);
      float y=luma(floorRGB);
      float clear=y;
      for(int i=0;i<4;i++){
        float dx=(float(i)-1.5)*.255;
        vec4 ref=texture(u_main,v_uv+vec2(dx*span/u_res.x,0.));
        clear=max(clear,luma(ref.rgb));
      }
      float loss=clamp(1.-y/max(.01,clear),0.,.66);
      float neutral=1.-smoothstep(.025,.16,length(floorRGB-y));
      outp.a+=(1.-outp.a)*plane*plate.a*loss*smoothstep(.045,.19,loss)*neutral;
    }
  }
  if(u_shade.w>0.){
    float shadow=texture(u_shadowMap,v_uv-u_shade.xy/u_res).a*u_shade.w;
    outp+=paint(u_shadow,shadow)*(1.-outp.a);
  }
  o=outp*u_opacity;
}`;
