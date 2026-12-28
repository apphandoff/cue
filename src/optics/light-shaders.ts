import { diskSamples } from "./model.js";

const camera = `
uniform vec4 K;
uniform vec2 extent;
vec3 ray(vec2 p){return vec3((p-K.zw)/K.xy,1.);}
vec3 back(ivec2 p,float z){return ray(vec2(p)+.5)*z;}
vec2 project(vec3 p){return p.xy*K.xy/p.z+K.zw;}
bool inView(ivec2 p){return all(greaterThanEqual(p,ivec2(0)))&&all(lessThan(p,ivec2(extent)));}
`;

const surface = camera + `
uniform sampler2D source,depth,uncertainty,validity;
uniform vec4 flags;
bool validPixel(ivec2 p){
  if(!inView(p) || texelFetch(source,p,0).a<=0.)return false;
  if(flags.x>0. && texelFetch(validity,p,0).r<=0.)return false;
  float z=texelFetch(depth,p,0).r;
  return z>0. && !isinf(z);
}
float sigmaAt(ivec2 p){return flags.y>0.?texelFetch(uncertainty,p,0).r:0.;}
bool connected(ivec2 p,float z){
  if(!validPixel(p)) return false;
  float d=texelFetch(depth,p,0).r;
  return abs(z-d)<=.06*min(z,d);
}`;

export const normals = surface + `
uniform sampler2D model,plane;
uniform float exact;
out vec4 result;
vec3 side(ivec2 p,ivec2 axis,int signArg,int radius,float z){
  vec3 P=back(p,z);
  for(int i=1;i<=3;i++){
    if(i>radius)break;
    ivec2 q=p+axis*(signArg*i);
    if(!connected(q,z))return vec3(0.);
  }
  ivec2 q=p+axis*(signArg*radius);
  return float(signArg)*(back(q,texelFetch(depth,q,0).r)-P);
}
vec3 tangentAt(ivec2 p,ivec2 axis,int radius,float z){
  vec3 a=side(p,axis,-1,radius,z), b=side(p,axis,1,radius,z);
  if(dot(a,a)==0.)return b;
  if(dot(b,b)==0.)return a;
  return abs(a.z)<abs(b.z)?a:b;
}
vec3 estimate(ivec2 p,int radius,float z){
  vec3 X=tangentAt(p,ivec2(1,0),radius,z), Y=tangentAt(p,ivec2(0,1),radius,z);
  if(dot(X,X)==0. || dot(Y,Y)==0.)return vec3(0.);
  vec3 n=cross(normalize(X),normalize(Y));
  if(dot(n,n)<1e-10)return vec3(0.);
  n=normalize(n);
  return dot(n,back(p,z))>0.?-n:n;
}
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy);
  result=vec4(0.);
  if(texelFetch(source,p,0).a<=0.)return;
  float sigma=sigmaAt(p);
  if(!validPixel(p) || !(sigma>=0.) || isinf(sigma)){result.a=-1.;return;}
  float z=texelFetch(depth,p,0).r;
  vec4 prior=flags.z>0.?texelFetch(model,p,0):vec4(0.);
  bool priorOK=prior.a>0.&&dot(prior.xyz,prior.xyz)>1e-10;
  if(priorOK){
    prior.xyz=normalize(prior.xyz);
    if(dot(prior.xyz,back(p,z))>0.)prior.xyz=-prior.xyz;
  }
  if(exact>0.&&priorOK){result=vec4(prior.xyz,1.);return;}
  vec3 small=estimate(p,1,z),large=estimate(p,3,z);
  bool fine=dot(small,small)>.5, coarse=dot(large,large)>.5;
  if(!fine&&!coarse){result.a=-2.;return;}
  vec3 n=fine?small:large;
  if(fine&&coarse&&dot(small,large)>.90630779)n=normalize(small+large);
  if(flags.w>0.){
    vec4 fitted=texelFetch(plane,p,0);
    if(fitted.w>0. && abs(fitted.w-z)<=2.*sigma&&dot(fitted.xyz,fitted.xyz)>1e-8){
      vec3 candidate=normalize(fitted.xyz);
      if(dot(candidate,n)>.96592583)n=candidate;
    }
  }
  if(priorOK&&dot(prior.xyz,n)<.90630779){result=vec4(n,-3.);return;}
  result=vec4(n,1.);
}`;

