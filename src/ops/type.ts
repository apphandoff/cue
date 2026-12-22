import { z } from "zod";
import { defOp, findShot, idArg, insertItem, msInt, refName, percent, pixels, surfaceSize } from "../ops-core.js";
import { typeInput, wordsOf } from "../typography.js";

const coordinate=z.union([z.number(),percent]).default(0);
export const typeset=typeInput.extend({
  shot_id:idArg,id:idArg.optional(),parent_id:idArg.optional(),ref:refName,x:coordinate,y:coordinate,
  start_ms:msInt.default(0),end_ms:msInt.optional(),rotation_deg:z.number().optional(),
});
defOp({
  name:"text_and_captions",group:"studio",doc:"Place editable type. x/y and font size accept pixels or % of the parent surface. y is the selected ink anchor. Word indices are zero based. Word times are local milliseconds. Give consecutive states the same shared_word_lock string.",
  schema:typeset,
  run(ctx,a){
    const {shot_id,id,parent_id,ref,x,y,start_ms,end_ms,content,font_family,font_weight,italic,text_case,font_size,
      line_height,alignment,max_width,color,placement_plane,rotation_deg,...design}=a;
    const shot=findShot(ctx.p,shot_id);
    const n=wordsOf(content).length;
    if(!content&&!design.number_counter)throw new Error("give content or number_counter");
    if(design.word_timings&&(n!==design.word_timings.length||design.word_timings.some(([s,e],i,t)=>e<=s||i>0&&s<t[i-1][0])))
      throw new Error("use one ordered [start,end] time pair per word");
    if(design.inline_spans?.some(s=>s.word_index>=n||(s.end_index??n)>n))throw new Error("inline span outside phrase");
    if(design.reveal_words&&!design.word_timings)throw new Error("reveal_words requires word_timings");
    const {width,height}=surfaceSize(ctx.p,parent_id),left=pixels(x,width);
    return insertItem(ctx,shot_id,{id:id??ctx.fresh("type"),type:"text",x:left,y:pixels(y,height),start_ms,end_ms:end_ms??shot.duration_ms,
      w:max_width??Math.max(1,width-left),content,font:font_family,size:pixels(font_size,height),weight:font_weight,italic,line_height,
      align:alignment,color,plane:placement_plane,rotation_deg,design,
      text_case:({lowercase:"lower",uppercase:"upper",title_case:"title",as_is:"none"} as const)[text_case],
    },parent_id);
  }
});
