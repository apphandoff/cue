import { z } from "zod";
import { defOp, idArg, mustItem, refName } from "../ops-core.js";
import { SpliceSchema } from "../schema.js";
import { spliceFrames } from "../renderer/splice.js";

defOp({
  name:"transitions",group:"studio",doc:"Straddle a frame-exact cut. Name the incoming shot or a clip inside a shot. straddle_bias is -1 (all pre) to +1 (all post), or an exact split such as -3f/+5f.",
  schema:SpliceSchema.omit({end_ms:true}).extend({ref:refName,id:idArg.optional(),to_shot_id:idArg.optional()}),
  run(ctx,a){
    const {ref,...params}=a;
    const target=a.to_item_id?mustItem(ctx.p,a.to_item_id):undefined;
    const to_shot_id=target?.shot.id??a.to_shot_id;
    const index=ctx.p.shots.findIndex(s=>s.id===to_shot_id);
    if(!to_shot_id||index<0||(!target&&index===0))throw new Error("name an incoming timeline shot or item at a cut");
    if(target&&target.item.start_ms<=0)throw new Error("use to_shot_id for shot boundaries");
    const shot=ctx.p.shots[index],prev=ctx.p.shots[index-1];
    if(!target&&((shot.transition_in??prev?.transition_out)?.type??"cut")!=="cut")throw new Error("remove the overlapping transition before straddling this cut");
    const list=ctx.p.splices??=[];
    const old=list.find(t=>t.to_shot_id===to_shot_id&&t.to_item_id===a.to_item_id);
    const data={...params,to_shot_id,id:a.id??old?.id??ctx.fresh("join")};
    const {pre,post}=spliceFrames(data,ctx.p.stage.fps);
    if(a.type!=="hard_cut"&&pre+post<1)throw new Error("transition must last at least one frame");
    if(a.type==="silhouette_flash"&&(pre<2||pre>7||post))throw new Error("silhouette_flash needs 2-7 pre-cut frames and zero post frames");
    if(a.type==="flash_frame"&&(pre+post>3))throw new Error("flash_frame needs 1-3 frames");
    if(old)list.splice(list.indexOf(old),1);
    list.push(data);
    ctx.info.pre_frames=pre;ctx.info.post_frames=post;
    ctx.modified.add(shot.id);if(prev)ctx.modified.add(prev.id);
    return data.id;
  },
});