// RGBA = nearest Z, farthest Z, max sigma, observed opacity.
// An unknown sample is represented by zero depth at level zero and is never a blocker.
export const nearest = surface + `
uniform sampler2D previous;
uniform float hasPrevious;
out vec4 result;
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy);
  result=hasPrevious>0.?texelFetch(previous,p,0):vec4(0.);
  if(!validPixel(p))return;
  float z=texelFetch(depth,p,0).r;
  float s=sigmaAt(p);
  if(!(s>=0.)||isinf(s))return;
  if(result.r<=0.||z<result.r)result=vec4(z,z,s,texelFetch(source,p,0).a);
}`;

export const minMax = `
uniform sampler2D atlas;
uniform float sourceLevel;
uniform vec2 extent;
out vec4 result;
void main(){
  int level=int(sourceLevel);
  ivec2 p=ivec2(gl_FragCoord.xy)*2;
  ivec2 end=min(p+2,ivec2(extent));
  if(end.x==int(extent.x)-1)end.x++;
  if(end.y==int(extent.y)-1)end.y++;
  float nearZ=3.4e38,farZ=0.,sigma=0.,coverage=1.;
  for(int y=0;y<3;y++)for(int x=0;x<3;x++){
    ivec2 q=p+ivec2(x,y);
    if(any(greaterThanEqual(q,end)))continue;
    vec4 a=texelFetch(atlas,q,level);
    if(a.r>0.)nearZ=min(nearZ,a.r);
    farZ=max(farZ,a.g);
    sigma=max(sigma,a.b);
    coverage=min(coverage,a.a);
  }
  result=vec4(farZ>0.?nearZ:0.,farZ,sigma,coverage);
}`;

const disk = diskSamples(8).map(([x, y]) => "vec2(" + x.toFixed(10) + "," + y.toFixed(10) + ")").join(",\n  ");
const emitter = `
uniform vec3 lamp;
uniform vec4 settings; // point, reach, source radius, local contact amount
vec3 lightDirection(vec3 P){return settings.x>0.?lamp-P:lamp;}
`;

