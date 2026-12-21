import { z } from "zod";
import * as M from "./renderer/mat.js";
import type { CameraPose } from "./math.js";

const px=z.number(),unit=z.number().min(0).max(1),ms=z.number().int().nonnegative();
export const ReframeSchema=z.strictObject({
  focus_x:unit.default(.5),focus_y:unit.default(.5),zoom:px.min(1).default(1),
  screen:z.tuple([unit,unit]).optional().describe("Place the normalized source focus at this normalized screen point, limited by available image edges. Defaults to the same point."),
});
const point=z.strictObject({t:ms,pan_x:px,pan_y:px,zoom:px.positive(),rotation_deg:px.optional()});
export const ShutterSchema=z.strictObject({
  shutter_angle:px.min(0).max(360).default(180),
  adaptive_samples:z.union([z.boolean(),z.number().int().min(1).max(32)]).default(true),
  cut_aware_shutter:z.boolean().default(true),
});
export const OpticsSchema=z.strictObject({
  overscan_clamp:z.boolean().default(true),log_zoom:z.boolean().default(true),
  continuous_drift:z.strictObject({speed:px,direction:px.default(0)}).optional(),
  spline_journey:z.array(point).min(2).max(512).optional(),
  handheld_wiggle:z.strictObject({amplitude_px:px.nonnegative(),frequency_hz:px.positive(),seed:px.default(1)}).optional(),
  impact_shake:z.array(z.strictObject({at_ms:ms,intensity_px:px.nonnegative(),decay_ms:px.positive(),direction:px.default(0)})).optional(),
  camera_motion_blur:ShutterSchema.optional(),
});
export const revealGeometry=z.strictObject({
  x:px.optional(),y:px.optional(),width:px.positive().optional(),height:px.positive().optional(),
  angle_deg:px.optional(),corner_radius:px.nonnegative().optional(),strip_count:ms.min(1).max(128).optional(),
  strip_gap_px:px.nonnegative().optional(),points:z.array(z.tuple([px,px])).min(3).max(64).optional(),
});
export const revealShapes=["rectangle","letterbox_bars","circle_ellipse","vertical_strips","horizontal_strips","diagonal_band","multi_panel_grid","custom_polygon","zigzag_tear"] as const;
export const revealBase={
  shape:z.enum(revealShapes).default("rectangle"),geometry_dials:revealGeometry.optional(),feather_px:px.nonnegative().default(0),
  expand_px:px.default(0),invert:z.boolean().default(false),lock_to_screen:z.boolean().default(false),
  edge_fade:z.strictObject({left:px.nonnegative().optional(),right:px.nonnegative().optional(),top:px.nonnegative().optional(),bottom:px.nonnegative().optional()}).optional(),
  travel_direction:z.enum(["left","right","up","down","center_out","custom_angle"]).default("right"),
  travel_angle:px.optional(),strip_stagger_ms:ms.default(0),
  reveal_progress:unit.default(1),start_ms:ms.optional(),duration_ms:ms.positive().optional(),from:unit.optional(),
};

export const moves=["fade","blur","rack_focus","slide","scale_pop","slam","wipe","split_reveal","tile_flash","rotate_swing","flip_3d","typewriter","glitch_snap","wave_float","blink_flicker","path_draw","arc_fan"] as const;
export const motionBase={
  move:z.enum(moves),phase:z.enum(["in","out","hold_loop"]).default("in"),
  direction:z.enum(["left","right","up","down","center","custom_angle"]).default("up"),
  direction_angle:px.optional(),distance:z.union([px,z.string().regex(/^-?[\d.]+%$/)]).optional(),
  from_to_values:z.strictObject({scale_from:px.optional(),scale_to:px.optional(),blur_from:px.optional(),blur_to:px.optional(),rotate_from:px.optional(),rotate_to:px.optional(),opacity_from:unit.optional(),opacity_to:unit.optional()}).optional(),
  duration_ms:ms.positive().default(220),delay_ms:ms.default(0),stagger_delay_ms:ms.default(0),
  stagger_order:z.enum(["forward","reverse","center_out","random"]).default("forward"),
  index:ms.default(0),count:ms.positive().default(1),seed:px.default(1),
  seamless_hold_handoff:z.boolean().default(false),spring_bounce:z.strictObject({stiffness:px.positive(),damping:px.nonnegative(),overshoot:px.nonnegative().default(1)}).optional(),
  motion_blur:z.union([z.boolean(),ShutterSchema]).optional(),
  stop_motion_boil:z.strictObject({hold_fps:px.positive(),jitter_px:px.nonnegative()}).optional(),
  anchor_point:z.tuple([unit,unit]).optional(),
  axis:z.enum(["x","y"]).optional(),micro_shake:px.nonnegative().optional(),
  split_shape:z.enum(["diagonal_band","vertical_strips","horizontal_strips","multi_panel_grid","rectangle"]).optional(),
  unit:z.enum(["word","character","layer"]).optional(),cursor:z.boolean().optional(),
  cycles:px.positive().optional(),spread_angle:px.optional(),feather_px:px.nonnegative().optional(),
};

export function viewMatrix(cam:CameraPose,W:number,H:number):M.M4 {
  const P=cam.perspective;
  return M.chain(M.translate(W/2,H/2),M.persp(P),M.scale(cam.zoom,cam.zoom),M.rotZ(-cam.roll_deg),
    M.translate(0,0,P),M.rotX(-cam.tilt_deg),M.rotY(cam.pan_deg),M.translate(0,0,-cam.distance),
    M.rotX(cam.orbit_y_deg),M.rotY(-cam.orbit_x_deg),M.translate(-cam.x,-cam.y),M.translate(-W/2,-H/2));
}

// Invert the projected stage polygon at each corner. Find the smallest zoom
// covering all corners. Large pans/tilts are attenuated only at the zoom limit.
export function coverCamera(c:CameraPose,W:number,H:number) {
  const margin=0.5;
  const corners=[[0,0],[W,0],[0,H],[W,H]] as [number,number][];
  const covered=()=>{
    const m=viewMatrix(c,W,H);
    const h=M.inv3([m[0],m[4],m[12],m[1],m[5],m[13],m[3],m[7],m[15]]);
    return corners.every(([x,y])=>{
      const d=h[6]*x+h[7]*y+h[8];
      if(d<=1e-7) return false;
      const u=(h[0]*x+h[1]*y+h[2])/d,v=(h[3]*x+h[4]*y+h[5])/d;
      return u>=margin && v>=margin && u<=W-margin && v<=H-margin;
    });
  };
  if(covered()) return;
  const from=c.zoom;
  c.zoom=Math.max(from,4);
  for(let i=0;i<30&&!covered();i++){
    c.x*=0.7;c.y*=0.7;c.tilt_deg*=0.7;c.pan_deg*=0.7;
    c.orbit_x_deg*=0.7;c.orbit_y_deg*=0.7;
  }
  let low=from,high=c.zoom;
  for(let i=0;i<15;i++){c.zoom=(low+high)/2;if(covered())high=c.zoom;else low=c.zoom;}
  c.zoom=Math.ceil(high*1000)/1000;
}
