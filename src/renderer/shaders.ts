export const header=`#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;
`;
export const full=header+`
out vec2 uv;
void main(){
  vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
  uv=p;
  gl_Position=vec4(2.*p-1.,0.,1.);
}`;
export function unpack(high:boolean,rgba:boolean){
  const sampler=high?"usampler2D":"sampler2D";
  return header+`
uniform ${sampler} Y,U,V;
uniform vec4 range;
uniform mat3 yuv,gamut;
uniform vec2 offset;
uniform int rotation,transfer;
in vec2 uv;
out vec4 result;
vec3 linearize(vec3 x){
  if(transfer==0)return x;
  if(transfer==1)return mix(x/12.92,pow(max((x+.055)/1.055,vec3(0.)),vec3(2.4)),greaterThan(x,vec3(.04045)));
  return mix(x/4.5,pow(max((x+.099)/1.099,vec3(0.)),vec3(1./.45)),greaterThanEqual(x,vec3(.081)));
}
${high?`
float chroma(usampler2D src,vec2 p){
  ivec2 n=textureSize(src,0);
  vec2 q=clamp(p*vec2(n)-.5,vec2(0.),vec2(n-1));
  ivec2 a=ivec2(q),b=min(a+1,n-1);
  vec2 t=fract(q);
  return mix(mix(float(texelFetch(src,a,0).r),float(texelFetch(src,ivec2(b.x,a.y),0).r),t.x),
          mix(float(texelFetch(src,ivec2(a.x,b.y),0).r),float(texelFetch(src,b,0).r),t.x),t.y);
}`:`float chroma(sampler2D src,vec2 p){return texture(src,p).r*255.;}`}
void main(){
  vec2 p=uv;
  if(rotation==1)p=vec2(uv.y,1.-uv.x);
  if(rotation==2)p=1.-uv;
  if(rotation==3)p=vec2(1.-uv.y,uv.x);
  ${rgba?`
  vec4 rgb=vec4(texture(Y,p))${high?"/65535.":""};
  result=vec4(linearize(rgb.rgb)*rgb.a,rgb.a);`:`
  float l=float(texture(Y,p).r)${high?"":"*255."};
  vec2 c=vec2(chroma(U,p+offset),chroma(V,p+offset));
  vec3 rgb=yuv*vec3((l-range.x)/range.y,(c-range.z)/range.w);
  result=vec4(gamut*linearize(rgb),1.);`}
}`;
}
export const meshVertex=header+`
layout(location=0) in vec3 vertex;
layout(location=1) in vec3 normal;
uniform mat4 matrix;
uniform vec4 bounds;
uniform vec2 design;
uniform bool spatial;
out vec2 local;
out vec3 n;
void main(){
  vec4 p=matrix*vec4(vertex,1.);
  // Homogeneous pixels. +Y is down in the design and the first row of the readback.
  // Positive optical Z is farther from the eye. Keep the nearest fragment at
  // the smaller depth value after perspective divide.
  gl_Position=vec4(p.xy*2./design-p.w,spatial ? p.w-.0002 : 0.,p.w);
  local=(vertex.xy-bounds.xy)/bounds.zw;
  n=normal;
}`;
export const ink=header+`
in vec2 local;
in vec3 n;
uniform vec4 top,bottom,crop;
uniform float opacity;
uniform bool screen,textured;
uniform vec2 extent;
uniform sampler2D src;
uniform sampler2D splitPlane,artwork;
uniform int splitMode;
out vec4 result;
// A native mixed pixel stores R=a(F-I) and a. The opposite signed
// contribution reconstructs (1-a)B exactly. Split BEFORE bilinear filtering.
void contributions(ivec2 q,float w,inout vec4 person,inout vec3 wall){
  q=clamp(q,ivec2(0),textureSize(src,0)-1);
  vec3 I=texelFetch(src,q,0).rgb;
  vec4 packet=texelFetch(splitPlane,q,0);
  person+=w*vec4(I*packet.a+packet.rgb,packet.a);
  wall+=w*(I*(1.-packet.a)-packet.rgb);
}
vec4 composeSubject(vec2 pos){
  vec2 coord=pos*vec2(textureSize(src,0))-.5;
  ivec2 q=ivec2(floor(coord));
  vec2 f=fract(coord),b=1.-f;
  vec4 person=vec4(0.);
  vec3 wall=vec3(0.);
  contributions(q,b.x*b.y,person,wall);
  contributions(q+ivec2(1,0),f.x*b.y,person,wall);
  contributions(q+ivec2(0,1),b.x*f.y,person,wall);
  contributions(q+ivec2(1),f.x*f.y,person,wall);
  if(splitMode==1)return person;
  vec4 art=texture(artwork,gl_FragCoord.xy/extent);
  vec3 seenBackground=wall*(1.-art.a)+(1.-person.a)*art.rgb;
  return vec4(person.rgb+seenBackground,1.);
}
void main(){
  vec4 ink=mix(top,bottom,clamp(local.y,0.,1.));
  ink.rgb*=ink.a;
  vec2 p=screen?gl_FragCoord.xy/extent:local;
  if(textured){
    vec2 pos=crop.xy+crop.zw*p;
    ink*=splitMode==0?texture(src,pos):composeSubject(pos);
  }
  result=ink*opacity;
}`;
// Projected coverage is already antialiased. Locate its half-coverage isoline
// with a subpixel normal offset, then propagate the nearest contour location.
export const distance=header+`
uniform sampler2D src,mask;
uniform int stepSize;
uniform float expand;
out vec4 result;
float alpha(ivec2 p){
  return texelFetch(mask,clamp(p,ivec2(0),textureSize(mask,0)-1),0).a;
}
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy),n=textureSize(mask,0);
  vec2 q=gl_FragCoord.xy;
  const vec2 emptyPoint=vec2(-65536.);
  if(stepSize==0){
    float a=alpha(p);
    float l=alpha(p-ivec2(1,0)),r=alpha(p+ivec2(1,0));
    float t=alpha(p-ivec2(0,1)),b=alpha(p+ivec2(0,1));
    vec2 normal=vec2(r-l,b-t);
    if(a>0.&&a<1.){
      // A coverage ramp spans one pixel along the local edge normal.
      vec2 d=length(normal)>1.e-6?normalize(normal):vec2(0.);
      result=vec4(q+(.5-a)*d,0.,1.);
    }else if(max(max(abs(a-l),abs(a-r)),max(abs(a-t),abs(a-b)))>.999){
      result=vec4(q+(.5-a)*(length(normal)>1.e-6?normalize(normal):vec2(0.)),0.,1.);
    }else result=vec4(emptyPoint,0.,1.);
    return;
  }
  if(stepSize>0){
    vec2 nearest=emptyPoint;
    float best=1.e10;
    for(int j=-1;j<=1;j++)for(int i=-1;i<=1;i++){
      ivec2 v=p+ivec2(i,j)*stepSize;
      if(any(lessThan(v,ivec2(0)))||any(greaterThanEqual(v,n)))continue;
      vec2 point=texelFetch(src,v,0).rg;
      if(point.x<0.)continue;
      float d=dot(point-q,point-q);
      if(d<best){best=d;nearest=point;}
    }
    result=vec4(nearest,0.,1.);return;
  }
  vec2 delta=q-texelFetch(src,p,0).rg;
  float a=alpha(p),d=length(delta);
  float signedDistance=a>0.&&a<1.?a-.5:(a>.5?d:-d);
  vec2 gradient=d>1.e-6?delta/d:vec2(0.,1.);
  // Integrate the linearized edge at a 4x4 sample lattice.
  float coverage=0.;
  for(int j=0;j<4;j++)for(int i=0;i<4;i++){
    vec2 sub=(vec2(i,j)+.5)/4.-.5;
    coverage+=clamp(.5+4.*(signedDistance+expand+dot(gradient,sub)),0.,1.)/16.;
  }
  result=vec4(coverage);
}`;
export const post=header+`
in vec2 uv;
uniform sampler2D a,b,m;
uniform vec4 args,tint;
uniform int op;
uniform uint seed;
out vec4 result;
vec4 sampleAt(sampler2D t,vec2 q){
  if(min(q.x,q.y)<0.||max(q.x,q.y)>1.)return vec4(0.);
  return texture(t,q);
}
uint permute(uint x){
  x^=x>>16;x*=0x7feb352du;x^=x>>15;x*=0x846ca68bu;return x^(x>>16);
}
void main(){
  vec4 c=texture(a,uv);
  if(op==0){result=c*args.x;return;}
  if(op==1||op==2){
    vec3 x=clamp(c.rgb,0.,1.);
    vec3 y=op==1?mix(x*12.92,1.055*pow(x,vec3(1./2.4))-.055,greaterThan(x,vec3(.0031308)))
      :mix(x*4.5,1.099*pow(x,vec3(.45))-.099,greaterThanEqual(x,vec3(.018)));
    float d=fract(52.982*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))))-.5;
    result=vec4(y+d/255.,c.a);return;
  }
  if(op==3){
    vec3 x=c.a>1e-7?c.rgb/c.a:vec3(0.);
    x=(x*exp2(args.x)-.18)*args.y+.18;
    float l=dot(x,vec3(.2126,.7152,.0722));
    result=vec4(mix(vec3(l),x,args.z)*c.a,c.a);return;
  }
  if(op==4){
    uint k=uint(gl_FragCoord.x)+65536u*uint(gl_FragCoord.y);
    float g=(float(permute(k^seed))/4294967296.-.5)*3.4641016;
    result=c+vec4(vec3(g*args.x*c.a),0.);return;
  }
  if(op==5){
    float alpha=texture(b,uv).a;
    result=c*(args.x==0.?alpha:1.-alpha);return;
  }
  if(op==6){
    float keep=args.x<0.?texture(m,uv).a:args.x;
    result=mix(texture(b,uv),mix(c,vec4(tint.rgb*tint.a,tint.a),args.y),keep);return;
  }
  if(op==7){
    vec4 sum=c;float w=1.;
    float inv=.5/(args.z*args.z);
    int r=int(ceil(3.*args.z));
    // Pair adjacent taps at their exact weighted centroid for bilinear sampling.
    for(int j=1;j<=r;j+=2){
      float i=float(j),u=exp(-inv*i*i),v=j<r?exp(-inv*(i+1.)*(i+1.)):0.;
      vec2 d=args.xy*(i+v/(u+v));
      sum+=(sampleAt(a,uv-d)+sampleAt(a,uv+d))*(u+v);w+=2.*(u+v);
    }
    result=sum/w;return;
  }
  if(op==8){
    vec4 halo=texture(b,uv)*args.x;
    result=vec4(c.rgb+halo.rgb,c.a+(1.-c.a)*clamp(halo.a,0.,1.));return;
  }
  if(op==9){
    vec4 shadow=vec4(tint.rgb,1.)*tint.a*sampleAt(b,uv-args.xy).a;
    result=c+shadow*(1.-c.a);return;
  }
  result=c;
}`;
