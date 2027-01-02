import {inv3,mul3,nearestZ,plane} from "./mat.js";
import type {Pair} from "../media/index.js";
import type {DeviceInfo,Draw,FramePlan,GpuCommand,Layer,OutputFormat,PlaneInfo,Scene,Stack} from "./plan.js";
import {pack420} from "./yuv.js";
import {irradiance} from "./lighting.js";
import {captured,working} from "./lens.js";
import {opaqueDraw} from "./plan.js";
import {clipVertex,depthOnly,filteredCrossing,full,ink,integrateMesh,meshVertex,post,unpack} from "./shaders.js";

type GL=WebGL2RenderingContext;
export interface Target {
  clipped?:boolean;
  fb:WebGLFramebuffer; texture?:WebGLTexture; rb?:WebGLRenderbuffer; depth?:WebGLRenderbuffer; size:Pair; mode:"float"|"ms"|"out"|"alpha"|"depth"; bytes:number;
}
interface Gate {
  source:Target; matte:Target; z:Target; band:number; toSource:number[];
}
// gl_FragCoord (output pixel centers) -> upright source UV. Keep the crop,
// animated camera lock and preview scale on exactly the same ray as the video.
function screenToUV(d:Draw,scale:number){
  const [l,t,w,h]=d.bounds,[x,y,u,v]=d.paint.uv??[0,0,1,1];
  const uv=[u/w,0,x-l*u/w,0,v/h,y-t*v/h,0,0,1];
  const h3=mul3(uv,mul3(inv3(plane(d.matrix)),[scale,0,0,0,scale,0,0,0,1]));
  return [h3[0],h3[3],h3[6],h3[1],h3[4],h3[7],h3[2],h3[5],h3[8]];
}
function radiusRange(d:Draw){
  const lens=d.optics?.lens;
  if(!lens||d.optics?.capture)return [0,0];
  const [,,w,h]=d.bounds,m=d.matrix,z=nearestZ(m,d.bounds,d.extrusion);
  const far=z+Math.abs(m[3]*w)+Math.abs(m[7]*h)+Math.abs(m[11]*(d.extrusion??0));
  const r=(z:number)=>Math.min(lens.limit,Math.abs(1-lens.focus/z)*lens.gain);
  return [z<=lens.focus&&lens.focus<=far?0:Math.min(r(z),r(far)),Math.max(r(z),r(far))];
}
const defocused=(d:Draw)=>radiusRange(d)[1]>.25;
function firstPlane(layer:Layer):Draw|undefined {
  if(layer.op==="draw")return layer;
  if(layer.op==="clip")return firstPlane(layer.layer);
  for(const item of layer.layers){const draw=firstPlane(item);if(draw)return draw}
}
interface MeshBuffer {vao:WebGLVertexArrayObject;buffer:WebGLBuffer;vertices:number}
interface Program {handle:WebGLProgram;locations:Map<string,WebGLUniformLocation>}
const identity=[1,0,0,0,1,0,0,0,1];
const white=[1,1,1,1];
const transparent=[0,0,0,0];
const requireValue=<T>(x:T|null,label:string):T=>{if(x==null)throw Error("Unable to allocate "+label);return x};