const march = `
uniform sampler2D atlas;
uniform float lastLevel;
const vec2 disk[8]=vec2[8](${disk});
float thickness(vec4 cell){return max(2.*cell.b,.005*cell.r);}
bool inside(vec2 p){return all(greaterThanEqual(p,vec2(0.)))&&all(lessThan(p,extent));}
vec4 nearestAt(vec3 P){return texelFetch(atlas,ivec2(project(P)),0);}

// Every projected segment is inside at most four cells at the selected level.
vec4 segmentBounds(vec2 a,vec2 b){
  vec2 delta=abs(a-b);
  float lod=clamp(ceil(log2(max(1.,max(delta.x,delta.y)))),0.,lastLevel);
  int l=int(lod);
  ivec2 hi=textureSize(atlas,l)-1;
  ivec2 p=min(ivec2(min(a,b)*exp2(-lod)),hi);
  ivec2 q=min(ivec2(max(a,b)*exp2(-lod)),hi);
  vec4 v=texelFetch(atlas,p,l);
  for(int i=1;i<4;i++){
    ivec2 s=ivec2((i&1)==1?q.x:p.x,(i&2)==2?q.y:p.y);
    if(all(equal(p,s)))continue;
    vec4 u=texelFetch(atlas,s,l);
    if(u.x>0.)v.x=v.x>0.?min(v.x,u.x):u.x;
    v.yz=max(v.yz,u.yz);
    v.w=min(v.w,u.w);
  }
  return v;
}

// Return transmitted fraction and unsupported-path flag. A depth discontinuity
// alone never counts as a hit. Only an observed surface within thickness does.
vec2 trace(vec3 start,vec3 dir,float distanceLimit,float bias){
  float unknown=0.;
  vec3 endpoint=start+dir*distanceLimit;
  if(settings.x>0. && (endpoint.z<=0. || !inside(project(endpoint))))unknown=1.;
  vec3 previous=start;
  vec2 prevUV=project(start);
  if(!inside(prevUV))return vec2(1.,1.);
  vec4 old=nearestAt(start);
  float delta=start.z-old.r;
  float farZ=texelFetch(atlas,ivec2(0),int(lastLevel)).g;
  float maxT=distanceLimit;
  if(dir.z<0.)maxT=min(maxT,-.9999*start.z/dir.z);
  if(dir.z>0.)maxT=min(maxT,max(0.,(farZ-start.z)/dir.z));
  for(int i=1;i<=24;i++){
    float f=float(i)/24.;
    float t=maxT*f*(.35+.65*f);
    vec3 P=start+dir*t;
    vec2 uv=project(P);
    if(!inside(uv)){
      // Off-image rays are known only once they have exited the observed front volume.
      float zMin=texelFetch(atlas,ivec2(0),int(lastLevel)).r;
      if(dir.z<0.&&previous.z<zMin)return vec2(1.,unknown);
      return vec2(1.,1.);
    }
    vec4 bounds=segmentBounds(prevUV,uv);
    vec4 cell=texelFetch(atlas,ivec2(uv),0);
    float gap=P.z-cell.r;
    if(cell.r<=0. || cell.a<.9999)unknown=1.;
    if(bounds.r>0. && max(previous.z,P.z)+max(2.*bounds.b,.005*bounds.g)>=bounds.r &&
       min(previous.z,P.z)-max(2.*bounds.b,.005*bounds.g)<=bounds.g && t>bias){
      // Check a midpoint as well as the bracket. A thin occluder may enter and
      // leave a segment whose endpoints both belong to the distant wall.
      vec3 A=previous;
      vec4 c0=old;
      float g0=delta;
      for(int j=1;j<=2;j++){
        vec3 B=j==1?.5*(previous+P):P;
        vec4 c1=j==1?nearestAt(B):cell;
        float g1=B.z-c1.r;
        if(c0.r>0.&&c1.r>0.){
          if(g0*g1<=0.){
            vec3 lo=A,hi=B;
            vec4 best=abs(g0)<abs(g1)?c0:c1;
            float residual=min(abs(g0),abs(g1));
            bool valid=true;
            for(int k=0;k<4;k++){
              vec3 mid=.5*(lo+hi);
              vec4 c=nearestAt(mid);
              if(c.r<=0.){valid=false;break;}
              float d=mid.z-c.r;
              if(abs(d)<residual){residual=abs(d);best=c;}
              if(g0*d>0.)lo=mid;else hi=mid;
            }
            if(valid && residual<=thickness(best))return vec2(1.-best.a,best.a>=.9999?0.:unknown);
            unknown=1.;
          }
        }else unknown=1.;
        A=B;c0=c1;g0=g1;
      }
    }
    previous=P;prevUV=uv;old=cell;delta=gap;
    if(dir.z<0. && P.z<texelFetch(atlas,ivec2(0),int(lastLevel)).r)break;
  }
  if(dir.z>0. && start.z+dir.z*distanceLimit>farZ)unknown=1.;
  return vec2(1.,unknown);
}

vec2 visibility(vec3 P,vec3 n,vec3 D,float s){
  vec3 L=normalize(D);
  vec3 u=normalize(cross(L,abs(L.y)<.9?vec3(0.,1.,0.):vec3(1.,0.,0.)));
  vec3 v=cross(L,u);
  float bias=max(2.*s,.005*P.z);
  vec3 start=P+n*bias;
  vec2 sum=vec2(0.);
  int samples=settings.z>0.?8:1;
  for(int j=0;j<8;j++){
    if(j>=samples)break;
    vec3 shift=settings.z*(u*disk[j].x+v*disk[j].y);
    vec3 delta=settings.x>0.?lamp+shift-start:L+shift;
    float farZ=texelFetch(atlas,ivec2(0),int(lastLevel)).g;
    if(length(delta)<1e-12){sum+=vec2(1.,1.);continue;}
    float t=settings.x>0.?length(delta):max(farZ,P.z)*(2.+length(extent/K.xy));
    sum+=trace(start,normalize(delta),t,bias);
  }
  return sum/float(samples);
}
float horizon(ivec2 p,vec3 P,vec3 n){
  float sum=0.;
  for(int j=0;j<8;j++){
    vec2 direction=vec2(cos(float(j)*.785398163),sin(float(j)*.785398163));
    float peak=0.;
    for(int k=0;k<3;k++){
      float radius=k==0?2.:k==1?5.:12.;
      ivec2 q=p+ivec2(round(direction*radius));
      if(!inView(q)) continue;
      vec4 cell=texelFetch(atlas,q,0);
      if(cell.r<=0.)continue;
      vec3 delta=back(q,cell.r)-P;
      float distance=length(delta);
      if(distance<=thickness(cell))continue;
      float angle=max(0.,dot(n,delta/distance)-thickness(cell)/distance);
      peak=max(peak,angle*cell.a/(1.+distance/(.08*P.z)));
    }
    sum+=peak;
  }
  return 1.-sum/8.;
}
`;

