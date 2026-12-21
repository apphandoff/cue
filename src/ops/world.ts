import { z } from "zod";
import { defOp } from "../ops-core.js";
import { worldSchema, cause, entity, quiet, stack } from "../world.js";

defOp({
  name:"world",group:"studio",
  doc:"Persist root layers across shots. Stage-relative paths, camera and causes use global ms. Anchors use fractions of each layer. Specify only the fields to replace.",
  schema:z.strictObject({
    tracks:worldSchema.shape.tracks.removeDefault().optional(),causes:worldSchema.shape.causes.removeDefault().optional(),
    stacks:worldSchema.shape.stacks.removeDefault().optional(),quiet:worldSchema.shape.quiet.removeDefault().optional(),
    room:worldSchema.shape.room,aim:worldSchema.shape.aim,camera:worldSchema.shape.camera,
  }),
  run(ctx,a){
    ctx.p.world=worldSchema.parse({...ctx.p.world,...a});
    for(const s of ctx.p.shots)ctx.modified.add(s.id);
  },
});
// A single binding per root and a single impulse per named event. Revisions
// replace a declaration atomically, so retiming doesn't pile up old impulses.
function declare<S extends z.ZodType>(name:string,doc:string,schema:S,apply:(w:z.infer<typeof worldSchema>,a:z.infer<S>)=>void){
  defOp({name,group:"studio",doc,schema,run(ctx,a){
    apply(ctx.p.world??=worldSchema.parse({}),a);
    for(const s of ctx.p.shots)ctx.modified.add(s.id);
  }});
}
function put<T>(list:T[],value:T,by:(old:T)=>boolean){
  const i=list.findIndex(by);
  if(i<0)list.push(value);else list[i]=value;
}
declare("cause","Time a named gesture, word, cut or impulse in global ms. Mass couples receivers to the room.",cause,
  (w,a)=>put(w.causes,a,c=>c.id===a.id));
export function bindTrack(p:import("../schema.js").Project,a:z.infer<typeof entity>){
  put((p.world??=worldSchema.parse({})).tracks,a,e=>e.item_id===a.item_id);
}
defOp({name:"entity",group:"studio",schema:entity,doc:"Replace the track on an existing root. New layers take the same fields inline in track.",
  run(ctx,a){bindTrack(ctx.p,a);for(const s of ctx.p.shots)ctx.modified.add(s.id);}
});
declare("quiet","Hold the camera and suppress automatic accents over live human action.",quiet,
  (w,a)=>put(w.quiet,a,q=>q.start_ms===a.start_ms));
declare("trajectory_stack","Route layers through a bend into a depth-ordered fan. Coordinates are fractions of the aperture.",stack,
  (w,a)=>put(w.stacks,a,s=>s.items[0]===a.items[0]));
