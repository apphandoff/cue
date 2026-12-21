import { HEAD } from "./shaders.js";
export const SPLICE=HEAD+`
uniform sampler2D u_inc,u_light;
uniform float u_energy,u_progress,u_blur,u_after,u_glow,u_seed,u_span;
uniform int u_kind,u_window,u_dip,u_perceptual;
uniform vec4 u_flash;
uniform vec2 u_dir,u_offset,u_velocity;
vec4 side(vec2 uv){return u_after>.5?texture(u_inc,uv):S(uv);}
vec4 push(vec2 uv,float progress){
  vec2 offset=u_dir*progress/max(abs(u_dir.x),abs(u_dir.y));
  vec2 a=uv-offset,b=uv-offset+u_dir/max(abs(u_dir.x),abs(u_dir.y));
  float inA=step(0.,min(a.x,a.y))*step(max(a.x,a.y),1.);
  return mix(texture(u_inc,clamp(b,vec2(0.),vec2(1.))),S(a),inA);
}
vec4 dissolve(vec4 a,vec4 b,float p){
  vec4 result=mix(a,b,p);
  if(u_perceptual==1&&a.a>.001&&b.a>.001)
    result.rgb=oklab2lin(mix(lin2oklab(unpm(a)),lin2oklab(unpm(b)),p))*result.a;
  return result;
}
void main(){
  vec4 a=S(v_uv),b=texture(u_inc,v_uv);
  vec4 current=u_after>.5?b:a;
  vec3 flash=srgb2lin(u_flash.rgb);
  float p=u_progress,e=u_energy;
  vec2 xy=v_uv-.5;
  if(u_kind==1){
    // Contract the aperture by exactly the travel plus shutter footprint.
    // This keeps every tap inside the SAME shot, including diagonal throws.
    vec2 halfTrail=abs(u_velocity)*u_blur*.325;
    float zoom=1.+2.*max((abs(u_offset.x)+halfTrail.x)/u_res.x,(abs(u_offset.y)+halfTrail.y)/u_res.y);
    vec2 uv=.5+(xy-u_offset/u_res)/zoom;
    float distance=length(u_velocity)*u_blur*.65/zoom;
    int n=int(clamp(ceil(distance),1.,32.));
    float phase=shutterPhase(v_uv*u_res,distance/float(n));
    vec4 sum=vec4(0.);
    for(int i=0;i<32;i++){
      if(i>=n)break;
      vec2 trail=u_velocity*((float(i)+phase)/float(n)-.5)*u_blur*.65/u_res;
      sum+=side(uv+trail/zoom);
    }
    o=sum/float(n);
  }else if(u_kind==2){
    float glow=texture(u_light,v_uv).a;
    float coverage=clamp((b.a+glow*.65)*e*u_flash.a,0.,1.);
    o=vec4(flash*coverage,coverage)+a*(1.-coverage);
  }else if(u_kind==3){
    // The focal plane stays in focus. Only the receding field is defocused.
    float coc=e*u_blur*min(u_res.x,u_res.y)*.023*smoothstep(.12,.6,length(xy));
    o=current;
    if(coc>.45){
      for(int i=1;i<=12;i++){
        float t=float(i)*2.399963;
        o+=side(v_uv+coc*sqrt(float(i)/12.)*vec2(cos(t),sin(t))/u_res);
      }
      o/=13.;
    }
  }else if(u_kind==4){
    vec4 sum=vec4(0.);
    for(int i=0;i<8;i++)sum+=push(v_uv,clamp(p+((float(i)+.5)/8.-.5)*u_blur*.6/max(1.,u_span),0.,1.));
    o=sum*.125;
  }else if(u_kind==5){
    vec2 d=u_window==1?rot2(.61)*u_dir:u_dir;
    float halfSpan=(abs(d.x)+abs(d.y))*.5;
    float dist=abs(dot(xy,d))/halfSpan;
    if(u_window==2)dist=length(xy)*1.414214;
    if(u_window==3)dist=.5+.5*dot(xy,d)/halfSpan;
    float feather=max(.0001,(.75+u_blur)/min(u_res.x,u_res.y));
    o=mix(a,b,1.-smoothstep(p-feather,p+feather,dist));
  }else if(u_kind==6){
    vec2 tile=floor(v_uv*vec2(6.,10.));
    float rank=hash12(tile);
    float timing=smoothstep(rank*.9,rank*.9+.1,p);
    o=mix(a,b,timing);
    o.rgb+=flash*(4.*timing*(1.-timing))*.32*o.a;
  }else if(u_kind==7){
    float gain=e*u_flash.a*mix(.86,1.,smoothstep(0.,max(.01,u_glow),min(v_uv.x,1.-v_uv.x)*u_res.x));
    o=mix(current,vec4(flash,1.),gain);
  }else if(u_kind==8){
    float n=hash12(vec2(floor(v_uv.y*53.),u_seed));
    vec2 uv=v_uv+vec2(step(.65,n)*(n-.84)*e*.4,0.);
    vec2 split=u_dir*(8.+14.*u_blur)*e/u_res;
    vec4 s=side(uv);
    o=vec4(vec3(side(uv+split).r,s.g,side(uv-split).b)*(1.-mod(floor(v_uv.y*u_res.y),2.)*.22*e),s.a);
  }else if(u_kind==9){
    if(u_dip==0)o=dissolve(a,b,p);
    else o=p<.5?dissolve(a,vec4(flash,1.),p*2.):dissolve(vec4(flash,1.),b,p*2.-1.);
  }else o=current;
}`;
