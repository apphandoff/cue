import { HEAD } from "./shaders.js";

const palette=`
uniform int u_nc,u_perceptual;
uniform vec4 u_palette[8];
uniform float u_stops[8];
vec4 ramp(float p){
  vec4 a=u_palette[0];
  for(int i=1;i<8;i++){
    if(i>=u_nc)break;
    vec4 b=u_palette[i];
    if(p<=u_stops[i]){
      float k=clamp((p-u_stops[i-1])/max(.00001,u_stops[i]-u_stops[i-1]),0.,1.);
      vec3 x=srgb2lin(a.rgb),y=srgb2lin(b.rgb);
      vec3 col=u_perceptual>0?oklab2lin(mix(lin2oklab(x),lin2oklab(y),k)):mix(x,y,k);
      return vec4(col,mix(a.a,b.a,k));
    }
    a=b;
  }
  return vec4(srgb2lin(a.rgb),a.a);
}`;

// Pitch, angle, strength and line/dot form. The screen samples only the
// current exposure, so it can consume the grade before a texture roundtrip.
export const SCREEN=`
uniform vec4 u_screen;
uniform mat3 u_printSpace;
vec3 screenInk(vec3 rgb){
  vec3 c=lin2srgb(rgb);
  float ink=1.-clamp(luma(c),0.,1.);
  vec3 h=u_printSpace*vec3(v_uv*u_res,1.);
  vec2 p=rot2(radians(u_screen.y))*(h.xy/max(h.z,.00001))/u_screen.x;
  float footprint=max(length(dFdx(p)),length(dFdy(p)));
  vec2 cell=fract(p)-.5;
  float d=u_screen.w>.5?abs(cell.y):length(cell);
  float r=u_screen.w>.5?ink*.5:sqrt(ink/PI);
  float aa=max(.0001,.58*footprint);
  vec3 paper=mix(mix(c,vec3(.018),.82),vec3(.98,.965,.925),smoothstep(r-aa,r+aa,d));
  return srgb2lin(mix(c,paper,u_screen.z*(1.-smoothstep(.22,.5,footprint))));
}`;

