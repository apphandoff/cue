import {splitComponent} from "./relationships.js";
import {checkOptic} from "./optical.js";
import {cmp,min,max,frame,intersect,tick} from "./clock.js";
import type {Pair} from "./media/index.js";
import {getNode,links,controls,address} from "./direct.js";
import {endpoint} from "./anchors.js";
import {evidence,mediaNode,visible,optical,type Node} from "./graph.js";
import {CueError,fail,type Diagnostic} from "./errors.js";
import {type Session} from "./evaluation.js";
import {identity} from "./observations.js";
import {cameraID,fit,outline} from "./geometry.js";
import {layout as mediaLayout} from "./media/decode.js";
import {Picture} from "./picture.js";

const FILTER_WORK_LIMIT=1_000_000_000;
const FILTER_FIELDS=new Set(["blur","glow.spread","shadow.blur"]);
type FilterWork={node:string;field:string;sigma:number;size:[number,number];radius:number;estimatedReads:number;limit:number};

function filterValues(s:Session,n:Node,field:string):number[] {
  const values:number[]=[];
  const read=(value:unknown)=>{if(typeof value==="number"&&Number.isFinite(value)&&value>=0)values.push(value)};
  const direct=(value:unknown)=>{
    if(field==="blur")read(value);
    else if(field==="glow.spread"&&value&&typeof value==="object")read((value as {spread?:unknown}).spread);
    else if(field==="shadow.blur"&&value&&typeof value==="object")read((value as {blur?:unknown}).blur);
  };
  direct((n as Record<string,unknown>)[field.split(".")[0]]);
  for(const part of s.parts.get(n.id)??[])direct((part.style as Record<string,unknown>)[field.split(".")[0]]);
  for(const writers of s.writers.values())for(const channel of writers) {
    const target=address(s.p,channel.target);
    if(target.owner!==n.id||target.field!==field)continue;
    for(const key of channel.keys)read(key.value);
  }
  return values;
}

/** Bound the actual separable filter work before any renderer allocation.
 * Radius follows the evaluated sigma at the requested output scale and the
 * read estimate accounts for both horizontal and vertical passes. */
export function validateFilterWork(s:Session,size:Pair):FilterWork[] {
  const scale=size[0]/s.p.format.size[0],out:[number,number]=[size[0],size[1]],work:FilterWork[]=[];
  for(const n of s.list) {
    if(!visible(n))continue;
    for(const field of FILTER_FIELDS)for(const sigma of filterValues(s,n,field)) {
      const radius=Math.ceil(3*sigma*scale),pairs=Math.ceil(radius/2);
      const estimatedReads=2*(2*pairs+1)*out[0]*out[1];
      if(estimatedReads>FILTER_WORK_LIMIT)fail("filter_work_excessive","Evaluated filter work exceeds the renderer safety bound.",{
        node:n.id,address:n.id+"."+field,observed:{field,sigma,size:out,radius,estimatedReads,limit:FILTER_WORK_LIMIT},
        repair:"Reduce the evaluated blur, glow spread or shadow blur, or render a smaller output."},3);
      work.push({node:n.id,field,sigma,size:out,radius,estimatedReads,limit:FILTER_WORK_LIMIT});
    }
  }
  return work;
}

