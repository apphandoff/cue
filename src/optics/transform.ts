import { OpticsError, validatedLight, type ViewLight, type XYZ } from "./model.js";

export interface LightRegistration {
  /** Supported rigid world-to-camera transform. Row-major, using the same scene basis as the receiver. */
  worldToView?: readonly number[];
  /** Anchored subject center and row-major local-to-view rotation. */
  anchor?: { center: readonly number[]; axes: readonly number[] };
}

function transformError(): never {
  throw new OpticsError("light_transform", "The supplied light registration is not a finite rigid transform.",
    {}, "Register a camera or subject pose in the receiver's basis.");
}

function rotation(a: readonly number[]) {
  if (a.length !== 9 || !a.every(Number.isFinite)) transformError();
  for (let i = 0; i < 3; i++) for (let j = i; j < 3; j++) {
    let dot = 0;
    for (let k = 0; k < 3; k++) dot += a[3 * i + k] * a[3 * j + k];
    if (Math.abs(dot - Number(i === j)) > 1e-4) transformError();
  }
  const det = a[0] * (a[4] * a[8] - a[5] * a[7]) + a[1] * (a[5] * a[6] - a[3] * a[8]) + a[2] * (a[3] * a[7] - a[4] * a[6]);
  if (det < 0) transformError();
}

export function toViewLight(light: ViewLight, space: "view" | "world" | "subject", registration: LightRegistration = {}): ViewLight {
  const { emitter, point } = validatedLight(light);
  if (space === "view") return light;
  let center: readonly number[], axes: readonly number[];
  if (space === "world") {
    const t = registration.worldToView;
    if (!t) throw new OpticsError("world_pose_missing", "World-fixed light requires a supported camera pose.",
      {}, "Prepare a supported world transform or author a view-relative light.");
    if (t.length !== 16 || t[12] !== 0 || t[13] !== 0 || t[14] !== 0 || t[15] !== 1) transformError();
    center = [t[3], t[7], t[11]];
    axes = [t[0], t[1], t[2], t[4], t[5], t[6], t[8], t[9], t[10]];
  } else if (space === "subject") {
    const anchor = registration.anchor;
    if (!anchor) throw new OpticsError("subject_anchor_missing", "A subject-space light requires a lifted anchor and local axes.",
      {}, "Select an observed anchor on this subject in the same view.");
    center = anchor.center;
    axes = anchor.axes;
  } else throw new OpticsError("light_space", "Choose view, world or subject for light coordinates.");
  if (!center || center.length !== 3 || !center.every(Number.isFinite)) transformError();
  rotation(axes);
  const v: XYZ = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    v[i] = point ? center[i] : 0;
    for (let j = 0; j < 3; j++) v[i] += axes[i * 3 + j] * emitter[j];
  }
  return point ? { ...light, pos: v } : { ...light, direction: v };
}
