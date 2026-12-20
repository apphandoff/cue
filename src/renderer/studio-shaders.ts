import { HEAD } from "./shaders.js";
import { GROUND } from "./material-shaders.js";

export const STUDIO_FS:Record<string,string>={
  studioGround:GROUND,
  worldLight:HEAD+`
uniform vec2 u_origin,u_extent,u_light;
uniform vec4 u_tint,u_accent;
uniform float u_age,u_reflect,u_bloom;
void main(){
  vec4 s=S(v_uv);
  if(s.a<=.0001){o=s;return;}
  vec2 p=(v_uv*u_res-u_origin)/max(u_extent,vec2(1.));
  float inside=1.-smoothstep(.42,1.05,length(p-.5));
  vec2 n=normalize(p-.5+vec2(.0001));
  float directional=.5+.5*dot(n,normalize(u_light+vec2(.0001)));
  float pulse=clamp(1.-abs(u_age),0.,1.);
  vec3 base=unpm(s);
  vec3 tint=srgb2lin(u_tint.rgb);
  vec3 accent=srgb2lin(u_accent.rgb);
  float lift=inside*(.035+.075*directional)*u_reflect;
  base*=1.+tint*lift;
  base+=accent*(pulse*u_bloom*.12*inside*directional);
  o=vec4(base*s.a,s.a);
}`,
  studioHalftone:HEAD+`
uniform float u_pitch,u_angle,u_strength,u_line;
void main(){
  vec4 s=S(v_uv);vec3 c=lin2srgb(unpm(s));float y=clamp(luma(c),0.,1.);
  vec2 p=rot2(radians(u_angle))*(v_uv*u_res)/u_pitch;
  vec2 cell=fract(p)-.5;
  float d=u_line>.5?abs(cell.y):length(cell);
  float r=u_line>.5?(1.-y)*.5:sqrt((1.-y)/PI);
  float aa=.52/max(1.,u_pitch);
  float paper=smoothstep(r-aa,r+aa,d);
  vec3 ink=mix(c,vec3(.018),.82);
  vec3 screen=mix(ink,vec3(.98,.965,.925),paper);
  o=vec4(srgb2lin(mix(c,screen,u_strength))*s.a,s.a);
}`,
  studioTexture:HEAD+`
uniform int u_kind,u_overlay;uniform sampler2D u_map;
uniform float u_opacity,u_scale,u_rate,u_seed;
void main(){
  vec4 s=S(v_uv);vec3 c=lin2srgb(unpm(s));
  float t=floor(u_rate*u_time);
  vec2 p=(v_uv*u_res)/u_scale+hash22(vec2(t,u_seed))*317.;
  float n=hash12(p);
  vec3 tex;
  if(u_kind==0)tex=vec3(.58+.24*sin(p.x*1.69)*cos(p.y*1.47)+.16*n);
  else if(u_kind==1)tex=vec3(.32+.32*noise2(p*vec2(.08,.55))+.23*n+.19*noise2(p*.04));
  else if(u_kind==2){
    float dust=smoothstep(.87,.96,noise2(p*.34));
    float hair=step(.982,hash12(vec2(floor(p.x),t)))*smoothstep(.7,.84,noise2(p*.028));
    tex=vec3(1.-max(dust,hair));
  }else tex=texture(u_map,fract(v_uv/u_scale+hash22(vec2(t,u_seed))*step(.1,u_rate))).rgb;
  vec3 overlay=mix(2.*c*tex,1.-2.*(1.-c)*(1.-tex),step(.5,c));
  o=vec4(srgb2lin(mix(c,u_overlay==1?overlay:c*tex,u_opacity))*s.a,s.a);
}`,
  studioRadial:HEAD+`
uniform vec2 u_center; uniform float u_spin,u_radius;
void main(){
  vec2 p=(v_uv-u_center)*u_res;
  vec4 sum=vec4(0.);float scale=u_radius*2./max(u_res.x,u_res.y);
  for(int i=0;i<16;i++){
    float t=float(i)/15.-.5;
    vec2 q=u_spin>.5?rot2(t*scale)*p:p*(1.+t*scale);
    sum+=S(q/u_res+u_center);
  }
  o=sum/16.;
}`,
  studioCrt:HEAD+`
uniform float u_warp,u_scan,u_pitch,u_flicker,u_glow;
void main(){
  vec2 p=v_uv-.5;vec2 uv=p*(1.+u_warp*dot(p,p))+.5;
  vec2 px=1./u_res;
  vec4 s=S(uv);
  float stripe=cos(2.*PI*uv.y*u_res.y/u_pitch)*.5+.5;
  float gain=(1.-stripe*u_scan)*(1.+.038*sin(2.*PI*u_flicker*u_time));
  vec3 glow=(S(uv+px*vec2(2.,0.)).rgb+S(uv-px*vec2(2.,0.)).rgb+S(uv+px*vec2(0.,2.)).rgb+S(uv-px*vec2(0.,2.)).rgb)*.25;
  vec3 phosphor=.94+.06*cos(2.*PI*(uv.x*u_res.x/3.+vec3(0.,.333,.667)));
  float border=1.-smoothstep(.494,.501,max(abs(uv.x-.5),abs(uv.y-.5)));
  o=vec4((s.rgb+glow*u_glow)*gain*phosphor*border,s.a);
}`,
  studioLeak:HEAD+`
uniform vec4 u_color; uniform float u_direction,u_intensity,u_pulse;
void main(){
  vec4 s=S(v_uv);vec2 d=vec2(cos(radians(u_direction)),sin(radians(u_direction)));
  float t=u_time*u_pulse;float dist=.5-dot(d,v_uv-.5)/dot(abs(d),vec2(1.));
  float k=exp(-dist*(6.+sin(t*3.)))*(.73+.27*cos(t*2.))*(.8+.4*noise2(v_uv*vec2(2.,5.)+t*.27));
  o=vec4(s.rgb+srgb2lin(u_color.rgb)*u_color.a*u_intensity*k*s.a,s.a);
}`,
  studioMap:HEAD+`
uniform sampler2D u_map; uniform float u_amount,u_scale,u_angle,u_speed,u_seed;
void main(){
  vec2 d=vec2(cos(radians(u_angle)),sin(radians(u_angle)));
  vec2 uv=fract(v_uv*u_scale+u_time*u_speed*.1*d+u_seed*.01);
  float v=2.*luma(unpm(texture(u_map,uv)))-1.;
  o=S(v_uv+d*v*u_amount/u_res);
}`,
  studioReveal:HEAD+`
uniform mat3 u_inv;
uniform vec4 u_box,u_edge,u_fade;
uniform vec2 u_strips,u_extent,u_rot,u_dir,u_poly[64];
uniform float u_progress[128],u_centerOut;
uniform int u_shape,u_vertices,u_steps;
float polygonSdf(vec2 p){
  float best=1.e25, signD=1.;
  vec2 a=u_poly[u_vertices-1];
  for(int i=0;i<64;i++){
    if(i>=u_vertices)break;
    vec2 b=u_poly[i],v=b-a,q=p-a;
    vec2 rel=q-v*clamp(dot(q,v)/max(1.e-7,dot(v,v)),0.,1.);
    best=min(best,dot(rel,rel));
    if((a.y>p.y)!=(b.y>p.y)&&p.x<a.x+v.x*q.y/v.y)signD=-signD;
    a=b;
  }
  return sqrt(best)*signD;
}
void main(){
  vec3 h=u_inv*vec3(v_uv*u_res,1.);
  vec2 xy=h.xy/max(h.z,.000001),p=xy-u_box.xy;
  p=mat2(u_rot.x,-u_rot.y,u_rot.y,u_rot.x)*p;
  vec2 extent=u_box.zw,halfB=extent*.5;
  float outer=max(abs(p.x)-halfB.x,abs(p.y)-halfB.y);
  vec2 div=vec2(1.);
  if(u_shape==3||u_shape==6)div.x=u_strips.x;
  if(u_shape==4||u_shape==6)div.y=u_strips.x;
  vec2 idx=clamp(floor((p/extent+.5)*div),vec2(0.),div-1.);
  vec2 cell=extent/div;
  p-=(idx+.5)*cell-halfB;
  vec2 b=max(vec2(0.),(cell-step(vec2(1.5),div)*u_strips.y)*.5);
  float r=min(min(b.x,b.y),u_edge.x);
  vec2 q=abs(p)-b+r;
  float sd=length(max(q,vec2(0.)))+min(max(q.x,q.y),0.)-r;
  if(u_shape==2)sd=(length(p/max(b,vec2(.001)))-1.)*min(b.x,b.y);
  if(u_shape==7)sd=polygonSdf(p+u_box.xy);
  float prog=u_progress[min(u_steps-1,int(idx.x+idx.y*div.x))];
  float span=dot(b,abs(u_dir));
  float dist=dot(p,u_dir);
  if(u_shape==8){
    float zig=abs(fract(dot(p,vec2(-u_dir.y,u_dir.x))*u_strips.x/max(extent.x,extent.y))-.5);
    dist+=(zig-.25)*min(b.x,b.y)*.25;
    sd=max(sd,dist-span);
  }
  float cut=u_centerOut>.5?abs(dist)-span*prog:dist-span*(prog*2.-1.);
  if(prog<1.)sd=max(sd,cut);
  float feather=max(.5*fwidth(sd),.5*u_edge.y);
  float mask=prog<=0.?0.:1.-smoothstep(-feather-.0001,feather+.0001,sd-u_edge.z);
  if(u_edge.w>.5)mask=1.-mask;
  vec4 sides=vec4(xy.x,u_extent.x-xy.x,xy.y,u_extent.y-xy.y);
  vec4 fade=mix(vec4(1.),smoothstep(vec4(0.),max(vec4(.0001),u_fade),sides),step(vec4(.0001),u_fade));
  o=S(v_uv)*mask*fade.x*fade.y*fade.z*fade.w;
}`,
  studioGlitch:HEAD+`
uniform float u_amount,u_rgb,u_block,u_scan,u_seed,u_speed;
void main(){
  vec2 px=v_uv*u_res;
  float k=floor(u_time*u_speed)+u_seed;
  float n=hash12(vec2(floor(px.y/u_block),k));
  float dx=step(.65,n)*(n-.83)*u_res.x*.24;
  float tear=(hash12(vec2(floor(px.y*.35),k))-0.5)*.25*u_rgb;
  vec2 uv=v_uv+vec2(u_amount*(dx+tear)/u_res.x,0.);
  vec2 off=vec2(u_rgb*u_amount,0.)/u_res;
  vec4 base=S(uv);
  o=vec4(vec3(S(uv+off).r,base.g,S(uv-off).b)*(1.-u_amount*u_scan*mod(floor(px.y),2.)),base.a);
}`,
};