function structure(s:Session,n:Node) {
  const {p}=s;
  if(visible(n)){
    const scene=n.depth_occlusion?.scene??n.at_depth?.scene;
    if(scene&&p.nodes[scene]?.type!=="reconstruct")fail("depth_required","Name a reconstructed scene.",{node:n.id,observed:scene});
    if(n.depth_occlusion&&p.nodes[n.depth_occlusion.subject]?.type!=="matte")
      fail("matte_required","Depth occlusion requires a subject matte.",{node:n.id});
  }
  for(const id of links(n))getNode(p,id);
  if(optical(n))checkOptic(s.at(p.format.range[0]),n);
  if(mediaNode(n)||n.type==="image") {
    const a=p.assets[n.asset];
    if(!a)fail("asset_missing","Unknown asset.",{node:n.id,observed:n.asset});
    if(n.type==="video"&&!a.video||n.type==="image"&&!a.image||n.type==="audio"&&!a.audio)
      fail("media_kind","The asset lacks the required media stream.",{node:n.id});
    if(n.type!=="audio")mediaLayout(a,a.digest);
    if(mediaNode(n)&&n.reduction!==undefined&&!n.duck)
      fail("duck_missing","Set duck to the audio source that controls reduction.",{node:n.id});
    if(mediaNode(n)&&!(n.audio??a.audio)&&(n.fade||n.duck||n.gain!==undefined||n.pan!==undefined||
      s.writers.get(n.id)?.some(w=>/\.(gain|pan)$/.test(w.target))))
      fail("audio_disabled","Enable production audio to use audio controls.",{node:n.id});
  }
  if(n.type==="camera"&&!s.list.some(x=>visible(x)&&x.camera===n.id))
    fail("camera_unused","Assign the camera to a group or picture in this transaction.",{node:n.id});
  if(!visible(n))return;
  if(n.type==="compose.video"&&getNode(p,n.clip).type!=="video")
    fail("video_required","A live picture needs a source video occurrence.",{node:n.id});
  if(n.type==="shape"||n.type==="text")for(const color of [n.fill,n.stroke])
    if(color&&typeof color==="object"&&"picture" in color&&getNode(p,color.picture).type!=="video")
      fail("video_required","Picture paint needs a video occurrence.",{node:n.id});
  const e=s.at(p.format.range[0]);
  if(n.parent&&getNode(p,n.parent).type!=="group")fail("group_required","Only a group can have children.",{node:n.id});
  if(n.camera&&!(["camera","reconstruct"].includes(getNode(p,n.camera).type)))fail("camera_required","Unknown authored camera.",{node:n.id});
  const parent=n.parent&&getNode(p,n.parent);
  if(n.camera&&parent&&parent.type==="group"&&(parent.mode==="plate"||cameraID(e,parent)))
    fail("camera_conflict","Place this camera at the root of its camera space.",{node:n.id});
  const camera=cameraID(e,n);
  const driven=(k:string)=>s.relationships.targets.get(n.id)?.has(k)||s.writers.get(n.id)?.some(w=>splitComponent(w.target).path===n.id+"."+k);
  if(!camera&&[n,...(s.parts.get(n.id)??[]).map(p=>p.style)].some(x=>("z" in x&&x.z!=null)||x.yaw!=null||x.tilt!=null)||
    !camera&&(("extrusion" in n&&n.extrusion)||["yaw","tilt","z","extrusion"].some(driven)||
      s.parts.get(n.id)?.some(part=>s.writers.get("@"+part.id)?.some(w=>/\.(yaw|tilt)$/.test(w.target)))))
    fail("camera_required","Author a camera to use z, yaw, tilt or extrusion.",{node:n.id});
  if(n.type==="group") {
    if(!s.children.get(n.id)?.length)fail("empty_group","Include a live child in this group.",{node:n.id});
    if(n.mode==="unbound"&&!camera)fail("camera_required","An unbound group needs a perspective camera.",{node:n.id});
    if(n.mode==="plate"&&(!n.size||!n.size.every(x=>Number.isInteger(x)&&x<=16384)))
      fail("plate_size","A plate requires a positive integer size up to 16384.",{node:n.id});
    if(n.mode==="plate"&&parent&&camera&&!n.width)fail("plate_size","Set the plate width in stage units.",{node:n.id});
    if(n.mode!=="plate"&&n.width)fail("plate_required","Only plates have a displayed width.",{node:n.id});
  }else if(n.type==="text")s.layout(n.id);
  else if(n.type==="shape")outline(e,n);
  else {
    fit(e,n);
    if(n.fit&&!n.size&&n.width)fail("fit_conflict","A width already preserves the intrinsic aspect ratio.",{node:n.id});
  }
  if(n.mask) {
    const a=address(p,n.mask.source);
    if(a.field!=="coverage"||!visible(getNode(p,a.owner)))fail("coverage_required","Use a live object or glyph coverage.",{node:n.id});
    if(a.owner===n.id)fail("dependency_cycle","An object cannot mask itself.",{node:n.id});
    const basis=(id:string)=>{
      for(let item=getNode(p,id);visible(item)&&item.parent;){
        item=getNode(p,item.parent);
        if(item.type==="group"&&item.mode==="plate")return item.id;
      }
    };
    if(basis(n.id)!==basis(a.owner))fail("basis_mismatch","A mask and its target must share a drawing surface.",{node:n.id});
  }
  const checkTrack=(id:string)=>{
    const track=getNode(p,id);
    if(track.type!=="track"||track.part==="plane")fail("track_required","Use a face, hand, body or point track.",{node:id});
    return track;
  };
  if(n.at_depth){
    const {track,scene}=n.at_depth,depth=getNode(p,scene);
    if(n.follow||s.distributions.has(n.id))fail("placement_conflict","Lift the parent of a distribution or follow one anchor.",{node:n.id});
    if(camera!==scene||depth.type!=="reconstruct"||checkTrack(track).clip!==depth.clip)
      fail("basis_mismatch","Lift the track in its own reconstructed view.",{node:n.id});
  }
  const view=camera&&getNode(p,camera);
  if(view&&view.type==="reconstruct"){
    const base=getNode(p,view.clip);
    if(base.type!=="video"||base.parent||base.id===n.id||base.camera||base.at_depth||base.follow||base.depth_occlusion)
      fail("depth_layout","Use a flat source video for the captured view.",{node:n.id});
  }
  if(n.depth_occlusion){
    const {subject,scene}=n.depth_occlusion,depth=getNode(p,scene),matte=getNode(p,subject);
    if(n.behind||n.type==="video"&&n.cutout)
      fail("depth_layout","Choose one occlusion method for the target.",{node:n.id});
    if(camera!==scene||depth.type!=="reconstruct"||matte.type!=="matte"||matte.clip!==depth.clip||
       (depth.subject&&depth.subject!==subject))
      fail("basis_mismatch","Use the same video, subject and reconstructed view.",{node:n.id});
    const base=getNode(p,matte.clip);
    if(base.type!=="video"||base.cutout||base.behind)
      fail("depth_layout","The captured video must be an intact plate.",{node:n.id});
  }
  if(n.pin){
    const t=getNode(p,n.pin.track);
    if(t.type!=="track"||t.part!=="plane")fail("surface_required","Choose a planar track.",{node:n.id});
    if(t.clip===n.id)fail("dependency_cycle","Cannot pin the source to itself.",{node:n.id});
  }
  if(n.follow) {
    if(n.follow.view&&n.follow.scene)fail("placement_conflict","Choose the source view or the 3D scene.",{node:n.id});
    const track=checkTrack(n.follow.track);
    if((n.follow.offset||driven("follow.offset"))&&(n.position||driven("position")))fail("placement_conflict","Choose position or follow.offset for the offset.",{node:n.id});
    if(track.clip===n.id)fail("dependency_cycle","A source cannot follow its own track.",{node:n.id});
    if(n.follow.scene){
      const scene=getNode(p,n.follow.scene);
      if(scene.type!=="reconstruct"||scene.id!==camera||scene.clip!==track.clip)
        fail("basis_mismatch","Follow in the tracked occurrence's view.",{node:n.id});
    }
    if((n.follow.offset?.length===3||s.writers.get(n.id)?.some(w=>w.target===n.id+".follow.offset"&&Array.isArray(w.keys[0].value)&&w.keys[0].value.length===3))&&!camera)fail("camera_required","A 3D offset requires a camera.",{node:n.id});
  }
  if(n.type==="video"&&n.lock) {
    if(checkTrack(n.lock.track).clip!==n.id)fail("basis_mismatch","Lock and track must use the same occurrence.",{node:n.id});
    if(n.position||n.pivot||driven("position"))fail("placement_conflict","A camera lock owns the source position. Move lock.anchor instead.",{node:n.id});
    if(n.parent||camera||n.follow||n.radius)fail("crop_unsupported","Lock a flat full-frame source.",{node:n.id});
  }
  if(n.type==="video"&&n.cutout) {
    const m=getNode(p,n.cutout);
    if(m.type!=="matte"||m.clip!==n.id)fail("matte_required","Cutout requires this video's matte.",{node:n.id});
  }
  if(n.view&&!n.behind&&!n.depth_occlusion)fail("view_invalid","Choose a view on a subject attachment.",{node:n.id});
  if(n.behind) {
    const m=getNode(p,n.behind);
    if(m.type!=="matte")fail("matte_required","Behind requires a matte ID.",{node:n.id});
    const base=getNode(p,m.clip);
    if(base.type!=="video"||base.id===n.id||base.behind||base.cutout)
      fail("behind_layout","Use sibling artwork and a flat source video.",{node:n.id});
  }
  const subject=n.behind??n.depth_occlusion?.subject;
  if(subject){
    const m=getNode(p,subject);
    if(m.type==="matte"&&s.list.some(x=>{
      const other=visible(x)&&(x.behind??x.depth_occlusion?.subject);
      if(!other||other===subject)return false;
      const candidate=getNode(p,other);
      return candidate.type==="matte"&&candidate.clip===m.clip;
    }))fail("matte_conflict","Use one principal subject per source.",{node:n.id});
  }
}
function handles(s:Session,n:Extract<Node,{type:"transition"}>){
  const a=getNode(s.p,n.a),b=getNode(s.p,n.b);
  if(!visible(a)||!visible(b)||a.id===b.id||a.parent!==b.parent||
     [a,b].some(v=>v.behind||v.depth_occlusion||v.type==="video"&&v.show===false))
    fail("transition_inputs","Transition inputs must be two distinct painted siblings.",{node:n.id});
  const lo=s.time(n.at),hi=s.time(n.until);
  for(const cut of s.list)if(cut.type==="transition"&&cut.id!==n.id&&
      [cut.a,cut.b].some(id=>id===a.id||id===b.id)&&
      intersect([lo,hi],[s.time(cut.at),s.time(cut.until)]))
    fail("transition_conflict","A picture cannot belong to two simultaneous transitions.",{node:n.id,observed:cut.id});
  if(cmp(lo,hi)>=0)fail("time_window","A transition needs a positive duration.",{node:n.id});
  const sources=[a,b];
  if(n.keep){
    const path=address(s.p,n.keep),mask=getNode(s.p,path.owner);
    if(!visible(mask)||path.field!=="coverage")fail("coverage_required","Use a coverage address.",{node:n.id});
    const canvas=(item:typeof mask)=>{
      for(let p:Node=item;visible(p)&&p.parent;){
        p=getNode(s.p,p.parent);
        if(p.type==="group"&&p.mode==="plate")return p.id;
      }
    };
    if(canvas(mask)!==canvas(a))fail("basis_mismatch","Use coverage on the same drawing surface.",{node:n.id});
    sources.push(mask);
  }else if(n.tint||n.mix!=null||n.expand!=null)fail("coverage_required","Tint, mix and expand need a coverage mask.",{node:n.id});
  for(const v of sources){
    const source=v.type==="compose.video"?getNode(s.p,v.clip):undefined;
    let live=s.live(v);
    if(live&&source&&visible(source))live=intersect(live,s.window(source.id));
    const missing=!live?[lo,hi]:cmp(lo,live[0])<0?[lo,min(hi,live[0])]:cmp(hi,live[1])>0?[max(lo,live[1]),hi]:undefined;
    if(missing)fail("missing_handle","Extend this picture to cover the transition.",{
      node:v.id,address:n.id,project:missing,observed:live,required:[lo,hi]});
  }
}
function cycles(s:Session) {
  const done=new Set<string>(),path=new Set<string>();
  const visit=(n:Node)=>{
    if(done.has(n.id))return;
    if(path.has(n.id))fail("dependency_cycle","Circular group, mask or timing reference.",{node:n.id,observed:[...path,n.id]});
    path.add(n.id);
    if(visible(n)){
      if(n.parent)visit(getNode(s.p,n.parent));
      if(n.mask)visit(getNode(s.p,n.mask.source.split(".")[0]));
    }
    for(const t of controls(n)){const link=endpoint(t);if(link)visit(getNode(s.p,link.id))}
    path.delete(n.id);done.add(n.id);
  };
  s.list.forEach(visit);
  // The mask evaluation graph follows groups down to their painted children.
  // This has the opposite direction to inherited parent-space transforms.
  done.clear();
  const paint=(n:Node)=>{
    if(done.has(n.id)||!visible(n))return;
    if(path.has(n.id))fail("dependency_cycle","Circular painted coverage.",{node:n.id,observed:[...path,n.id]});
    path.add(n.id);
    if(n.mask)paint(getNode(s.p,n.mask.source.split(".")[0]));
    if(n.type==="group")for(const child of s.children.get(n.id)??[])paint(child);
    path.delete(n.id);done.add(n.id);
  };
  s.list.forEach(paint);
}
const partialCodes=new Set(["surface_lost","track_gap","matte_gap","depth_gap","depth_ambiguous","word_ambiguous","word_missing","speech_ambiguous",
  "speech_silent","transient_missing","pause_missing"]);
