import {type GraphMutation,previewDraft,expand,layout} from "../direct.js";
import {type Node,nodeSchema,id,checked,checkedNode} from "../graph.js";
import {Session} from "../evaluation.js";
import {type Project} from "../project.js";
import {select} from "../ink/index.js";
import {fail,CueError,type SourceSpan} from "../errors.js";
import {value} from "../clock.js";
import {geometryCall} from "../measure-geometry.js";
import {parse,type Expr,type Binding,type Statement} from "./syntax.js";
import {argumentsOf,cuePath,evaluate,located,plain,property,Ref,Difference,Quantity,type Call,type Context,type Dict} from "./values.js";

type Input=NonNullable<GraphMutation["add"]>[number];
// Positional argument order belongs to the language. The graph schema owns
// optional fields, validation and defaults for every stored constructor.
const calls:Record<string,[Node["type"],string]>={
  footage:["video","asset src at rate map audio show fit"],
  "compose.text":["text","text font size width tracking leading align features extrusion spans"],
  "compose.shape":["shape","geometry size width trim radius"],
  "compose.image":["image","asset width size fit radius"],
  "compose.video":["compose.video","clip width size fit radius"],
  group:["group","mode parent camera pos size at until width over"],camera:["camera","focal pos scene shutter"],
  sound:["audio","asset at src sync gain pan duck reduction fade"],
  event:["event","at peak release"],motion:["motion","path at keys ease mode offset stagger"],
  drive:["motion","path keys ease mode offset stagger"],collection:["collection","items defaults"],
  distribute_collection:["distribute_collection","items rule"],
  transition:["transition","a b at until keep expand tint mix"],
  isolate_subject:["matte","clip seed ref"],track_person:["track","clip part seed ref subject"],
  track_point:["track","clip seed ref"],track_surface:["track","clip corners ref mode"],
  reconstruct:["reconstruct","clip ref subject mode motion"],
  world_light:["world_light","scene target space pos direction color power reach softness shadows"],
  depth_blur:["depth_blur","target scene camera focus gain limit"],
  field:["field","items expression"],property_relationship:["property_relationship","path expression mode"]
};
const attachments:Record<string,string>={
  behind:"target subject view",follow:"target track ref offset scene axes view",pin:"target surface view",
  camera_lock:"clip track anchor strength zoom",depth_occlusion:"target subject scene band view"
};
const effects:Record<string,string>={grade:"exposure contrast saturation",grain:"rms seed",mask:"source invert",shadow:"offset blur color"};
const lengths=new Set("width height size position pos pivot radius extrusion weight blur spread focal expand limit reach softness focus z band rx ry rz step start center cell anchor".split(" "));
const angles=new Set("turn rotation yaw tilt phase sweep shutter".split(" "));
const times=new Set("at until peak release stagger ref src map fade sync".split(" "));

function checkUnit(x:unknown,key:string,type?:string){
  if(key==="keys")return;
  if(Array.isArray(x)){
    const units=new Set(x.flatMap(v=>v instanceof Quantity&&v.unit?[v.unit]:[]));
    if(units.size>1)fail("unit_mismatch","Vector components must use a common basis.");
    for(const a of x)checkUnit(a,key,type);
    return;
  }
  if(x&&typeof x==="object"&&"each" in x){for(const v of Object.values(x.each as Dict))checkUnit(v,key,type);return}
  if(!(x instanceof Quantity))return;
  const unit=x.unit;
  const expected=times.has(key)||key==="offset"&&type==="motion"?"s":
    angles.has(key)?"deg":lengths.has(key)||key==="offset"?"length":key==="gain"&&type==="depth_blur"?"px":"";
  if(unit!==expected&&!(expected==="length"&&["","px","u","m"].includes(unit))&&!(expected==="deg"&&!unit))
    fail("unit_mismatch","Wrong unit for "+key+".",{required:expected||"unitless",observed:unit||"unitless"});
}
function keys(input:unknown,target:string,type?:string){
  if(!Array.isArray(input))fail("key_invalid","Supply a list of (time, value) pairs.");
  return input.map((k,i)=>{
    if(!Array.isArray(k)||k.length!==2)fail("key_invalid","Expected a (time, value) pair.",{observed:i});
    const [time,v]=k,field=target.replace(/\.[xyz]$/,"").split(".").at(-1)!;
    checkUnit(time,"at");
    checkUnit(v,field,type);
    const when=time instanceof Difference?{at:time.at,from:time.from}:{at:plain(time)};
    return {id:"k"+i,...when,value:plain(v)};
  });
}
function pathOf(x:unknown):string{
  if(!(x instanceof Ref))fail("path_invalid","Expected an object or property path.");
  return x.path;
}

