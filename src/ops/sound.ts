import {z} from "zod";
import {AudioFxSchema, ClipAudioSchema, EasingSchema, dropSchema, loudnessSchema, mixFields, type Sound} from "../schema.js";
import {defOp,idArg,msInt,mustSound,mustType,refName} from "../ops-core.js";
import {studioHit,studioSfx} from "../media/sfx.js";

const pan=z.number().min(-1).max(1);
const audioFilter=z.union([
  z.enum(["low_pass","high_pass","telephone_bandpass","reverb_room"]),
  z.strictObject({type:z.enum(["low_pass","high_pass"]),frequency_hz:z.number().min(20).max(20000)}),
  z.strictObject({type:z.literal("reverb_room"),mix:z.number().min(0).max(1)}),
]);
const controls={
  volume_db:mixFields.volume_db,
  fade_in_out:z.strictObject({in_ms:msInt.default(0),out_ms:msInt.default(0),curve:z.enum(["linear","log","exp"]).default("linear")}).optional(),
  pan:z.union([pan,z.array(z.strictObject({t:msInt,v:pan,ease:EasingSchema.optional()})).min(1)]).optional(),
  pitch_shift:mixFields.pitch_shift,ducking:mixFields.ducking,
  hard_mute_drop:z.union([dropSchema,z.array(dropSchema).max(64)]).optional(),
  audio_filter:audioFilter.optional(),compressor:AudioFxSchema.shape.compressor,muted:z.boolean().optional(),
};
const timing={
  trim:z.tuple([msInt,msInt]).optional(),loop_bed:z.boolean().optional(),start_ms:msInt.optional(),peak_align_ms:msInt.optional(),
};
const create={id:idArg.optional(),ref:refName,...timing,...controls};
const sound=z.discriminatedUnion("action",[
  z.strictObject({action:z.literal("add_track"),...create,src:idArg,category:z.enum(["music","dialogue","voice","sfx","ambience"]).default("music")}),
  z.strictObject({action:z.literal("sfx_place"),...create,sfx:z.enum(studioSfx).optional(),src:idArg.optional(),variation_seed:z.number().int().min(0).max(0x7fffffff).optional()})
    .refine(a=>Boolean(a.sfx)!==Boolean(a.src)&&(!a.src||a.variation_seed===undefined),"specify a built-in sfx with optional variation_seed or a custom src"),
  z.strictObject({action:z.literal("edit"),sound_id:idArg,...timing,...controls}),
  z.strictObject({action:z.literal("clip_audio"),item_id:idArg,...controls}),
  z.strictObject({action:z.literal("loudness_master"),...loudnessSchema.shape}),
]);

function automate(track:z.infer<typeof ClipAudioSchema>,a:z.infer<z.ZodObject<typeof controls>>) {
  for(const keys of [a.pan,a.volume_db]) if(Array.isArray(keys)&&keys.some((k,i)=>i&&k.t<=keys[i-1].t))
    throw new Error("automation times must increase on the local track clock");
  if(a.volume_db!==undefined) {
    track.volume_db=a.volume_db;
    delete track.volume;
    if(track.automation)delete track.automation.volume;
  }
  if(a.pan!==undefined) {
    if(Array.isArray(a.pan)) (track.automation??={}).pan=a.pan;
    else {track.pan=a.pan;if(track.automation)delete track.automation.pan;}
  }
  if(a.fade_in_out) {
    track.fade_in_ms=a.fade_in_out.in_ms;track.fade_out_ms=a.fade_in_out.out_ms;
    track.fade_curve=a.fade_in_out.curve;
  }
  for(const k of ["pitch_shift","ducking","muted"] as const) if(a[k]!==undefined) Object.assign(track,{[k]:a[k]});
  if(a.hard_mute_drop)track.hard_mute_drop=Array.isArray(a.hard_mute_drop)?a.hard_mute_drop:[a.hard_mute_drop];
  if(a.compressor)(track.effects??={}).compressor=a.compressor;
  if(a.audio_filter) {
    const f=a.audio_filter, kind=typeof f==="string"?f:f.type,fx=(track.effects??={});
    const hz=typeof f==="object"&&"frequency_hz" in f?f.frequency_hz:undefined;
    if(kind==="reverb_room") fx.reverb={space:"room",mix:typeof f==="object"&&"mix" in f?f.mix:.25};
    else fx.eq=kind==="telephone_bandpass"?[{type:"highpass",freq:340},{type:"lowpass",freq:3400},{type:"peak",freq:1640,gain_db:3,q:1.4}]
      :kind==="low_pass"?[{type:"lowpass",freq:hz??820}]:[{type:"highpass",freq:hz??630}];
  }
}
defOp({
  name:"audio_and_sfx",group:"studio",
  doc:"Place built-in sfx or a custom src, adjust tracks and clip audio, or master the mix. Times in ms. Trim is [in,out]. Pan, gain and mute ramps are track-relative. peak_align_ms is the target global time.",
  schema:sound,
  async run(ctx,a){
    if(a.action==="loudness_master") {
      ctx.p.loudness_master={target_lufs:a.target_lufs,true_peak_dbtp:a.true_peak_dbtp};return;
    }
    if(a.action==="clip_audio"){
      const loc=mustType(ctx.p,a.item_id,"video");
      automate(loc.item.audio??={},a);
      ctx.modified.add(loc.shot.id);return a.item_id;
    }
    let track:Sound;
    if(a.action==="edit")track=mustSound(ctx.p,a.sound_id);
    else {
      let src=a.src;
      if(a.action==="sfx_place"&&a.sfx){
        if(!ctx.root)throw new Error("procedural audio needs a project directory");
        src=studioHit(ctx.root,a.sfx,a.variation_seed??0);
      }
      if(!src)throw new Error("specify sfx or src");
      track={id:a.id??ctx.fresh("sound"),src,category:a.action==="sfx_place"?"sfx":a.category,start_ms:0};
      ctx.p.sounds.push(track);
    }
    if(a.trim) {
      if(a.trim[0]>=a.trim[1])throw new Error("empty audio trim");
      [track.trim_start_ms,track.trim_end_ms]=a.trim;
    }
    if(a.start_ms!==undefined&&a.peak_align_ms!==undefined)throw new Error("choose start_ms or peak_align_ms");
    if(a.start_ms!==undefined||a.peak_align_ms!==undefined){
      delete track.anchor_shot_id;delete track.anchor_offset_ms;
      track.start_ms=a.peak_align_ms??a.start_ms!;
      track.align=a.peak_align_ms!==undefined?"peak":"start";
    }
    if(track.align==="peak") track.peak_ms=(await ctx.oracle.peak(track.src,track.trim_start_ms,track.trim_end_ms)).peak_ms;
    if(a.loop_bed!==undefined)track.loop=a.loop_bed;
    automate(track,a);
    return track.id;
  }
});
