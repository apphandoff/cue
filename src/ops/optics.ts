import { z } from "zod";
import { defOp, findShot, mustItem, idArg, msInt } from "../ops-core.js";
import { RevealSchema, StudioMotionSchema } from "../schema.js";
import { OpticsSchema } from "../optics.js";

const axis=z.number();
defOp({
  name:"camera_and_motion",group:"studio",doc:"Set the lens, spline, drift and shutter of a shot. Coordinates are camera offsets from stage center. Direction is in degrees.",
  schema:OpticsSchema.extend({
    shot_id:idArg,pan_x:axis.optional(),pan_y:axis.optional(),zoom:axis.positive().optional(),rotation_deg:axis.optional(),
    tilt_3d:z.strictObject({tilt_x_deg:axis.min(-85).max(85),tilt_y_deg:axis.min(-85).max(85),fov_deg:axis.min(10).max(120)}).optional(),
    punch_in:z.array(z.strictObject({at_ms:msInt,zoom:axis.positive(),pan_x:axis.optional(),pan_y:axis.optional()})).optional(),
    layers:z.array(z.strictObject({item_id:idArg,layer_depth_z:axis})).optional(),
  }),
  run(ctx,a){
    const {shot_id,pan_x,pan_y,zoom,rotation_deg,tilt_3d,punch_in,layers,...optics}=a;
    const shot=findShot(ctx.p,shot_id),cam=shot.camera;
    if(optics.spline_journey?.some((k,i,all)=>i && k.t<=all[i-1].t))throw new Error("spline_journey must use increasing times");
    cam.optics={...cam.optics,...optics};
    if(pan_x!==undefined)cam.rest.x=pan_x;
    if(pan_y!==undefined)cam.rest.y=pan_y;
    if(zoom!==undefined)cam.rest.zoom=zoom;
    if(rotation_deg!==undefined)cam.rest.roll_deg=rotation_deg;
    if(tilt_3d)Object.assign(cam.rest,{orbit_y_deg:tilt_3d.tilt_x_deg,orbit_x_deg:tilt_3d.tilt_y_deg,fov_deg:tilt_3d.fov_deg});
    for(const k of punch_in??[]) {
      if(k.at_ms>=shot.duration_ms)throw new Error("punch_in outside shot");
      cam.cuts.push({id:ctx.fresh("punch"),at_ms:k.at_ms,zoom:k.zoom,x:k.pan_x,y:k.pan_y});
    }
    cam.cuts.sort((a,b)=>a.at_ms-b.at_ms);
    for(const l of layers??[]) {
      const loc=mustItem(ctx.p,l.item_id);
      if(loc.shot!==shot) throw new Error("depth target outside shot");
      loc.item.layer_depth_z=l.layer_depth_z;
    }
    ctx.modified.add(shot_id);
  },
});
defOp({
  name:"masks_and_reveals",group:"studio",doc:"Apply a geometric reveal in layer or screen space, optional four-sided falloff and alpha/luma track matte. Geometry uses pixels.",
  schema:RevealSchema.extend({item_id:idArg,matte_source:idArg.optional(),matte_mode:z.enum(["alpha","alpha_inverted","luma","luma_inverted"]).optional(),clear:z.boolean().optional()}),
  run(ctx,a){
    const {item_id,matte_source,matte_mode,clear,...r}=a;
    const {item,shot}=mustItem(ctx.p,item_id);
    if(clear){delete item.reveal;delete item.matte;}
    else {
      if(r.shape==="custom_polygon"&&!r.geometry_dials?.points) throw new Error("custom_polygon requires geometry_dials.points");
      if(r.strip_stagger_ms && !r.duration_ms)throw new Error("strip_stagger_ms needs duration_ms");
      item.reveal=r;
      if(matte_source) item.matte={source_id:matte_source,mode:({alpha:"alpha",luma:"luma",alpha_inverted:"alphaInverted",luma_inverted:"lumaInverted"} as const)[matte_mode??"alpha"]};
      else if(matte_mode) throw new Error("matte_mode needs matte_source");
    }
    ctx.modified.add(shot.id);
  },
});
defOp({
  name:"in_out_animations",group:"studio",doc:"Animate layers, words or characters. Stagger, pivot, spring, shutter and stepped timing are shared by all moves.",
  schema:StudioMotionSchema.omit({index:true,count:true}).extend({
    item_id:idArg.optional(),item_ids:z.array(idArg).min(1).optional(),replace:z.boolean().optional(),duration_frames:msInt.positive().optional(),
  }),
  run(ctx,a){
    const {item_id,item_ids,replace,duration_frames,...m}=a;
    if(!!item_id===!!item_ids)throw new Error("give one of item_id or item_ids");
    const ids=item_ids??[item_id!];
    const duration_ms=duration_frames?Math.round(duration_frames*1000/ctx.p.stage.fps):m.duration_ms;
    for(const [index,id] of ids.entries()){
      const {item,shot}=mustItem(ctx.p,id);
      const motion={...m,duration_ms,index,count:ids.length};
      if(replace)item.motions=item.motions?.filter(x=>x.phase!==m.phase);
      (item.motions??=[]).push(motion);
      if(m.anchor_point)item.pivot=m.anchor_point;
      ctx.modified.add(shot.id);
    }
  },
});