export class Compiler {
  readonly mutation:GraphMutation={};
  readonly local=new Set<string>();
  private readonly spans=new Map<string,SourceSpan>();
  private readonly known:Project;
  private readonly names=new Map<string,unknown>();
  private readonly add:Input[]=[];
  private expanded=0;
  private readonly ctx:Context;
  private readonly tools=new Map<string,Record<string,string>>();
  constructor(private dir:string,private base:Project,private params?:Record<string,string>){
    this.known={...base,nodes:{...base.nodes},aliases:{...base.aliases}};
    this.ctx={
      fps:base.format.fps,
      lookup:name=>{
        if(this.names.has(name))return this.names.get(name);
        if(Object.hasOwn(params??{},name))return new Ref("$"+name);
        if(!params&&(Object.hasOwn(base.nodes,name)||Object.hasOwn(this.known.aliases!,name)))return new Ref(name);
        fail("unknown_name","Unknown Cue name.",{observed:name});
      },
      resolve:t=>this.preview().time(t),
      geometry:(name,args)=>{
        // An explicitly placed root ink box has no clock, parent or
        // distribution dependencies. Measure just its authored geometry,
        // using the same schema and geometry code as a projected query.
        const ref=args[0],n=typeof ref==="string"?this.known.nodes[ref]:undefined;
        if(name==="box"&&args.length===1&&n&&!this.base.nodes[n.id]&&
           (n.type==="text"||n.type==="shape"&&typeof n.geometry==="string"&&!n.geometry.endsWith(".outline"))&&n.position&&!n.parent){
          if(!this.localBoxes.has(n)){
            const node=checkedNode(n,n.id);
            const project={...base,nodes:{[n.id]:node},order:[n.id],parts:{}};
            const frame=new Session(dir,project).at(base.format.range[0]);
            this.localBoxes.set(n,geometryCall(frame,name,args));
          }
          return this.localBoxes.get(n);
        }
        const session=this.preview();
        const read=()=>geometryCall(session.at(base.format.range[0]),name,args);
        return name==="box"?session.cached("box/"+JSON.stringify(args),read):read();
      }
    };
  }
  // Reads in one transaction see the base plus preceding declarations. Patches
  // are simultaneous. Never apply them speculatively in source order.
  private readonly localBoxes=new WeakMap<Node,unknown>();
  private draft?:{count:number;append:ReturnType<typeof previewDraft>;session:Session};
  private preview(){
    const d=this.draft;
    if(d?.count===this.add.length)return d.session;
    const append=d?.append??previewDraft(this.base);
    const p=this.add.length?append(this.add.slice(d?.count??0)):this.base;
    const session=new Session(this.dir,p);
    this.draft={count:this.add.length,append,session};
    return session;
  }
  private path(raw:string){
    const [root,local]=raw.split("."),use=this.known.nodes[root];
    if(use?.type==="use"&&local&&!this.base.nodes[root]&&!Object.hasOwn(use.args,local)){
      const p=this.preview().p;
      Object.assign(this.known.nodes,p.nodes);
      this.known.origins=p.origins;
    }
    return cuePath(this.known,raw);
  }
  private get(x:Expr){
    const v=evaluate(x,this.ctx);
    return v instanceof Ref?new Ref(this.path(v.path)):v;
  }
  // Print a restricted arithmetic tree into the existing bounded field VM.
  // Text parameters are never spliced into programs by the tool binder.
  private program(x:Expr):string{
    switch(x.kind){
      case "binary":return "("+this.program(x.left)+x.op+this.program(x.right)+")";
      case "unary":return x.op+this.program(x.value);
      case "list":return "["+x.items.map(v=>this.program(v)).join(",")+"]";
      case "call":{
        if(x.args.some(a=>a.name))fail("expression_invalid","Math functions take positional arguments.",{span:x.span});
        return x.name+"("+x.args.map(a=>this.program(a.value)).join(",")+")";
      }
      case "name":if(["p","i","n","t","key","pi"].includes(x.name))return x.name;break;
      case "select":if(x.base.kind==="name"&&x.base.name==="p")return "p."+x.key;break;
    }
    const v=this.get(x);
    if(v instanceof Quantity)return String(v.unit==="s"?value(v.q):plain(v));
    if(v instanceof Ref)return v.path;
    if(typeof v==="string"&&x.kind==="literal")return v;
    fail("expression_invalid","Use a number or graph property.",{span:x.span});
  }
  private emit(n:Input,span:SourceSpan){
    if(this.add.length>=2048)fail("cue_limit","Too many bindings.",{span});
    this.add.push(n);
    this.mutation.add=this.add;
    this.spans.set(n.id,span);
    if(n.type!=="add_tool"){
      const list=n.type==="use"?[n]:expand(n);
      this.expanded+=list.length;
      if(this.expanded>2048)fail("cue_limit","More than 2048 expanded nodes.",{span});
      for(const raw of list)this.known.nodes[String(raw.id)]=raw as Node;
      this.names.set(n.id,new Ref((this.params?"@":"")+n.id));
    }
  }
  private alias(name:string,path:string){
    (this.mutation.aliases??={})[name]=path;
    this.known.aliases![name]=path;
    this.names.set(name,new Ref(name));
  }
  private set(path:string,v:unknown,span:SourceSpan){
    this.spans.set(path,span);
    (this.mutation.set??=[]).push({path,value:v});
  }
  // A speaker belongs to an occurrence. All consumers share the same
  // editable evidence, including explicitly declared subject selections.
  private evidence(clip:string,kind:"matte"|"scene"|"face",span:SourceSpan):string {
    if(this.known.nodes[clip]?.type!=="video")fail("video_required","Choose a footage occurrence.",{node:clip,span});
    const subject=kind==="scene"?this.evidence(clip,"matte",span):undefined;
    const candidates=Object.values(this.known.nodes).filter(n=>
      kind==="scene"?n.type==="reconstruct"&&n.clip===clip&&n.subject===subject:
      kind==="matte"?n.type==="matte"&&n.clip===clip:
      n.type==="track"&&n.clip===clip&&["head","face"].includes(n.part));
    if(candidates.length>1)fail("subject_ambiguous","Name an explicit matte, scene or face track.",{node:clip,span,observed:candidates.map(n=>n.id)});
    const id=candidates[0]?.id??clip+"_"+kind;
    if(!candidates.length){
      const matte=kind==="face"?Object.values(this.known.nodes).find(n=>n.type==="matte"&&n.clip===clip):undefined;
      this.emit(kind==="matte"?{id,type:"matte",clip}:
        kind==="scene"?{id,type:"reconstruct",clip,subject}:
        {id,type:"track",clip,part:"face",...matte?.type==="matte"?{seed:matte.seed,ref:matte.ref}:{}},span);
    }
    this.local.add(id);
    return id;
  }
  private speaker(value:unknown){
    if(typeof value==="string"&&value.endsWith(".speaker"))return value.slice(0,-8);
  }
  private focusValue(x:unknown,scene:unknown,span:SourceSpan){
    if(typeof x!=="string"||!/^[\w-]+\.(speaker|background)$/.test(x))return x;
    const [clip,surface]=x.split("."),view=this.known.nodes[String(scene)];
    if(view?.type!=="reconstruct"||view.clip!==clip)
      fail("basis_mismatch","Choose a focus in this lens's footage.",{node:clip,span});
    this.local.add(view.id);
    return surface==="speaker"?{track:this.evidence(clip,"face",span)}:{background:view.id};
  }
  private intent(n:Input,span:SourceSpan){
    const speaker=this.speaker(n.behind);
    if(speaker){
      n.behind=this.evidence(speaker,"matte",span);
      n.at??=speaker+".start";n.until??=speaker+".end";
    }
    if(n.type==="distribute_collection"&&n.rule==="orbit"){
      const clip=this.speaker(n.center);
      if(!clip)return;
      const items=this.known.nodes[String(n.items)];
      if(items?.type!=="collection")fail("collection_required","Choose a collection of cards.",{node:n.id,span});
      const scene=this.evidence(clip,"scene",span),subject=this.evidence(clip,"matte",span);
      const track=this.evidence(clip,"face",span),parent=n.id+"_stage";
      this.emit({id:parent,type:"group",mode:"unbound",at:clip+".start",until:clip+".end",
        at_depth:{track,scene},depth_occlusion:{scene,subject,band:.035}},span);
      this.set(items.id+".defaults.parent",parent,span);
      n.center=[0,0,0];n.facing??="camera";n.rx??=.21;n.ry??=.07;n.rz??=.28;
    }
    if(n.type==="world_light"||n.type==="depth_blur"){
      if(n.type==="world_light"&&this.known.nodes[String(n.scene)]?.type==="video"){
        n.target??=n.scene;
        n.scene=this.evidence(String(n.scene),"scene",span);
      }
      if(!n.scene&&!n.camera&&this.known.nodes[String(n.target)]?.type==="video")
        n.scene=this.evidence(String(n.target),"scene",span);
      if(n.type==="world_light"){
        if(n.direction==="left"||n.direction==="right")n.direction=[n.direction==="left"?-1:1,-.4,-.8];
      }else{
        n.focus=this.focusValue(n.focus,n.scene,span);
        const design=Math.max(...this.base.format.size);
        n.gain??=design/40;n.limit??=design/60;
      }
    }
    if(n.type==="motion"&&typeof n.target==="string"&&n.target.endsWith(".focus")){
      const lens=this.known.nodes[n.target.split(".")[0]];
      if(lens?.type==="depth_blur")for(const k of n.keys as Dict[])k.value=this.focusValue(k.value,lens.scene,span);
    }
  }
  private attach(id:string,call:Call){
    let spec=attachments[call.name],field=call.name==="camera_lock"?"lock":call.name;
    if(call.name==="effects"){
      const kind=call.args.find(a=>a.name==="kind")??call.args[1];
      const key=kind&&this.get(kind.value);
      if(typeof key!=="string"||!Object.hasOwn(effects,key))fail("effect_invalid","Choose a shipped effect.",{observed:key});
      spec="target kind "+effects[key];field=key;
    }
    const args=argumentsOf(call,spec);
    const data:Dict=Object.fromEntries(Object.entries(args).map(([k,a])=>located(a.span,()=>{
      const v=this.get(a.value),data=plain(v);
      checkUnit(v,k,call.name);
      return [k,data];
    })));
    const {target,clip,kind,...rest}=data,owner=target??clip;
    const speaker=this.speaker(rest.subject);
    if(field==="behind"&&speaker)rest.subject=this.evidence(speaker,"matte",call.span);
    if(typeof owner!=="string")fail("missing_argument","Name the attachment target.");
    const values:Dict={};
    if(["behind","depth_occlusion"].includes(field)&&rest.view){values.view=rest.view;delete rest.view}
    if(field==="pin"){rest.track=rest.surface;delete rest.surface}
    if(field==="grain"&&rest.seed!=null)values.grainSeed=rest.seed;
    values[field]=field==="behind"?rest.subject:field==="grain"?rest.rms:rest;
    const local=this.add.find(n=>n.id===owner.replace(/^@/,""));
    for(const [k,v] of Object.entries(values)){
      if(v===undefined)fail("missing_argument","Incomplete attachment.",{node:id});
      if(local){
        if(Object.hasOwn(local,k))fail("write_conflict","This attachment already has an owner.",{node:id});
        local[k]=v;
        this.localBoxes.delete(local as Node);
        // An attachment rewrites a declaration the preview may already hold.
        if(this.draft&&this.add.indexOf(local)<this.draft.count)this.draft=undefined;
      }else this.set(owner+"."+k,v,call.span);
    }
    if(this.params&&!local)fail("tool_local","Attach to a picture created inside the tool.",{node:id});
    if(this.params)this.names.set(id,new Ref(owner+"."+field));
    else this.alias(id,owner+"."+field);
  }
  private checkParameter(v:unknown,type:string){
    if(v instanceof Quantity&&["px","u","m","deg","number","scalar","time"].includes(type)){
      const unit=type==="time"?"s":["scalar","number"].includes(type)?"":type;
      if(v.unit!==unit)fail("unit_mismatch","Wrong tool parameter unit.",{required:unit,observed:v.unit});
    }
  }
  private use(id:string,call:Call){
    const ref=call.args.find(a=>a.name==="tool")??call.args[0];
    if(ref?.value.kind!=="name"||!ref.value.name.includes("@"))fail("tool_missing","Use a pinned name@version.");
    const tool=ref.value.name,params=this.tools.get(tool)??this.base.tools?.[tool]?.params;
    if(!params)fail("tool_missing","Define this tool first.",{observed:tool});
    const {tool:_,...args}=argumentsOf(call,"tool",Object.keys(params));
    const values=Object.fromEntries(Object.entries(args).map(([k,a])=>{
      const v=this.get(a.value);
      located(a.span,()=>this.checkParameter(v,params[k]));
      return [k,plain(v)];
    }));
    this.emit({id,type:"use",tool,args:values},call.span);
  }
  private selection(path:string){
    const match=/^(\w+)\.(word|char|glyph)(?:s|\[(\d+):(\d+)\])(\..*)?$/.exec(path);
    if(!match)return [path];
    const [,name,part,a,b,tail=""]=match;
    const text=this.known.nodes[name];
    if(text?.type!=="text")fail("text_required","Select words, chars or glyphs on text.");
    const shaped=layout(this.known,text),kind=part as "word"|"char"|"glyph";
    const start=Number(a??0),end=Number(b??shaped[kind==="word"?"words":kind==="glyph"?"glyphs":"chars"].length);
    if(start>=end||end-start>2048)fail("selector_range","Use a nonempty slice of up to 2048 parts.");
    const paths:string[]=[];
    for(let i=start;i<end;i++)if(select(shaped,kind,i).outline.contours.length)paths.push(name+"."+part+"["+i+"]"+tail);
    if(!paths.length)fail("ink_empty","No ink in selection.");
    return paths;
  }
  private node(id:string,call:Call,event?:string){
    const [type,signature]=calls[call.name];
    const schema=nodeSchema.options.find(s=>s.shape.type.value===type)!;
    const extra=Object.keys(schema.shape).filter(k=>!["type","id","targets"].includes(k));
    if("position" in schema.shape)extra.push("pos","turn");
    if("glow" in schema.shape)extra.push("spread");
    if(type==="track")extra.splice(0,extra.length,...call.name==="track_person"?["mirrored"]:[]);
    const args=argumentsOf(call,signature,extra);
    const n:Input={id,type};
    for(const [key,a] of Object.entries(args))located(a.span,()=>{
      const k=key==="path"&&(type==="motion"||type==="property_relationship")?"target":property(key,type);
      if(Object.hasOwn(n,k))fail("duplicate_argument","Duplicate constructor input.",{observed:key});
      this.spans.set(id+"."+k,a.span);
      if(k==="expression"){n[k]=this.program(a.value);return}
      const v=this.get(a.value);
      n[k]=k==="keys"?v:plain(v);
      checkUnit(v,k,type);
    });
    if(call.name==="track_point")n.part="point";
    if(call.name==="track_surface"){
      if(n.mode!==undefined&&n.mode!=="plane")fail("mode_invalid","Only planar surfaces are supported.");
      n.part="plane";delete n.mode;
    }
    if(call.name==="track_person"&&n.subject){
      const m=this.known.nodes[String(n.subject)];
      if(m?.type!=="matte"||m.clip!==n.clip)fail("matte_required","Choose a subject on this occurrence.");
      if(m.seed)n.seed??=m.seed;
      if(m.ref)n.ref??=m.ref;
      delete n.subject;
    }
    if(type==="camera"&&n.scene){
      if(Object.keys(n).length!==3||this.known.nodes[String(n.scene)]?.type!=="reconstruct")
        fail("camera_conflict","A scene camera gets its lens and pose from the reconstruction.");
      this.alias(id,String(n.scene));return;
    }
    if(type==="group"&&n.over){
      const scene=this.known.nodes[String(n.camera)];
      if(scene?.type!=="reconstruct"||scene.clip!==n.over)fail("basis_mismatch","The camera must reconstruct the named occurrence.");
      delete n.over;
    }
    if((type==="world_light"||type==="depth_blur")&&n.camera&&!n.scene&&this.known.nodes[String(n.camera)]?.type==="reconstruct"){
      n.scene=n.camera;delete n.camera;
    }
    if(type==="collection"&&n.items){
      n.slots=Object.entries(n.items).map(([key,ref])=>({key,ref}));delete n.items;
    }
    if(type==="motion"){
      if(call.name==="drive"){
        if(!event||n.at||n.event)fail("event_required","Drive inside couple using its event.");
        n.event=event;
      }
      if(typeof n.target!=="string")fail("path_invalid","Name a channel target.");
      const targets=this.selection(n.target);
      if(targets[0]!==n.target){n.target=targets[0];n.targets=targets}
      n.keys=keys(n.keys,String(n.target),this.known.nodes[String(n.target).split(".")[0]]?.type);
    }
    if(type!=="camera"&&n.position&&typeof n.position==="object"&&"each" in n.position){
      const entries=Object.entries(n.position.each as Dict);
      if(entries.length&&entries.every(([,v])=>Array.isArray(v)&&v.length===3)){
        if(n.z!==undefined)fail("duplicate_argument","Position already supplies z.");
        n.z={each:Object.fromEntries(entries.map(([k,v])=>[k,(v as number[])[2]]))};
        n.position={each:Object.fromEntries(entries.map(([k,v])=>[k,(v as number[]).slice(0,2)]))};
      }
    }
    if(n.position&&typeof n.position==="object"&&"track" in n.position){
      n.at_depth=n.position;delete n.position;
    }
    if(Array.isArray(n.position)&&n.position.length===3&&type!=="camera"){
      n.position=n.position.slice();
      if(n.z!==undefined)fail("duplicate_argument","Position already supplies z.");
      n.z=(n.position as unknown[]).pop();
    }
    if(n.glow!==undefined&&typeof n.glow!=="object"||n.spread!==undefined){
      n.glow={strength:n.glow??0,spread:n.spread??24};delete n.spread;
    }
    for(const k of ["focus","anchor"])if(n[k]&&typeof n[k]==="object"&&"track" in n[k]){
      if((n[k] as Dict).scene!==n.scene)fail("basis_mismatch","Lift the anchor in this scene.");
      n[k]=n[k].track;
    }
    this.intent(n,call.span);
    this.emit(n,call.span);
  }
  private bind({name,value:x,span}:Binding,event?:string){
    located(span,()=>{
      checked(id,name,"invalid_name");
      if(!this.params&&(this.base.nodes[name]||this.base.aliases?.[name]))fail("duplicate_id","Name already in use.",{node:name});
      if(x.kind==="call"){
        if(x.name==="use")return this.use(name,x);
        if(Object.hasOwn(calls,x.name))return this.node(name,x,event);
        if(x.name==="effects"||Object.hasOwn(attachments,x.name))return this.attach(name,x);
      }
      this.names.set(name,evaluate(x,this.ctx));
    });
  }
  private change(statement:Extract<Statement,{kind:"change"}>){
    const {path,value:x,span}=statement,raw=pathOf(evaluate(path,this.ctx));
    let target=this.path(raw);
    const directive=x.kind==="call"&&["remove","inherit"].includes(x.name)?x:undefined;
    if(directive?.args.length)fail("unknown_argument","Patch directives take no arguments.");
    if(directive?.name==="remove"&&this.known.aliases![raw]){
      (this.mutation.aliases??={})[raw]=null;
      if(target.includes("."))this.set(target,null,span);
      return;
    }
    const [owner,...parts]=target.split("."),node=this.known.nodes[owner];
    const key=parts.at(-1)??"";
    if(directive){
      this.spans.set(target,path.span);
      (this.mutation[directive.name==="remove"?"remove":"unset"]??=[]).push(...this.selection(target));
      return;
    }
    const v=this.get(x);
    if(node?.type==="use"){
      const params=this.tools.get(node.tool)??this.base.tools?.[node.tool]?.params;
      if(params)located(x.span,()=>this.checkParameter(v,params[key]));
    }
    const field=/^[xyz]$/.test(key)&&parts.length>1?parts.at(-2)!:key;
    let data=key==="keys"&&node?.type==="motion"?keys(v,node.target,this.known.nodes[node.target.split(".")[0]]?.type):located(x.span,()=>plain(v));
    const speaker=this.speaker(data);
    if(key==="behind"&&speaker)data=this.evidence(speaker,"matte",x.span);
    if(node?.type==="world_light"&&key==="direction"&&(data==="left"||data==="right"))data=[data==="left"?-1:1,-.4,-.8];
    if(node?.type==="depth_blur"&&key==="focus")data=this.focusValue(data,node.scene,x.span);
    if(node?.type==="motion"&&node.target.endsWith(".focus")){
      const lens=this.known.nodes[node.target.split(".")[0]];
      if(lens?.type==="depth_blur"){
        if(key==="value")data=this.focusValue(data,lens.scene,x.span);
        if(key==="keys")for(const k of data as Dict[])k.value=this.focusValue(k.value,lens.scene,x.span);
      }
    }
    if(node?.type==="motion"&&target.includes(".keys[")&&field==="value"){
      const property=node.target.replace(/\.[xyz]$/,"").split(".").at(-1)!;
      located(x.span,()=>checkUnit(v,property,this.known.nodes[node.target.split(".")[0]]?.type));
    }else if(node?.type!=="use")located(x.span,()=>checkUnit(v,field,node?.type));
    const part=/^(word|char|glyph)\[(\d+)\]$/.exec(key);
    if(node?.type==="text"&&part&&typeof data==="string"){
      const shaped=layout(this.known,node),kind=part[1] as "word"|"char"|"glyph";
      const [a,b]=select(shaped,kind,+part[2]).range;
      const text=(i:number,j?:number)=>shaped.chars.slice(i,j).map(ch=>ch.text).join("");
      data=text(0,a)+data+text(b);
      target=owner+".text";
    }
    if(!parts.length&&typeof data==="string"&&node?.type==="text")target+=".text";
    if(/\.position\.[xyz]$/.test(target))target=target.slice(0,-2)+"["+"xyz".indexOf(key)+"]";
    if(Array.isArray(data)&&key==="position"&&data.length===3&&node?.type!=="camera"){
      this.set(owner+".z",data[2],span);
      data=data.slice(0,2);
    }
    for(const name of this.selection(target))this.set(name,data,path.span);
  }
  private tool(s:Extract<Statement,{kind:"tool"}>){
    const compiler=new Compiler(this.dir,this.base,s.params);
    for(const [name,params] of this.tools)compiler.tools.set(name,params);
    const types=Object.fromEntries(Object.entries(s.params).map(([k,v])=>[k,v.toLowerCase()]));
    const params=Object.fromEntries(Object.entries(types).map(([k,v])=>[k,v==="scalar"?"number":v]));
    const name=s.name+"@"+s.version;
    compiler.tools.set(name,types);
    for(const b of s.body)compiler.bind(b);
    this.tools.set(name,types);
    this.emit({id:s.name,type:"add_tool",version:s.version,params,body:compiler.add},s.span);
  }
  compile(source:string){
    for(const s of parse(source))located(s.span,()=>{
      this.spans.set("",s.span);
      switch(s.kind){
        case "bind":return this.bind(s);
        case "change":return this.change(s);
        case "tool":return this.tool(s);
        case "couple":{
          const event=pathOf(this.get(s.event));
          for(const b of s.body)this.bind(b,event);
        }
      }
    });
    if(this.mutation.set?.length)this.mutation.maskedBase=true;
    return this.mutation;
  }
  annotate(err:unknown){
    if(!(err instanceof CueError))return;
    const d=err.diagnostic,owner=d.node?.split(/__|@/)[0];
    const key=d.address??owner??"";
    d.span=this.spans.get(key)??this.spans.get(owner??key.split(".")[0])??this.spans.get("")??d.span;
  }
}