export function validate(s:Session,preparing=false):Diagnostic[] {
  const {p}=s,issues=new Map<string,Diagnostic>();
  cycles(s);
  validateFilterWork(s,p.format.size);
  let clockPending=false;
  const attempt=(id:string,f:()=>unknown)=>{
    try{f()}catch(error) {
      if(!(error instanceof CueError))throw error;
      const d=error.diagnostic;d.node??=id;
      const audio=/^(speech|transient):/.test(d.requestId??"")||/^(?:word|speech|pause|transient)_/.test(d.code);
      if(audio&&Object.hasOwn(p.nodes,id)){
        d.requestId??=(d.code.startsWith("transient_")?"transient:":"speech:")+d.node;
        d.node=id;
      }
      if(d.code!=="evidence_pending"&&!(preparing&&partialCodes.has(d.code)))throw error;
      const key=d.code+"/"+(d.requestId??d.node)+(audio?"/"+d.node:"");
      if(!issues.has(key))issues.set(key,{...d,severity:d.code==="evidence_pending"?"info":"warning"});
      return d;
    }
  };
  for(const n of s.list) {
    structure(s,n);
    for(const t of controls(n))attempt(n.id,()=>s.time(t));
    const issue=attempt(n.id,()=>{
      if(evidence(n)){
        identity(s,n);
        if(!p.bindings[n.id]?.length)issues.set("evidence_pending/"+n.id,{code:"evidence_pending",severity:"info",
          node:n.id,requestId:n.id,message:"Prepare this named source observation."});
      }else if(n.type==="transition")handles(s,n);
      else if(n.type==="event")s.event(n.id);
      else if(n.type==="motion")s.driver(n);
      else if(visible(n)||n.type==="audio") {
        const range=visible(n)?s.live(n):intersect(p.format.range,s.window(n.id));
        if(!range)fail("outside_project","The object never contributes in its parent interval.",{node:n.id});
      }
    });
    // Every frame asks for the live interval of every painted root. An
    // unresolved root clock blocks the entire schedule until prepare binds it.
    if(issue?.code==="evidence_pending"&&visible(n)&&!n.parent&&!n.behind&&!n.depth_occlusion&&
       !(n.type==="video"&&n.show===false))clockPending=true;
  }
  attempt("audio",()=>s.spans());
  if(clockPending)return [...issues.values()];
  // Check all planned instants, including shutter samples. This is also the
  // preflight for a newly prepared clip. No media decode or GPU work here.
  const picture=new Picture(s),[lo,hi]=p.format.range.map(t=>tick(t,p.format.fps));
  for(let i=lo;i<hi;i++)attempt("picture",()=>picture.frame(frame(i,p.format.fps)));
  return [...issues.values()];
}