export const GRADE=HEAD+palette+SCREEN+`
uniform int u_preset,u_hasCurves,u_wind,u_qualifier;
uniform sampler2D u_curves,u_bleed;
uniform sampler3D u_cube;
uniform float u_strength,u_hue,u_skin,u_lutSize;
uniform vec4 u_primary,u_balance,u_tone,u_win,u_vignette,u_corner;
uniform vec3 u_lift,u_gain,u_gamma,u_windFx,u_hal;
uniform vec2 u_qHue,u_qSat,u_qLum,u_qAmt,u_center;
float band(float x,vec2 range,float f){
  return smoothstep(range.x-f,range.x,x)*(1.-smoothstep(range.y,range.y+f,x));
}
float curve(int row,float x){
  float v=clamp(x,0.,1.)*255.;
  return mix(texelFetch(u_curves,ivec2(int(v),row),0).x,texelFetch(u_curves,ivec2(min(255,int(v)+1),row),0).x,fract(v));
}
vec3 look(vec3 c,float y){
  vec3 rgb=c;
  if(u_preset==1)rgb=c*vec3(1.,1.015,1.035)+mix(vec3(-.075,.046,.067),vec3(.075,.022,-.055),smoothstep(.18,.9,y));
  if(u_preset==2)rgb=(c-.42)*1.08+.42+mix(vec3(.02,-.01,.075),vec3(.06,.022,-.07),y);
  if(u_preset==3)rgb=vec3((dot(c,vec3(.28,.62,.1))-.44)*1.42+.43);
  if(u_preset==4)rgb=vec3(.028)+vec3(.98,.99,1.015)*smoothstep(.01,.99,y)*.91+vec3(.029,.013,0.)*y*y;
  if(u_preset==5)rgb=c*vec3(1.1,1.01,.83)+vec3(.045,.008,-.018);
  if(u_preset==6)rgb=(c-.36)*1.23+.295;
  if(u_preset==7)rgb=mix(vec3(y),c,.75)*vec3(.89,.83,.77)+vec3(.115,.105,.093);
  if(u_preset==8)rgb=mix(c,vec3(smoothstep(-.07,1.07,c.r),smoothstep(-.04,1.08,c.g),smoothstep(-.11,1.17,c.b)),.67)
      *vec3(1.02,.987,.96)+vec3(.025,.007,.018);
  if(u_preset==9)rgb=texture(u_cube,(clamp(c,0.,1.)*(u_lutSize-1.)+.5)/max(1.,u_lutSize)).rgb;
  return mix(c,rgb,u_strength);
}
void main(){
  vec4 src=S(v_uv);
  vec3 raw=unpm(src),rgb=lin2srgb(raw);
  vec3 c=lin2srgb(raw*exp2(u_primary.x));
  float y=luma(c);
  c=(c-u_primary.z)*u_primary.y+u_primary.z;
  c+=u_tone.x*.43*(1.-smoothstep(.06,.55,y))+u_tone.y*.43*smoothstep(.48,.95,y);
  c+=u_tone.z*.31*smoothstep(.72,1.,y)+u_tone.w*.31*(1.-smoothstep(0.,.32,y));
  c+=vec3(.15,.006,-.15)*u_balance.z+vec3(.06,-.12,.07)*u_balance.w;
  c=pow(max(c+u_lift*(1.-c),vec3(0.)),1./(u_gamma*u_primary.w))*u_gain;
  float sat=rgb2hsv(c).y;
  c=mix(vec3(luma(c)),c,u_balance.x*(1.+u_balance.y*(1.-sat)));
  if(u_hasCurves>0){
    float old=luma(c);c+=curve(0,old)-old;
    c=vec3(curve(1,c.r),curve(2,c.g),curve(3,c.b));
  }
  if(u_hue!=0.){
    vec3 h=rgb2hsv(c);h.x=fract(h.x+u_hue/360.);c=hsv2rgb(h);
  }
  c=look(c,luma(c));
  vec3 lin=srgb2lin(clamp(c,0.,1.));
  if(u_nc>1){vec4 mapped=ramp(luma(c));lin=mix(lin,mapped.rgb,mapped.a*u_strength);}
  if(u_hal.x>0.)lin+=max(vec3(0.),texture(u_bleed,v_uv).rgb-raw*.3)*vec3(1.,.14,.04)*u_hal.x;
  float mask=1.;
  if(u_qualifier>0){
    vec3 h=rgb2hsv(rgb);
    float l=h.z*(1.-h.y*.5);
    float s=(l<=0.||l>=1.)?0.:(h.z-l)/min(l,1.-l);
    float f=max(.00001,u_qAmt.x);
    float hue=h.x*360.;
    float hsel=u_qHue.x<=u_qHue.y?band(hue,u_qHue,360.*f):max(band(hue,vec2(0.,u_qHue.y),360.*f),band(hue,vec2(u_qHue.x,360.),360.*f));
    mask=hsel*band(s,u_qSat,f)*band(l,u_qLum,f);
    if(u_qAmt.y>.5)mask=1.-mask;
  }
  if(u_wind!=0){
    vec2 xy=rot2(radians(u_windFx.x))*(v_uv-u_win.xy)*2./u_win.zw;
    float d=u_wind==1?length(xy):u_wind==2?max(abs(xy.x),abs(xy.y)):xy.y;
    float f=max(.0001,u_windFx.y);
    float w=u_wind==3?smoothstep(-1.-f,1.+f,d):1.-smoothstep(1.-f,1.+f,d);
    mask*=mix(w,1.-w,u_windFx.z);
  }
  if(u_skin>0.){
    vec3 h=oklab2lch(lin2oklab(raw));
    float protection=band(degrees(h.z),vec2(25.,63.),17.)*band(h.y,vec2(.035,.18),.03)*band(h.x,vec2(.31,.93),.155);
    mask*=1.-u_skin*protection;
  }
  if(u_vignette.x>0.){
    vec2 p=abs(v_uv-u_center)*2.;
    float d=mix(max(p.x,p.y),length(p),u_vignette.w);
    float w=smoothstep(u_vignette.y,u_vignette.y+max(.001,u_vignette.z),d);
    lin=mix(lin,srgb2lin(u_corner.rgb),w*u_vignette.x*u_corner.a);
  }
  lin=mix(raw,lin,mask);
  if(u_screen.z>0.)lin=screenInk(lin);
  o=vec4(lin*src.a,src.a);
}`;

