import { z } from "zod";
import { defOp, idArg, mustItem, findShot, insertItem, msInt, refName, type OpCtx } from "../ops-core.js";
import { LookSchema, groundSchema, surfaceSchema } from "../materials.js";

const scope={shot_id:idArg.optional(),item_id:idArg.optional()};
function target(ctx:OpCtx,a:{shot_id?:string;item_id?:string}){
  if(!!a.item_id===!!a.shot_id)throw new Error("specify exactly one of shot_id or item_id");
  const loc=a.item_id?mustItem(ctx.p,a.item_id):null;
  const shot=loc?.shot??findShot(ctx.p,a.shot_id!);
  ctx.modified.add(shot.id);
  return loc?.item??shot;
}
defOp({
  name:"color_grade_and_looks",group:"studio",
  doc:"Set one shot or layer grade. Contrast, gamma and saturation default to 1. Hue in degrees, windows in stage fractions. Custom LUT expects a .cube file.",
  schema:LookSchema.extend(scope),
  run(ctx,a){
    const {item_id,shot_id,...look}=a;
    if((look.look_preset==="custom_cube_lut")!==!!look.custom_cube_lut)throw new Error("custom_cube_lut preset requires a .cube path");
    for(const curve of Object.values(look.tone_curve??{}))if(curve?.some(([x],i,all)=>i>0&&all[i-1][0]>=x))throw new Error("curve abscissae must increase");
    for(const key of [look.power_window?.x,look.power_window?.y])if(Array.isArray(key)&&key.some(({t},i,all)=>i>0&&all[i-1].t>=t))throw new Error("power window times must increase");
    target(ctx,a).look=look;
  }
});
defOp({
  name:"effects_and_surfaces",group:"studio",doc:"Append an ordered surface stack to a shot or layer. replace clears the prior stack. Dither is a final-output effect.",
  schema:z.strictObject({...scope,effects:z.array(surfaceSchema).max(48),replace:z.boolean().default(false)}),
  run(ctx,a){
    const owner=target(ctx,a);
    if(a.replace)owner.surfaces=[];
    for(const s of a.effects){
      if(s.type==="texture_overlay"&&((s.texture==="custom")!==!!s.texture_image))throw new Error("custom texture requires texture_image");
      if(s.type==="anti_banding_dither"&&a.item_id)throw new Error("set anti_banding_dither on the shot before quantization");
      if(s.type==="displace"&&s.map_item_id){
        const src=mustItem(ctx.p,s.map_item_id);
        if(src.shot.id!==(a.shot_id??mustItem(ctx.p,a.item_id!).shot.id))throw new Error("map must be in the same shot");
      }
      (owner.surfaces??=[]).push(s);
    }
  }
});
const place={shot_id:idArg,ref:refName,id:idArg.optional(),start_ms:msInt.default(0),end_ms:msInt.optional()};
defOp({
  name:"backgrounds_and_scrims",group:"studio",doc:"Set a procedural ground, or insert an editable scrim/grid overlay. Angles are degrees, vignette coordinates are fractions.",
  schema:z.strictObject({...place,ground:groundSchema}),
  run(ctx,a){
    const shot=findShot(ctx.p,a.shot_id),g=a.ground;
    ctx.modified.add(shot.id);
    if(g.type==="gradient_scrim"||g.type==="rule_of_thirds_grid"||a.id||a.ref||a.start_ms||a.end_ms){
      return insertItem(ctx,shot.id,{id:a.id??ctx.fresh("surface"),type:"shape",kind:"rectangle",x:0,y:0,w:ctx.p.stage.width,h:ctx.p.stage.height,fill:"#fff",
        start_ms:a.start_ms,end_ms:a.end_ms??shot.duration_ms,pinned:true,
        plane:g.type==="gradient_scrim"?"front":g.type==="rule_of_thirds_grid"?"hud":"bg",ground:g});
    }
    shot.ground=g;
  }
});
