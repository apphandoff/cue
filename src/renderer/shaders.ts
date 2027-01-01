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
export const clipVertex=header+`
layout(location=0) in vec2 point;
void main(){gl_Position=vec4(point*2.-1.,1.,1.);}`;
export const depthOnly=header+`void main(){}`;
export const meshVertex=header+`
layout(location=0) in vec3 vertex;
layout(location=1) in vec3 normal;
uniform mat4 matrix;
uniform vec4 bounds;
uniform vec2 design;
out vec2 local;
out vec3 n;
void main(){
  vec4 p=matrix*vec4(vertex,1.);
  // Homogeneous pixels. +Y is down in the design and the first row of the readback.
  gl_Position=vec4(p.xy*2./design-p.w,0.,p.w);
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
// Estimate foreground color slightly inside the silhouette. Keep the measured
// plate wherever the graphic is transparent, even across a mixed pixel.
vec4 composeSubject(vec2 pos){
  vec4 original=texture(src,pos);
  vec4 art=splitMode==2?texture(artwork,gl_FragCoord.xy/extent):vec4(0.);
  if(splitMode==2&&art.a==0.)return original;
  float alpha=texture(splitPlane,pos).r;
  if(alpha==1.)return original;
  vec3 fg=original.rgb;
  if(alpha>0.){
    vec2 stepUV=1./vec2(textureSize(splitPlane,0));
    vec2 dx=vec2(stepUV.x,0.),dy=vec2(0.,stepUV.y);
    vec2 grad=vec2(texture(splitPlane,pos+dx).r-texture(splitPlane,pos-dx).r,
                   texture(splitPlane,pos+dy).r-texture(splitPlane,pos-dy).r);
    vec2 inside=pos+stepUV*grad/max(length(grad),.001)*(1.+3.*(1.-alpha));
    float strength=max(0.,texture(splitPlane,inside).r-alpha);
    fg=mix(fg,texture(src,inside).rgb,strength);
  }
  if(splitMode==1)return vec4(alpha*fg,alpha);
  // I = aF + (1-a)B. Expanding over(art,B) avoids dividing by 1-a.
  return vec4((1.-art.a)*original.rgb+art.a*alpha*fg+(1.-alpha)*art.rgb,1.);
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
export const post=header+`
in vec2 uv;
uniform sampler2D a,b;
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
    if(c.a<=0.){result=vec4(0.);return;}
    vec3 x=clamp(c.rgb/c.a,0.,1.);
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
  if(op==7){
    vec4 sum=c;float w=1.;
    float inv=.5/(args.z*args.z);
    int r=int(ceil(3.*args.z));
    ivec2 size=textureSize(a,0);
    int lo=args.x>0.?int(gl_FragCoord.x):int(gl_FragCoord.y);
    int hi=(args.x>0.?size.x:size.y)-1-lo;
    // Pair adjacent taps at their exact weighted centroid for bilinear sampling.
    for(int j=1;j<=r;j+=2){
      float i=float(j),u=exp(-inv*i*i),v=j<r?exp(-inv*(i+1.)*(i+1.)):0.;
      if(u==0.)break;
      float t=v/(u+v);
      vec2 d=args.xy*(i+t);
      // CLAMP_TO_EDGE repeats the last texel when the second tap is outside.
      // Keep only the first tap's share there, with transparent padding beyond.
      float left=j<lo?1.:j==lo?1.-t:0.,right=j<hi?1.:j==hi?1.-t:0.;
      sum+=(texture(a,uv-d)*left+texture(a,uv+d)*right)*(u+v);w+=2.*(u+v);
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