/** The offscreen GPU owns no project. Every retained resource has a content handle or a pool owner. */
export class Device {
  readonly gl:GL;
  private readonly programs=new Map<string,Program>();
  private readonly images=new Map<string,Target>();
  private readonly meshes=new Map<string,MeshBuffer>();
  private readonly pool:Target[]=[];
  private readonly readbacks:{buffer:WebGLBuffer;bytes:Uint8Array<ArrayBuffer>}[]=[];
  private readonly dummy:WebGLTexture;
  private clipBuffer?:WebGLBuffer;
  private poolBytes=0;
  private index=0;
  private current!:Program;
  readonly info:DeviceInfo;
  constructor(){
    const gl=this.gl=requireValue(new OffscreenCanvas(1,1).getContext("webgl2",{
      preserveDrawingBuffer:false,antialias:false,alpha:true,depth:false,powerPreference:"high-performance"
    }),"WebGL2");
    if(!gl.getExtension("EXT_color_buffer_float"))throw Error("EXT_color_buffer_float is required");
    const ext=gl.getExtension("WEBGL_debug_renderer_info");
    const precision=gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER,gl.HIGH_FLOAT)?.precision??0;
    if(precision<23)throw Error("Insufficient fragment precision");
    const counts=Array.from(gl.getInternalformatParameter(gl.RENDERBUFFER,gl.RGBA16F,gl.SAMPLES) as Int32Array);
    const samples=counts.find(n=>n<=4&&n>1);
    if(!samples)throw Error("No multisampled RGBA16F support");
    this.info={renderer:String(gl.getParameter(ext?.UNMASKED_RENDERER_WEBGL??gl.RENDERER)),
      precision,maxTexture:gl.getParameter(gl.MAX_TEXTURE_SIZE),samples};
    gl.disable(gl.DITHER);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT,1);gl.pixelStorei(gl.PACK_ALIGNMENT,1);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL,gl.NONE);
    this.dummy=this.texture([1,1],gl.RGBA8);
    this.release(this.target([8,8],"ms"));this.release(this.target([8,8]));
    this.check("initialization");
  }
  private check(label:string){
    const g=this.gl,error=g.getError();
    if(g.isContextLost())throw Error("WebGL context lost during "+label);
    if(error!==g.NO_ERROR)throw Error("GPU error 0x"+error.toString(16)+" during "+label);
  }
  use(key:string,vs:string,fs:string){
    const g=this.gl;let p=this.programs.get(key);
    if(!p){
      const shader=(kind:number,source:string)=>{
        const sh=requireValue(g.createShader(kind),"shader");
        g.shaderSource(sh,source);g.compileShader(sh);
        if(!g.getShaderParameter(sh,g.COMPILE_STATUS))throw Error(key+" "+g.getShaderInfoLog(sh));
        return sh;
      };
      const handle=requireValue(g.createProgram(),"program");
      for(const sh of [shader(g.VERTEX_SHADER,vs),shader(g.FRAGMENT_SHADER,fs)]){g.attachShader(handle,sh);g.deleteShader(sh)}
      g.linkProgram(handle);
      if(!g.getProgramParameter(handle,g.LINK_STATUS))throw Error(key+" "+g.getProgramInfoLog(handle));
      p={handle,locations:new Map()};
      this.programs.set(key,p);
    }
    this.current=p;g.useProgram(p.handle);
  }
  u(name:string){
    const p=this.current;
    if(!p.locations.has(name)){
      const loc=this.gl.getUniformLocation(p.handle,name);
      if(loc)p.locations.set(name,loc);
    }
    return p.locations.get(name)??null;
  }
  bind(name:string,unit:number,tex?:WebGLTexture){
    const g=this.gl;g.activeTexture(g.TEXTURE0+unit);g.bindTexture(g.TEXTURE_2D,tex??this.dummy);g.uniform1i(this.u(name),unit);
  }
  private texture([w,h]:Pair,format:number,levels=1){
    const g=this.gl,tex=requireValue(g.createTexture(),"texture");
    g.bindTexture(g.TEXTURE_2D,tex);
    g.texStorage2D(g.TEXTURE_2D,levels,format,w,h);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_WRAP_S,g.CLAMP_TO_EDGE);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_WRAP_T,g.CLAMP_TO_EDGE);
    const filter=format===g.R16UI||format===g.RGBA16UI||format===g.R32F?g.NEAREST:g.LINEAR;
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MIN_FILTER,levels>1?g.LINEAR_MIPMAP_LINEAR:filter);
    g.texParameteri(g.TEXTURE_2D,g.TEXTURE_MAG_FILTER,filter);
    return tex;
  }
  target(size:Pair,mode:Target["mode"]="float"):Target{
    const g=this.gl,[w,h]=size;
    if(w<1||h<1||Math.max(w,h)>this.info.maxTexture)throw Error("Unsupported target size "+size);
    const i=this.pool.findIndex(t=>t.mode===mode&&t.size[0]===w&&t.size[1]===h);
    if(i>=0){const t=this.pool.splice(i,1)[0];this.poolBytes-=t.bytes;return t}
    const fb=requireValue(g.createFramebuffer(),"framebuffer"),samples=mode==="ms"?this.info.samples:1;
    const target:Target={size,mode,fb,bytes:w*h*(mode==="alpha"?1:mode==="out"||mode==="depth"?4:8)*samples};
    g.bindFramebuffer(g.FRAMEBUFFER,fb);
    if(mode==="ms"){
      const rb=target.rb=requireValue(g.createRenderbuffer(),"multisample buffer");
      g.bindRenderbuffer(g.RENDERBUFFER,rb);
      g.renderbufferStorageMultisample(g.RENDERBUFFER,samples,g.RGBA16F,w,h);
      g.framebufferRenderbuffer(g.FRAMEBUFFER,g.COLOR_ATTACHMENT0,g.RENDERBUFFER,rb);
    }else{
      target.texture=this.texture(size,mode==="alpha"?g.R8:mode==="depth"?g.R32F:mode==="out"?g.RGBA8:g.RGBA16F);
      g.framebufferTexture2D(g.FRAMEBUFFER,g.COLOR_ATTACHMENT0,g.TEXTURE_2D,target.texture,0);
    }
    if(g.checkFramebufferStatus(g.FRAMEBUFFER)!==g.FRAMEBUFFER_COMPLETE)throw Error("Incomplete "+mode+" framebuffer");
    return target;
  }
  release(t:Target){
    this.pool.push(t);this.poolBytes+=t.bytes;
    const g=this.gl;
    while(this.poolBytes>256*1024*1024){
      const p=this.pool.shift()!;
      this.poolBytes-=p.bytes;
      g.deleteFramebuffer(p.fb);if(p.rb)g.deleteRenderbuffer(p.rb);if(p.depth)g.deleteRenderbuffer(p.depth);if(p.texture)g.deleteTexture(p.texture);
    }
  }
  begin(t:Target,clear?:number[],blend:"over"|"sum"|"off"="off"){
    const g=this.gl;
    g.bindFramebuffer(g.FRAMEBUFFER,t.fb);
    g.viewport(0,0,...t.size);
    if(clear){g.clearColor(clear[0],clear[1],clear[2],clear[3]);g.clear(g.COLOR_BUFFER_BIT)}
    g.depthMask(false);
    if(t.clipped){g.enable(g.DEPTH_TEST);g.depthFunc(g.LESS)}else g.disable(g.DEPTH_TEST);
    if(blend==="off")g.disable(g.BLEND);
    else {g.enable(g.BLEND);g.blendFunc(g.ONE,blend==="sum"?g.ONE:g.ONE_MINUS_SRC_ALPHA)}
  }
  private resolve(ms:Target){
    if(ms.mode!=="ms")return ms;
    const g=this.gl,t=this.target(ms.size);
    g.bindFramebuffer(g.READ_FRAMEBUFFER,ms.fb);g.bindFramebuffer(g.DRAW_FRAMEBUFFER,t.fb);
    g.blitFramebuffer(0,0,...ms.size,0,0,...ms.size,g.COLOR_BUFFER_BIT,g.NEAREST);
    this.release(ms);return t;
  }
  screen(){
    this.gl.bindVertexArray(null);
    this.gl.drawArrays(this.gl.TRIANGLES,0,3);
  }
  private readonly inputs:{size:string;tex:WebGLTexture}[]=[];
  private upload(plane:PlaneInfo,raw:ArrayBuffer){
    const g=this.gl,rgba=plane.format==="rgba",high=plane.depth>8;
    const [w,h]=plane.size,[sx,sy]=plane.subsample??[1,1];
    const turn=((-plane.rotation/90)%4+4)%4;
    const size:Pair=turn%2?[h,w]:[w,h];
    if(plane.format==="alpha"||plane.format==="depth"){
      const depth=plane.format==="depth";
      if(raw.byteLength!==w*h*(depth?4:1))throw Error("Invalid "+plane.format+" plane");
      const out=this.target(size,plane.format);
      g.bindTexture(g.TEXTURE_2D,out.texture!);
      g.texSubImage2D(g.TEXTURE_2D,0,0,0,w,h,g.RED,depth?g.FLOAT:g.UNSIGNED_BYTE,depth?new Float32Array(raw):new Uint8Array(raw));
      this.images.set(plane.key,out);return;
    }
    const out=this.target(size);
    this.begin(out);
    this.use("unpack/"+high+"/"+rgba,full,unpack(high,rgba));

    let offset=0;
    for(const [i,name] of (rgba?["Y"]:["Y","U","V"]).entries()){
      g.activeTexture(g.TEXTURE0+i);
      const x=i?Math.ceil(w/sx):w,y=i?Math.ceil(h/sy):h;
      const format=rgba?(high?g.RGBA16UI:g.RGBA8):(high?g.R16UI:g.R8),size=[x,y,format].join("/");
      const old=this.inputs[i];
      if(old?.size!==size){
        if(old)g.deleteTexture(old.tex);
        this.inputs[i]={size,tex:this.texture([x,y],format)};
      }
      const tex=this.inputs[i].tex;
      g.bindTexture(g.TEXTURE_2D,tex);
      const n=x*y*(rgba?4:1),data=high?new Uint16Array(raw,offset,n):new Uint8Array(raw,offset,n);
      g.texSubImage2D(g.TEXTURE_2D,0,0,0,x,y,rgba?(high?g.RGBA_INTEGER:g.RGBA):(high?g.RED_INTEGER:g.RED),high?g.UNSIGNED_SHORT:g.UNSIGNED_BYTE,data);
      this.bind(name,i,tex);
      offset+=data.byteLength;
    }
    if(offset!==raw.byteLength)throw Error("Plane length mismatch");
    const c=plane.color,d=2**(plane.depth-8);
    g.uniform1i(this.u("rotation"),turn);
    g.uniform1i(this.u("transfer"),rgba||c?.transfer==="srgb"||c?.transfer==="iec61966-2-1"?1:c?.transfer==="linear"?0:2);
    if(c){
      const [kr,kb]=c.matrix==="bt709"?[.2126,.0722]:c.matrix==="bt2020nc"?[.2627,.0593]:[.299,.114];
      const kg=1-kr-kb;
      g.uniformMatrix3fv(this.u("yuv"),false,[1,1,1,0,-2*kb*(1-kb)/kg,2*(1-kb),2*(1-kr),-2*kr*(1-kr)/kg,0]);
      g.uniformMatrix3fv(this.u("gamut"),false,c.primaries==="bt2020"?
        [1.660491,-.124550,-.018151,-.587641,1.132900,-.100579,-.072850,-.008349,1.118730]:
        c.primaries==="smpte170m"?[.9395,.0178,-.0016,.0502,.9658,-.0044,.0103,.0164,1.006]:
        c.primaries==="bt470bg"?[1.044,0,0,-.044,1,.0118,0,0,.9882]:identity);
      g.uniform4fv(this.u("range"),c.range==="tv"?[16*d,219*d,128*d,224*d]:[0,256*d-1,128*d,256*d-1]);
      g.uniform2f(this.u("offset"),c.chroma.endsWith("left")?(sx-1)*.5/w:0,c.chroma.startsWith("top")?(sy-1)*.5/h:0);
    }
    this.screen();
    this.images.set(plane.key,out);
  }
  private uploadMesh(key:string,vertices:number,bytes:ArrayBuffer){
    const g=this.gl,vao=requireValue(g.createVertexArray(),"mesh"),buffer=requireValue(g.createBuffer(),"vertices");
    if(bytes.byteLength!==vertices*24||vertices%3)throw Error("Incomplete triangle data");
    g.bindVertexArray(vao);g.bindBuffer(g.ARRAY_BUFFER,buffer);
    g.bufferData(g.ARRAY_BUFFER,bytes,g.STATIC_DRAW);
    for(let i=0;i<2;i++){
      g.enableVertexAttribArray(i);
      g.vertexAttribPointer(i,3,g.FLOAT,false,0,vertices*12*i);
    }
    this.meshes.set(key,{vao,buffer,vertices});
  }
  private bindGate(gate?:Gate,band=gate?.band){
    this.bind("sourceRGB",4,gate?.source.texture);
    this.bind("subjectAlpha",5,gate?.matte.texture);
    this.bind("sceneZ",6,gate?.z.texture);
    if(!gate)return;
    this.gl.uniform1f(this.u("band"),band!);
    this.gl.uniformMatrix3fv(this.u("toSource"),false,gate.toSource);
  }
  private depthBuffer(dst:Target,clear:number){
    const g=this.gl;
    if(!dst.depth){
      dst.depth=requireValue(g.createRenderbuffer(),"depth buffer");
      g.bindRenderbuffer(g.RENDERBUFFER,dst.depth);
      const samples=dst.mode==="ms"?this.info.samples:0;
      g.renderbufferStorageMultisample(g.RENDERBUFFER,samples,g.DEPTH_COMPONENT24,...dst.size);
      g.framebufferRenderbuffer(g.FRAMEBUFFER,g.DEPTH_ATTACHMENT,g.RENDERBUFFER,dst.depth);
      if(g.checkFramebufferStatus(g.FRAMEBUFFER)!==g.FRAMEBUFFER_COMPLETE)throw Error("Incomplete depth buffer");
      dst.bytes+=dst.size[0]*dst.size[1]*4*Math.max(1,samples);
    }
    g.depthMask(true);g.clearDepth(clear);g.clear(g.DEPTH_BUFFER_BIT);
  }
  private draw(dst:Target,design:Pair,d:Draw,gate?:Gate,depthNear=0,tile?:Pair,sharpPass=false){
    const g=this.gl,mesh=this.meshes.get(d.mesh);
    if(!mesh)throw Error("Mesh not resident for "+d.id);
    const plate=d.plate&&this.scene(d.plate,d.plate.size,transparent);
    let tex=plate??(d.paint.image?this.images.get(d.paint.image):undefined);
    if(!tex&&d.paint.image)throw Error("Sample not resident for "+d.id);
    const capture=d.optics?.capture;
    if(capture){
      const z=this.images.get(capture.z),matte=capture.matte?this.images.get(capture.matte):undefined;
      if(!z||!tex||capture.matte&&!matte)throw Error("Missing optical surface for "+d.id);
      tex=captured(this,tex,z,matte,d.optics!);
    }
    const split=d.split&&this.images.get(d.split.key);
    if(d.split&&(!split||!tex))throw Error("Missing subject or source for "+d.id);
    const art=d.split?.behind&&this.scene({layers:d.split.behind,size:design},dst.size,transparent);
    let overlay:Target|undefined;
    const crossing=d.split?.crossing;
    if(crossing&&split&&tex){
      const z=this.images.get(crossing.depth);
      if(z?.mode!=="depth")throw Error("Missing optical depth for "+d.id);
      overlay=this.scene({layers:crossing.layers,size:design},dst.size,transparent,{
        source:tex,matte:split,z,band:crossing.band,toSource:screenToUV(d,design[0]/dst.size[0])});
    }
    this.begin(dst,undefined,(tile||sharpPass)&&opaqueDraw(d)?"off":"over");
    const lights=d.optics?.toView?d.optics.lights:[];
    this.use("ink/"+lights.length,meshVertex,ink(lights.length,irradiance));
    if(lights.length){
      g.uniformMatrix3fv(this.u("toView"),false,d.optics!.toView!);
      g.uniform4fv(this.u("lamp[0]"),lights.flatMap(l=>[...(l.pos??l.direction!),+!!l.pos]));
      g.uniform4fv(this.u("energy[0]"),lights.flatMap(l=>[...l.color.map(x=>x*l.power),l.ambient??0]));
      g.uniform2fv(this.u("falloff[0]"),lights.flatMap(l=>[l.reach,l.softness]));
    }
    const lens=d.optics?.lens;
    g.uniform1i(this.u("aperture"),+!!tile);
    g.uniform1i(this.u("sharpPass"),+sharpPass);
    if(tile||sharpPass)g.uniform3f(this.u("lens"),lens?.focus??1,lens?.gain??0,lens?.limit??0);
    const near=depthNear||(d.extrusion?nearestZ(d.matrix,d.bounds,d.extrusion)*.5:0);
    g.uniform1f(this.u("depthNear"),near);
    g.uniformMatrix3fv(this.u("normalMatrix"),false,d.normalMatrix??identity);
    g.uniformMatrix4fv(this.u("matrix"),false,d.matrix);
    g.uniform4fv(this.u("bounds"),d.paint.local??d.bounds);
    g.uniform2fv(this.u("design"),design);
    g.uniform2fv(this.u("extent"),tile??dst.size);
    g.uniform4fv(this.u("top"),d.paint.top);
    g.uniform4fv(this.u("bottom"),d.paint.bottom);
    g.uniform1f(this.u("opacity"),d.opacity);
    g.uniform1i(this.u("textured"),tex?1:0);
    g.uniform1i(this.u("screen"),d.paint.screen?1:0);
    g.uniform4fv(this.u("crop"),d.paint.uv??[0,0,1,1]);
    this.bind("src",0,tex?.texture);
    this.bind("splitPlane",1,split?.texture);
    this.bind("artwork",2,art?.texture);
    this.bind("overlay",3,overlay?.texture);
    g.uniform1i(this.u("splitMode"),art?2:split&&!overlay?1:0);
    g.uniform1i(this.u("hasOverlay"),overlay?1:0);
    g.uniform1i(this.u("gated"),gate?1:0);
    this.bindGate(gate,d.band);
    const rasterize=()=>g.drawArraysInstanced(g.TRIANGLES,0,mesh.vertices,tile?24:1);
    g.bindVertexArray(mesh.vao);
    if(near){
      g.enable(g.DEPTH_TEST);g.depthFunc(g.LEQUAL);g.depthMask(true);
      if(!depthNear&&!dst.clipped)this.depthBuffer(dst,1);
      if(d.extrusion&&!opaqueDraw(d)){
        // Resolve the nearest surface first so hidden walls never
        // contribute a second layer of opacity.
        g.colorMask(false,false,false,false);rasterize();
        g.colorMask(true,true,true,true);g.depthFunc(g.EQUAL);g.depthMask(false);
      }
    }
    rasterize();
    if(capture)this.release(tex!);
    if(plate)this.release(plate);
    if(art)this.release(art);
    if(overlay)this.release(overlay);
  }
  private pass(out:Target,op:number,a:Target,args:number[]=transparent,b?:Target,tint=white,blend:"over"|"sum"|"off"="off",seed=0,mask?:Target){
    const g=this.gl;
    this.begin(out,undefined,blend);this.use("filter",full,post);
    this.bind("a",0,a.texture);this.bind("b",1,b?.texture);
    this.bind("coverage",2,mask?.texture);
    g.uniform1i(this.u("op"),op);
    g.uniform4fv(this.u("args"),args);
    g.uniform4fv(this.u("tint"),tint);
    g.uniform1ui(this.u("seed"),(seed+Math.imul(this.index,0x9e3779b9))>>>0);
    this.screen();
  }
  private blur(a:Target,sigma:number){
    const [w,h]=a.size;
    if(sigma<=.001)return a;
    const mid=this.target(a.size),out=this.target(a.size);
    this.pass(mid,7,a,[1/w,0,sigma,0]);this.pass(out,7,mid,[0,1/h,sigma,0]);
    this.release(mid);return out;
  }
  private filter(input:Target,s:Stack,design:Pair){
    let a=input;
    const size=a.size,k=size[0]/design[0];
    for(const f of s.filters){
      let out:Target;
      if(f.op==="blur")out=this.blur(a,k*f.sigma);
      else {
        out=this.target(size);
        if(f.op==="grade")this.pass(out,3,a,[f.exposure,f.contrast,f.saturation,0]);
        if(f.op==="grain")this.pass(out,4,a,[f.rms,0,0,0],undefined,white,"off",f.seed);
        if(f.op==="transition"){
          const b=this.scene({layers:[f.b],size:design},size,transparent);
          const mask=f.keep&&this.scene({layers:[f.keep],size:design},size,transparent);
          this.pass(out,6,a,[f.progress,f.mix,mask?1:0,0],b,f.tint,"off",0,mask);
          this.release(b);
          if(mask)this.release(mask);
        }
        if(f.op==="mask"){
          const b=this.scene({layers:[f.source],size:design},size,transparent);
          this.pass(out,5,a,[+f.invert,0,0,0],b);this.release(b);
        }
        if(f.op==="glow"||f.op==="shadow"){
          const blurred=this.blur(a,k*f.sigma);
          if(f.op==="glow")this.pass(out,8,a,[f.strength,0,0,0],blurred);
          else this.pass(out,9,a,[f.offset[0]/design[0],f.offset[1]/design[1],0,0],blurred,f.color);
          if(blurred!==a)this.release(blurred);
        }
      }
      if(a!==out)this.release(a);
      a=out;
    }
    return a;
  }
  // Render actual displaced meshes into independent lens views, including
  // the depth test and the subject crossing at each shifted pixel.
  private aperture(dst:Target,design:Pair,draws:Draw[],gate?:Gate,near=0){
    let sharp:Target|undefined;
    if(draws.some(d=>radiusRange(d)[0]<1.25)){
      const ms=this.target(dst.size,"ms");
      this.begin(ms,transparent);
      if(near)this.depthBuffer(ms,1);
      for(const d of draws)this.draw(ms,design,d,gate,near,undefined,true);
      sharp=this.resolve(ms);
    }
    const tile=working(dst.size),[w,h]=tile,atlas=this.target([w*6,h*4]);
    this.begin(atlas,transparent);
    if(near)this.depthBuffer(atlas,1);
    if(gate){
      const toSource=gate.toSource.map((v,i)=>i<3?v*dst.size[0]/w:i<6?v*dst.size[1]/h:v);
      gate={...gate,toSource};
    }
    for(const d of draws)this.draw(atlas,design,d,gate,near,tile);
    const integrated=this.target(tile);
    this.begin(integrated);this.use("meshDisk",full,integrateMesh);
    this.bind("views",0,atlas.texture);this.screen();this.release(atlas);
    this.pass(dst,sharp?10:0,integrated,[1,0,0,0],sharp,white,"over");
    if(sharp)this.release(sharp);
    this.release(integrated);
  }
  private paint(dst:Target,design:Pair,layer:Layer,gate?:Gate,depthNear=0){
    if(!depthNear){
      if(layer.op==="draw"&&defocused(layer))return this.aperture(dst,design,[layer],gate);
      if(layer.op==="stack"&&layer.depthNear){
        const draws=layer.layers as Draw[];
        if(draws.some(defocused))return this.aperture(dst,design,draws,gate,layer.depthNear);
      }
    }
    if(layer.op==="draw"){this.draw(dst,design,layer,gate,depthNear);return}
    if(layer.op==="clip"){
      // Rasterize the split at MSAA sample positions. Depth is 1 inside and
      // 0 outside. Meshes and filtered composites both draw at depth 0.5.
      const g=this.gl;
      this.begin(dst);this.use("clip",clipVertex,depthOnly);
      this.depthBuffer(dst,0);
      this.clipBuffer??=requireValue(g.createBuffer(),"clip vertices");
      g.bindVertexArray(null);g.bindBuffer(g.ARRAY_BUFFER,this.clipBuffer);
      g.bufferData(g.ARRAY_BUFFER,new Float32Array(layer.polygon.flat()),g.STREAM_DRAW);
      g.enableVertexAttribArray(0);g.vertexAttribPointer(0,2,g.FLOAT,false,0,0);
      g.depthMask(true);g.enable(g.DEPTH_TEST);g.depthFunc(g.ALWAYS);
      g.colorMask(false,false,false,false);
      g.drawArrays(g.TRIANGLE_FAN,0,layer.polygon.length);
      g.colorMask(true,true,true,true);g.disableVertexAttribArray(0);
      dst.clipped=true;
      this.paint(dst,design,layer.layer,gate);
      dst.clipped=false;
      return;
    }
    if(!layer.filters.length&&layer.opacity===1){
      if(layer.depthNear){this.begin(dst);this.depthBuffer(dst,1)}
      for(const child of layer.layers)this.paint(dst,design,child,gate,layer.depthNear??depthNear);
      return;
    }
    // Opacity applies after sorting. Filtered, coplanar surfaces must instead
    // be filtered before occlusion so grade and blur do not change the person.
    const first=gate&&layer.filters.length?firstPlane(layer):undefined;
    const filtered=first?.extrusion?undefined:first;
    const isolated=this.scene({size:design,layers:layer.layers},dst.size,transparent,filtered?undefined:gate);
    const t=this.filter(isolated,layer,design);
    if(filtered&&gate){
      const g=this.gl,q=inv3(plane(filtered.matrix));
      this.begin(dst,undefined,"over");this.use("filteredCrossing",full,filteredCrossing);
      this.bind("a",0,t.texture);this.bindGate(gate,filtered.band);
      g.uniform1f(this.u("opacity"),layer.opacity);
      g.uniform3f(this.u("inverseZ"),q[6]*design[0],q[7]*design[1],q[8]);
      this.screen();
    }else this.pass(dst,0,t,[layer.opacity,0,0,0],undefined,white,"over");
    this.release(t);
  }
  private scene(scene:Scene,size:Pair,bg:number[],gate?:Gate){
    const ms=this.target(size,"ms");
    this.begin(ms,bg);
    for(const l of scene.layers)this.paint(ms,scene.size,l,gate);
    return this.resolve(ms);
  }
  private frame(plan:FramePlan,transfer:OutputFormat){
    this.index=plan.index;
    const sum=plan.exposures.length>1?this.target(plan.size):undefined;
    if(sum)this.begin(sum,transparent);
    let pic:Target|undefined;
    for(const sample of plan.exposures){
      const scene=this.scene(sample,plan.size,plan.background);
      if(sum){this.pass(sum,0,scene,[sample.weight,0,0,0],undefined,white,"sum");this.release(scene)}
      else pic=scene;
    }
    const out=this.target(plan.size,"out"),input=requireValue(pic??sum??null,"exposure");
    this.pass(out,transfer==="srgb"?1:2,input);
    this.release(input);
    return transfer==="yuv420p"?pack420(this,out):out;
  }
  // GL commands stay ordered, but waiting for one transfer must not block
  // submission of the next frame. The executor limits outstanding packets.
  private async read(plan:FramePlan,size:Pair,timing:Record<string,number>){
    const g=this.gl,start=performance.now();
    const length=size[0]*size[1]*4;
    const slot=this.readbacks.pop()??{buffer:requireValue(g.createBuffer(),"pixel buffer"),bytes:new Uint8Array(0)};
    g.bindBuffer(g.PIXEL_PACK_BUFFER,slot.buffer);
    if(slot.bytes.length!==length+4){
      slot.bytes=new Uint8Array(length+4); // reserve four bytes for the serial
      g.bufferData(g.PIXEL_PACK_BUFFER,length,g.STREAM_READ);
    }
    g.readPixels(0,0,...size,g.RGBA,g.UNSIGNED_BYTE,0);
    g.bindBuffer(g.PIXEL_PACK_BUFFER,null);
    const fence=requireValue(g.fenceSync(g.SYNC_GPU_COMMANDS_COMPLETE,0),"read fence");
    g.flush();
    const queued=performance.now();
    try{
      for(;;){
        // WebGL fences cannot signal in the task that created them.
        await new Promise<void>(resolve=>setTimeout(resolve,0));
        const state=g.clientWaitSync(fence,0,0);
        if(state===g.WAIT_FAILED)throw Error("GPU readback failed");
        if(state!==g.TIMEOUT_EXPIRED)break;
      }
      const ready=performance.now();
      g.bindBuffer(g.PIXEL_PACK_BUFFER,slot.buffer);
      g.getBufferSubData(g.PIXEL_PACK_BUFFER,0,slot.bytes,4);
      g.bindBuffer(g.PIXEL_PACK_BUFFER,null);
      this.check("frame "+plan.index);
      timing.fence=ready-queued;
      timing.read=queued-start+performance.now()-ready;
      this.readbacks.push(slot);
      return size[0]===plan.size[0]?slot.bytes:slot.bytes.subarray(0,4+plan.size[0]*plan.size[1]*3/2);
    }finally{g.deleteSync(fence)}
  }
  private uploads={upload:0,yuv:0};
  run(msg:GpuCommand,raw?:ArrayBuffer){
    if(msg.op==="mesh")this.uploadMesh(msg.key,msg.vertices,raw!);
    if(msg.op==="source"){
      const start=performance.now();
      this.upload(msg.plane,raw!);
      this.uploads[msg.plane.format==="alpha"||msg.plane.format==="depth"?"upload":"yuv"]+=performance.now()-start;
    }
    if(msg.op==="frame"){
      const start=performance.now();
      const out=this.frame(msg.plan,msg.transfer);
      const timing={...this.uploads,draw:performance.now()-start};
      this.uploads={upload:0,yuv:0};
      const packet=this.read(msg.plan,out.size,timing);
      this.release(out);
      return {packet,timing};
    }
    if(msg.op==="release"){
      for(const key of msg.sources){const t=this.images.get(key);if(t){this.release(t);this.images.delete(key)}}
      for(const key of msg.meshes){
        const m=this.meshes.get(key);if(!m)continue;
        this.gl.deleteVertexArray(m.vao);this.gl.deleteBuffer(m.buffer);this.meshes.delete(key);
      }
    }
  }
}

// A private connection per captured device. Browser timings never choose a project instant.
const socket=new WebSocket(location.origin.replace("http","ws")+location.pathname);
socket.binaryType="arraybuffer";
let pending:GpuCommand|undefined;
let device:Device;
let send=0;
const report=(e:unknown)=>socket.send(JSON.stringify({error:e instanceof Error?e.message:String(e)}));
socket.onopen=()=>{try{device=new Device();socket.send(JSON.stringify(device.info))}catch(e){report(e)}};

socket.onmessage=({data})=>{
  try{
    const cmd=pending??JSON.parse(data) as GpuCommand;
    if(!pending&&(cmd.op==="source"||cmd.op==="mesh")){pending=cmd;return}
    const bytes:ArrayBuffer|undefined=pending?data:undefined;
    pending=undefined;
    const out=device.run(cmd,bytes);
    if(cmd.op==="frame"&&out)out.packet.then(packet=>{
      new DataView(packet.buffer).setUint32(0,cmd.serial);
      if(cmd.profile)socket.send(JSON.stringify({timing:{...out.timing,send}}));
      const start=performance.now();
      socket.send(packet);
      send=performance.now()-start;
    }).catch(report);
  }catch(error){report(error)}
};
