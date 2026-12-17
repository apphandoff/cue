import { z } from "zod";
import { defOp, idArg, mustItem, cloneWithFreshIds } from "../ops-core.js";
import { isolationSchema } from "../schema.js";
import { assetPath } from "../store.js";
import { prepareMatte } from "../media/matte.js";

defOp({
  name:"cut_out",group:"studio",
  doc:"Isolate an edited video or key an image. Optional time_range is absolute source seconds [start,end]. split_mask and hinge use normalized layer coordinates. Positive choke shrinks. Copies are independent editable layers.",
  schema:isolationSchema.omit({echo_index:true}).extend({item_id:idArg}),
  async run(ctx,a){
    const {item_id,...isolate}=a;
    const {item,shot,siblings,index}=mustItem(ctx.p,item_id);
    if(item.type!=="video"&&item.type!=="image") throw new Error("cut_out expects video or image");
    if(a.time_range&&(a.time_range[1]<=a.time_range[0]||item.type!=="video"))throw new Error("time_range requires increasing source seconds on video");
    if(a.mode==="person"||a.mode==="object"){
      if(item.type!=="video") throw new Error("local segmentation requires video");
    }
    if(a.mode==="chroma_key"&&!a.key_color)throw new Error("chroma_key needs key_color");
    if(!a.split_mask&&(a.hinge_pivot||a.open_angle||a.interior_fill||a.edge_ao_shadow))throw new Error("hinge and cavity controls require split_mask");
    if(Array.isArray(a.open_angle)&&a.open_angle.some((k,i,all)=>i>0&&all[i-1].t>=k.t)) throw new Error("open_angle keys must increase");
    item.cutout=isolate;
    item.plane??="subject";
    const ids:string[]=[];
    if(ctx.root&&item.type==="video"&&(a.mode==="person"||a.mode==="object")){
      const result=await prepareMatte(ctx.root,item,ctx.p.stage.fps,assetPath(ctx.root,item.src));
      ctx.info.matte=result;
    }
    const n=isolate.clone_count;
    for(let i=1;i<n;i++){
      const c=cloneWithFreshIds(item,ctx.fresh) as typeof item;
      const {offset_x=0,offset_y=0,scale_step=0,mirror_x=false}=isolate.clone_layout??{};
      const scale=1+i*scale_step;
      if(scale<=0)throw new Error("non-positive clone scale");
      c.x+=i*offset_x;c.y+=i*offset_y;
      c.scale_x=(item.scale_x??1)*scale;c.scale_y=(item.scale_y??1)*scale;
      if(mirror_x&&i%2)c.flip_x=!c.flip_x;
      c.cutout={...isolate,echo_index:i,clone_count:1,clean_plate_fill:undefined};
      if(c.type==="video")c.audio={muted:true};
      siblings.splice(index,0,c);ids.push(c.id);
    }
    if(a.clean_plate_fill){
      const id=ctx.fresh("cleanplate");
      siblings.splice(index,0,{id,start_ms:item.start_ms,end_ms:item.end_ms,type:"image",src:a.clean_plate_fill,
        x:0,y:0,w:ctx.p.stage.width,h:ctx.p.stage.height,fit:"cover",plane:"bg"});
      ctx.info.plate_id=id;
    }
    ctx.info.clone_ids=ids;
    ctx.modified.add(shot.id);
    return item_id;
  },
});