export function shadowShader(shadow: boolean, contact: boolean) {
  return surface + emitter + `
uniform sampler2D normal;
out vec4 result;
` + (shadow || contact ? march : "") + `
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy);
  vec4 n=texelFetch(normal,p,0);
  result=vec4(1.,0.,1.,0.);
  if(n.w<=0.)return;
  vec3 P=back(p,texelFetch(depth,p,0).r);
  vec3 D=lightDirection(P);
  if(length(D)<=1e-8){result.a=-1.;return;}
  if(dot(n.xyz,D)<=0.)return;
  result.a=1.;
  ${shadow ? "result.rg=visibility(P,n.xyz,D,sigmaAt(p));" : ""}
  ${contact ? "result.b=horizon(p,P,n.xyz);" : ""}
}`;
}

export const irradianceShader = surface + emitter + `
uniform sampler2D normal,visibility,previous;
uniform float first,filterVisibility;
uniform vec3 energy;
layout(location=0)out vec4 sum;
layout(location=1)out vec4 diagnostics;
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy);
  vec4 base=texelFetch(visibility,p,0);
  sum=first>0.?vec4(0.):texelFetch(previous,p,0);
  diagnostics=base;
  if(base.w<=0.)return;
  float z=texelFetch(depth,p,0).r;
  vec3 n=texelFetch(normal,p,0).xyz;
  vec3 D=lightDirection(back(p,z));
  float total=0.;
  vec2 contribution=vec2(0.);
  if(filterVisibility>0.)for(int y=-2;y<=2;y++)for(int x=-2;x<=2;x++){
    ivec2 q=p+ivec2(x,y);
    if(!connected(q,z))continue;
    vec4 v=texelFetch(visibility,q,0);
    if(v.w<=0.)continue;
    float depthDelta=(texelFetch(depth,q,0).r-z)/(.02*z);
    float agreement=dot(texelFetch(normal,q,0).xyz,n);
    float weight=exp(-.22*float(x*x+y*y)-.5*depthDelta*depthDelta-20.*max(0.,1.-agreement));
    contribution+=weight*(v.rb-base.rb);
    total+=weight;
  }
  if(total>0.)diagnostics.rb=clamp(base.rb+contribution/total,vec2(0.),vec2(1.));
  float atten=1.;
  if(settings.x>0.){
    float radius2=settings.z*settings.z;
    atten=(settings.y*settings.y+radius2)/max(dot(D,D)+radius2,1e-12);
  }
  float cosine=max(0.,dot(n,normalize(D)));
  float direct=diagnostics.r*mix(1.,diagnostics.b,settings.w);
  sum.rgb+=energy*cosine*atten*direct;
}`;

export const composite = surface + `
uniform sampler2D normal,irradiance;
out vec4 result;
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy);
  vec4 c=texelFetch(source,p,0);
  result=c;
  if(c.a<=0.)return;
  vec3 added=texelFetch(irradiance,p,0).rgb;
  if(max(added.x,max(added.y,added.z))<=0.)return;
  float z=texelFetch(depth,p,0).r;
  vec3 n=texelFetch(normal,p,0).xyz;
  vec3 rgb=c.rgb/c.a;
  vec3 luma=vec3(.2126,.7152,.0722);
  float base=dot(rgb,luma),total=0.,guide=0.;
  for(int y=-2;y<=2;y++)for(int x=-2;x<=2;x++){
    ivec2 q=p+ivec2(x,y);
    if(!connected(q,z))continue;
    vec4 neighbor=texelFetch(source,q,0);
    vec4 axis=texelFetch(normal,q,0);
    if(axis.a<=0.)continue;
    float l=dot(neighbor.rgb/neighbor.a,luma);
    float depthDelta=(texelFetch(depth,q,0).r-z)/(.025*z);
    float dl=(l-base)/.08;
    float w=neighbor.a*exp(-.125*float(x*x+y*y)-.5*(depthDelta*depthDelta+dl*dl)-10.*max(0.,1.-dot(axis.xyz,n)));
    guide+=l*w;
    total+=w;
  }
  vec3 rho=clamp(rgb/max(.08,total>0.?guide/total:base),vec3(0.),vec3(2.));
  result.rgb+=rho*added*c.a/3.141592653589793;
}`;