export const GROUND=HEAD+palette+`
uniform int u_kind,u_layer;
uniform vec4 u_params,u_color;
uniform float u_seed;
void main(){
  vec2 pos=v_uv*u_res;
  vec4 p=u_params;
  vec3 c=srgb2lin(u_color.rgb);
  float a=u_color.a;
  vec2 uv=v_uv-.5;
  vec2 noisePos=pos+u_seed*791.;
  if(u_kind==1){
    vec2 d=vec2(cos(radians(p.x)),sin(radians(p.x)));
    vec4 r=ramp(dot(uv,d)/dot(abs(d),vec2(1.))+.5);
    c=r.rgb;a=r.a;
  }else if(u_kind==2){
    vec4 r=ramp(smoothstep(0.,1.,length((v_uv-p.xy)/p.zw)));
    c=r.rgb;a=r.a;
  }else if(u_kind==3){
    float dotMask=1.-smoothstep(p.y*.5-.5,p.y*.5+.5,length(mod(pos,p.x)-p.x*.5));
    c*=1.-p.z*dotMask+(noise2(noisePos*.01)-.5)*.06+(hash12(noisePos)-.5)*.08;
  }else if(u_kind==4||u_kind==6){
    vec2 g=abs(mod(pos+.5*p.x,p.x)-.5*p.x);
    float line=1.-smoothstep(.15,1.,u_kind==4?g.y:min(g.x,g.y));
    c=(c+line*p.y*.16)*max(0.,1.-p.z*2.*dot(uv,uv))*(.89+.22*hash12(noisePos));
  }else if(u_kind==5){
    c*=1.+p.x*2.*(hash12(noisePos)-.5)+p.y*(fbm(noisePos*.009)-.5);
    c+=step(1.-p.z*.03,hash12(noisePos+6.))*.18;
  }else if(u_kind==7){
    float pitch=sqrt(u_res.x*u_res.y/p.x);
    vec2 field=(noisePos+u_time*p.y*vec2(7.,-2.))/pitch;
    vec2 id=floor(field),center=hash22(id)*.8+.1;
    float dist=length(fract(field)-center)*pitch;
    float power=hash12(id+66.);
    float star=exp(-dist*dist/(.6+power*1.75))*(.68+.31*sin(u_time*(1.+power*4.)+power*70.));
    c=c*(.25+v_uv.y)+vec3(.82,.92,1.)*star*power;
  }else if(u_kind==8){
    float t=u_time*p.y;
    float n=fbm(noisePos/184.+vec2(t*.07,0.))*.74+fbm(noisePos/73.-vec2(t*.11,0.))*.26;
    float v=smoothstep(.59-.45*p.x,.95-.45*p.x,n);
    c=mix(c*(.5+v_uv.y*.5),vec3(.98,.976,.96),v);
  }else if(u_kind==9){
    float distanceFromEdge=p.x<.5?1.-v_uv.y:p.x<1.5?v_uv.y:p.x<2.5?v_uv.x:1.-v_uv.x;
    a*=p.z*(1.-smoothstep(0.,p.y,distanceFromEdge));
  }else if(u_kind==10){
    vec2 dist=abs(abs(uv)-1./6.)*u_res;
    a*=p.y*(1.-smoothstep(p.x*.5-.5,p.x*.5+.5,min(dist.x,dist.y)));
  }
  if(u_layer==1)a*=S(v_uv).a;
  o=vec4(c*a,a);
}`;
