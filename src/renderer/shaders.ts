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
uniform mat3 normalMatrix;
uniform float depthNear;
uniform mat3 toView;
uniform vec3 lens;
uniform bool aperture;
out vec3 viewPosition;
flat out vec2 tile;
uniform vec4 bounds;
uniform vec2 design;
out vec2 local;
out vec3 n;
flat out float wall;
void main(){
  vec4 p=matrix*vec4(vertex,1.);
  // Homogeneous pixels. +Y is down in the design and the first row of the readback.
  // Infinite far plane. Window depth is 1 - near / Z; clip W stays optical Z.
  gl_Position=vec4(p.xy*2./design-p.w,depthNear>0.?p.w-2.*depthNear:0.,p.w);
  viewPosition=toView*p.xyw;
  tile=vec2(0.);
  if(aperture){
    int i=gl_InstanceID;
    tile=vec2(i%6,i/6);
    float r=clamp(lens.y*(1.-lens.x/p.w),-lens.z,lens.z);
    float a=2.39996323*float(i);
    vec2 v=vec2(cos(a),sin(a))*sqrt((float(i)+.5)/24.);
    gl_Position.xy=2.*((p.xy+r*v*p.w)/design+tile*p.w)/vec2(6.,4.)-p.w;
  }
  local=(vertex.xy-bounds.xy)/bounds.zw;
  n=normalMatrix*normal;
  wall=abs(normal.z)<.5&&dot(normal,normal)>.5?1.:0.;
}`;
// Mixed pixels use color slightly inside the silhouette. This same direction
// samples foreground Z, avoiding interpolation with a wall at wispy edges.
const subject=`
vec2 interior(sampler2D matte,vec2 pos,float alpha){
  vec2 stepUV=1./vec2(textureSize(matte,0));
  vec2 dx=vec2(stepUV.x,0.),dy=vec2(0.,stepUV.y);
  vec2 grad=vec2(texture(matte,pos+dx).r-texture(matte,pos-dx).r,
                 texture(matte,pos+dy).r-texture(matte,pos-dy).r);
  return pos+stepUV*grad/max(length(grad),.001)*(1.+3.*(1.-alpha));
}
vec3 foreground(sampler2D rgb,sampler2D matte,vec2 pos,vec2 inside,float alpha){
  float strength=max(0.,texture(matte,inside).r-alpha);
  vec3 c=texture(rgb,pos).rgb;
  vec3 estimate=mix(c,texture(rgb,inside).rgb,strength);
  // Constrain the recovered background to displayable radiance. Pulling
  // dark hair across a bright wall cannot make white ink darken that wall.
  return clamp(clamp(estimate,(c-(1.-alpha))/alpha,c/alpha),0.,1.);
}
`;
const crossing=`
uniform sampler2D sceneZ,subjectAlpha,sourceRGB;
uniform mat3 toSource;
uniform float band;
float personZ(vec2 pos){
  ivec2 n=textureSize(sceneZ,0);
  vec2 q=clamp(pos*vec2(n)-.5,vec2(0.),vec2(n-1));
  ivec2 a=ivec2(q),b=min(a+1,n-1);
  vec2 t=fract(q);
  return mix(mix(texelFetch(sceneZ,a,0).r,texelFetch(sceneZ,ivec2(b.x,a.y),0).r,t.x),
             mix(texelFetch(sceneZ,ivec2(a.x,b.y),0).r,texelFetch(sceneZ,b,0).r,t.x),t.y);
}
vec4 occlude(vec4 art,float inverseDepth,vec2 pixel){
  if(art.a==0.)return art;
  vec3 p=toSource*vec3(pixel,1.);
  vec2 pos=p.xy/p.z;
  float a=texture(subjectAlpha,pos).r;
  if(a==0.)return art;
  vec2 inside=a==1.?pos:interior(subjectAlpha,pos,a);
  float d=1./inverseDepth-personZ(inside);
  float w=band>0.?smoothstep(-band,band,d):step(0.,d);
  if(w==0.)return art;
  if(a*w==1.)return vec4(texture(sourceRGB,pos).rgb*art.a,art.a);
  // Preserve the layer's transmittance and replace only the fraction
  // hidden by the subject. Each sorted draw supplies its own crossing band.
  vec3 fg=foreground(sourceRGB,subjectAlpha,pos,inside,a);
  return vec4(mix(art.rgb,art.a*fg,a*w),art.a);
}
`;
export const filteredCrossing=header+subject+crossing+`
in vec2 uv;
uniform sampler2D a;
uniform vec3 inverseZ;
uniform float opacity;
out vec4 result;
void main(){result=occlude(texture(a,uv)*opacity,dot(inverseZ,vec3(uv,1.)),gl_FragCoord.xy);}
`;
export const ink=(count:number,irradiance:string)=>header+subject+crossing+irradiance+`
in vec3 viewPosition;
flat in vec2 tile;
uniform bool aperture,sharpPass;
uniform vec3 lens;
${count?`
uniform vec4 lamp[${count}],energy[${count}];
uniform vec2 falloff[${count}];
`:""}
in vec2 local;
in vec3 n;
flat in float wall;
uniform vec4 top,bottom,crop;
uniform float opacity;
uniform bool screen,textured,gated,hasOverlay;
uniform vec2 extent;
uniform sampler2D src;
uniform sampler2D splitPlane,artwork,overlay;
uniform int splitMode;
out vec4 result;
vec4 composeSubject(vec2 pos){
  vec4 original=texture(src,pos);
  vec4 art=splitMode==2?texture(artwork,gl_FragCoord.xy/extent):vec4(0.);
  if(splitMode==2&&art.a==0.)return original;
  float alpha=texture(splitPlane,pos).r;
  if(alpha==1.)return original;
  vec3 fg=alpha==0.?original.rgb:foreground(src,splitPlane,pos,interior(splitPlane,pos,alpha),alpha);
  if(splitMode==1)return vec4(alpha*fg,alpha);
  // I = aF + (1-a)B. Expanding over(art,B) avoids dividing by 1-a.
  return vec4((1.-art.a)*original.rgb+art.a*alpha*fg+(1.-alpha)*art.rgb,1.);
}
void main(){
  vec2 pixel=gl_FragCoord.xy-tile*extent;
  if(aperture&&(any(lessThan(pixel,vec2(0.)))||any(greaterThanEqual(pixel,extent))))discard;
  vec4 ink=mix(vec4(top.rgb*top.a,top.a),vec4(bottom.rgb*bottom.a,bottom.a),clamp(local.y,0.,1.));
  vec2 p=screen?pixel/extent:local;
  if(textured){
    vec2 pos=crop.xy+crop.zw*p;
    vec4 plate=splitMode==0?texture(src,pos):composeSubject(pos);
    if(hasOverlay){
      vec4 art=texture(overlay,gl_FragCoord.xy/extent);
      plate=art+plate*(1.-art.a);
    }
    ink*=plate;
  }
  if(wall>0.)ink.rgb*=.32+.36*max(0.,dot(normalize(n),normalize(vec3(-.4,-.7,-1.))));
  ${count?`
  vec3 E=vec3(0.);
  for(int i=0;i<${count};i++){
    E+=irradianceAt(viewPosition,normalize(n),lamp[i],energy[i].rgb,falloff[i].x,falloff[i].y);
    E+=energy[i].rgb*energy[i].a;
  }
  ink.rgb+=ink.rgb*E*.318309886;
  `:""}
  // clip w is optical Z. Rasterization interpolates its reciprocal.
  result=(gated?occlude(ink,gl_FragCoord.w,pixel):ink)*opacity;
  // Keep subpixel defocus on the native MSAA grid. The two contributions
  // have complementary weights and share the same depth test.
  if(aperture||sharpPass){
    float r=min(lens.z,abs(lens.y*(1.-lens.x*gl_FragCoord.w)));
    float amount=smoothstep(.25,1.25,r);
    result*=sharpPass?1.-amount:amount;
  }
}`;
export const integrateMesh=header+`
uniform sampler2D views;
in vec2 uv;
out vec4 result;
void main(){
  // Read exact texel centers. Bilinear sampling here would join adjacent tiles.
  ivec2 grid=textureSize(views,0)/ivec2(6,4);
  ivec2 p=ivec2(gl_FragCoord.xy);
  vec4 sum=vec4(0.);
  for(int i=0;i<24;i++)sum+=texelFetch(views,p+ivec2(i%6,i/6)*grid,0);
  result=sum/24.;
}`;
export const post=header+`
in vec2 uv;
uniform sampler2D a,b,coverage;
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
  if(op==6){
    vec4 next=texture(b,uv);
    if(args.z==0.)result=mix(c,next,args.x);
    else result=mix(next,mix(c,vec4(tint.rgb*tint.a,tint.a),args.y),texture(coverage,uv).a);
    return;
  }
  if(op==10){
    result=c+texture(b,uv);
    result.a=min(result.a,1.);
    return;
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
