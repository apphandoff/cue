import { z } from "zod";
import type { Project } from "./schema.js";

// Stage units are fractions of the aperture. Landmarks live in the untransformed
// item rectangle. All event times (including a borrowed item's lifetime) are global.
const id = z.string().min(1);
const ms = z.number().int().nonnegative();
const point = z.tuple([z.number(),z.number()]);
const amount = z.number().min(0).max(1);
const landmark = z.enum(["head","hand","eye_line","horizon","baseline","receiving_plane","center"]);
const mark = z.union([point,z.array(z.strictObject({at_ms:ms,xy:point})).min(1)]);
const span = {start_ms:ms,end_ms:ms};
const ordered = (v:{start_ms:number,end_ms:number}) => v.end_ms>v.start_ms;
export const quiet = z.strictObject(span).refine(ordered,"empty quiet span");
export const attention = z.enum(["primary","support","texture","memory"]);
export const cause = z.strictObject({
  id,trigger:z.enum(["word","gesture","camera","cut","time"]),impact_ms:ms,
  lead_ms:ms.default(100),settle_ms:ms.positive().default(210),tail_ms:ms.default(240),
  mass:z.number().min(0).max(10).default(0),direction:point.default([0,1]),
  origin:point.default([.5,.5]),
});
const arc = z.strictObject({
  at_ms:ms,xy:point,scale:z.number().positive().default(1),rotation:z.number().default(0),
  depth:z.number().default(0), tangent:point.optional(), ease:z.enum(["settle","launch","smooth"]).optional(), // aperture units/sec
});
const sampleLine = z.array(arc).min(1);
const target = z.strictObject({item_id:id,anchor:landmark,offset:point.default([0,0])});
const binding = z.union([point,target.extend({own:landmark.default("center")})]);
export const entity = z.strictObject({
  item_id:id,start_ms:ms.optional(),end_ms:ms.optional(),attention:attention.default("primary"),
  anchors:z.partialRecord(landmark,mark).optional(),
  attach:binding.optional().describe("Aperture [x,y] or another layer’s landmark. Path xy is an offset when attached or stacked."),
  carry:z.strictObject({from:id,anchor:landmark.default("center"),release_ms:ms.positive().optional()}).optional(),
  path:sampleLine.optional(),drift:point.optional(),receive:amount.default(0),
  material:z.enum(["emissive","paper","matte","skin"]).default("emissive"),
  birth:z.strictObject({cause:id,from_scale:z.number().positive().default(.18),overshoot:amount.default(.09),
    anticipate:amount.default(.12),accent:z.string().optional(),bloom:amount.default(.35)}).optional(),
  release:z.strictObject({cause:id,travel:point,depth:z.number().default(0)}).optional(),
});
export const track=entity.omit({item_id:true});
export const stack = z.strictObject({
  cause:id,items:z.array(id).min(1),from:point,via:point,to:z.union([point,target]),
  fan:point.default([.12,.03]),spread_deg:z.number().default(18),
  depth_step:z.number().positive().default(.02),stagger_ms:ms.optional(),
});
export const room = z.strictObject({
  light:point.default([-.5,-.7]),temperature:z.string().default("#fff3df"),
  cyclorama:z.tuple([z.string(),z.string()]).optional(),floor:amount.default(.86),
  falloff:z.number().positive().default(1),recoil:amount.default(.5),
});
export const worldSchema = z.strictObject({
  tracks:z.array(entity).default([]),causes:z.array(cause).default([]),quiet:z.array(quiet).default([]),
  stacks:z.array(stack).default([]),camera:sampleLine.optional(),room:room.optional(),
  aim:z.strictObject({item_id:id,anchor:landmark,screen:point.default([.5,.5])}).optional(),
});
export type World = z.infer<typeof worldSchema>;
export type Entity = z.infer<typeof entity>;
export type Cause = z.infer<typeof cause>;
export type PathKey = z.infer<typeof arc>;
export type Landmark = z.infer<typeof landmark>;

export function worldErrors(p:Project) {
  const w=p.world;
  if(!w)return [];
  const errors:string[]=[];
  const items=new Set(p.shots.flatMap(s=>s.items.map(it=>it.id)));
  const events=new Set(w.causes.map(c=>c.id));
  const tracks=new Map(w.tracks.map(t=>[t.item_id,t]));
  const check=(id:string)=>{if(!items.has(id))errors.push("missing world root "+id);};
  const event=(id:string)=>{if(!events.has(id))errors.push("missing cause "+id);};
  const checkTimes=(keys?:{at_ms:number}[])=>{
    if(keys?.some((k,i)=>i>0&&k.at_ms<=keys[i-1].at_ms))errors.push("world keys must increase strictly");
  };
  checkTimes(w.camera);
  const rests=[...w.quiet].sort((a,b)=>a.start_ms-b.start_ms);
  if(rests.some((q,i)=>i>0&&rests[i-1].end_ms>q.start_ms))errors.push("quiet spans overlap");
  if(w.aim)check(w.aim.item_id);
  if(events.size!==w.causes.length||tracks.size!==w.tracks.length)errors.push("duplicate world track or cause");
  const seen=new Set<string>(),path=new Set<string>();
  const visit=(id:string)=>{
    if(path.has(id)){errors.push("cyclic world binding "+id);return;}
    if(seen.has(id))return;
    check(id);path.add(id);
    const t=tracks.get(id);
    if(t?.attach&&!Array.isArray(t.attach))visit(t.attach.item_id);
    const s=w.stacks.find(s=>s.items.includes(id));
    if(s){
      if(t?.attach)errors.push("stack members attach through the stack destination");
      if(!Array.isArray(s.to))visit(s.to.item_id);
    }
    if(t?.carry)visit(t.carry.from);
    path.delete(id);seen.add(id);
  };
  for(const t of w.tracks){
    visit(t.item_id);
    if(t.start_ms!==undefined&&t.end_ms!==undefined&&t.start_ms>=t.end_ms)errors.push("empty world interval");
    if(t.birth)event(t.birth.cause);
    if(t.release)event(t.release.cause);
    checkTimes(t.path);
    for(const v of Object.values(t.anchors??{}))if(typeof v[0]!=="number")checkTimes(v as {at_ms:number}[]);
  }
  const stacked=new Set<string>();
  for(const s of w.stacks){
    event(s.cause);
    for(const id of s.items){
      visit(id);
      if(stacked.has(id))errors.push("duplicate stack membership "+id);
      stacked.add(id);
    }
  }
  return errors;
}
