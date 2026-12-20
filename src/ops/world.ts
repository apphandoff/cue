import { z } from "zod";
import { defOp } from "../ops-core.js";
import { worldSchema, cause, entity, quiet, stack } from "../world.js";

defOp({
  name:"world",group:"studio",
  doc:"Persist root layers across shots. Stage-relative paths, camera and causes use global ms. Anchors use fractions of each layer. Specify only the fields to replace.",
  schema:worldSchema.partial(),
  run(ctx,a){
    ctx.p.world=worldSchema.parse({...ctx.p.world,...a});
    for(const s of ctx.p.shots)ctx.modified.add(s.id);
  },
});
function change<T>(target:T[],v:T,match:(old:T)=>boolean){
  const i=target.findIndex(match);
  if(i<0)target.push(v);else target[i]=v;
}
