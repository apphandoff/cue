//! The motion solver (01 §6): evaluates every node's animated state and every beat's camera at
//! an output time. Pure, deterministic, frame-rate independent: state is a function of
//! (IR, t, tracks), never of the previous frame (00 invariant 3, one graph two clocks).

use cue_contracts::doc::node::{AnimProp, ArrangeKind, Dir, Rig};
use cue_contracts::doc::values::Drift;
use cue_contracts::time::Ticks;
use cue_doc::ir::{IrBeat, IrEase, IrMotion, IrNode, IrPreset, IrValue};
use cue_doc::library::{Library, Spring};

use crate::noise::fbm1;

/// Where anchors are at a time (the index's tracks, 02 §6), in normalised frame coordinates
/// (u right, v down, 0..1). Implemented by the index reader; frames come from the cut.
pub trait Tracks {
    /// Centre of the anchor's box at source time `src_t`, or `None` when absent.
    fn at(&self, anchor: &str, src_t: Ticks) -> Option<[f64; 2]>;
    /// Identity of the tracking data (a tile-cache key input, 01 §10).
    fn fingerprint(&self) -> cue_contracts::ids::ContentHash;
    /// The anchor's tracked box `[x, y, w, h]` (normalised) at `src_t`, when the data has
    /// boxes: what a view crops and what a path is laid round (v1 §2.1, §2.2).
    fn rect(&self, _anchor: &str, _src_t: Ticks) -> Option<[f64; 4]> {
        None
    }
    /// The picture inside the source's letterbox bars, normalised `[x, y, w, h]`: the engine
    /// fills the frame with it and never reframes past it (v1 §2.5).
    fn content(&self) -> [f64; 4] {
        [0.0, 0.0, 1.0, 1.0]
    }
    /// Every anchor this data tracks (what the critic tests text against, 09 §2).
    fn names(&self) -> Vec<String> {
        Vec::new()
    }
    /// The source picture's display aspect (w/h, after rotation). Normalised coordinates are
    /// measured on the source, so a 16:9 source under a 9:16 frame is cover-cropped at 1:1
    /// pixel aspect, never stretched. `None`: the source has the frame's aspect.
    fn source_aspect(&self) -> Option<f64> {
        None
    }
}

/// The aspect normalised source coordinates are measured in: the source's own, else the frame's.
#[must_use]
pub fn source_aspect(tracks: &dyn Tracks, frame_aspect: f64) -> f64 {
    tracks.source_aspect().filter(|a| a.is_finite() && *a > 0.05).unwrap_or(frame_aspect)
}

/// No tracking data: anchors fall back to their zone or the frame centre.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoTracks;

impl Tracks for NoTracks {
    fn at(&self, _anchor: &str, _src_t: Ticks) -> Option<[f64; 2]> {
        None
    }
    fn fingerprint(&self) -> cue_contracts::ids::ContentHash {
        cue_contracts::ids::ContentHash::of(b"cue.tracks.none")
    }
}

/// The evaluated state of a node at one time. Positions are in scene units: frame height = 1,
/// origin at the frame centre, x right, y up.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct NodeState {
    pub visible: bool,
    pub pos: [f64; 2],
    pub scale: f64,
    pub rotation: f64,
    pub tilt: f64,
    pub opacity: f64,
    pub blur: f64,
    pub glow: f64,
    pub size: Option<f64>,
    /// 0..1 reveal (text and path reveals).
    pub reveal: f64,
    pub trim: (f64, f64),
    pub dash_offset: f64,
    /// Rig verbs.
    pub hinge_deg: f64,
    pub hinge_pivot: [f64; 2],
    pub snap: f64,
    pub snap_from: [f64; 2],
    pub snap_to: [f64; 2],
    pub mask_level: f64,
    pub split: f64,
    /// Yaw, degrees (v1 surface stack).
    pub spin: f64,
    /// Mesh deform amount.
    pub deform: f64,
    /// Procedural mask amount (1 = the whole layer shows).
    pub mask: f64,
    /// Is anything about this node changing at `t` (dead-frame check, motion blur)?
    pub moving: bool,
}

impl Default for NodeState {
    fn default() -> Self {
        Self {
            visible: false,
            pos: [0.0, 0.0],
            scale: 1.0,
            rotation: 0.0,
            tilt: 0.0,
            opacity: 1.0,
            blur: 0.0,
            glow: 0.0,
            size: None,
            reveal: 1.0,
            trim: (0.0, 1.0),
            dash_offset: 0.0,
            hinge_deg: 0.0,
            hinge_pivot: [0.5, 0.5],
            snap: 0.0,
            snap_from: [0.0, 0.0],
            snap_to: [0.0, 0.0],
            mask_level: 0.0,
            split: 0.0,
            spin: 0.0,
            deform: 0.0,
            mask: 1.0,
            moving: false,
        }
    }
}

/// Map normalised frame coordinates to scene units for an aspect `w/h`.
#[must_use]
pub fn to_scene(uv: [f64; 2], aspect: f64) -> [f64; 2] {
    [(uv[0] - 0.5) * aspect, 0.5 - uv[1]]
}

/// The solver for one compiled IR.
#[derive(Debug, Clone, Copy)]
pub struct Solver<'a> {
    pub lib: &'a Library,
    pub aspect: f64,
}

/// A dealt card at deal progress `p` (eased, may overshoot; `raw` is linear time, for fades):
/// offsets on top of the card's own placement (v1 §2.4). Card sizes scale the deal, so a deck of
/// small cards fans as tightly as a deck of big ones.
#[allow(clippy::too_many_arguments)]
fn deal(st: &mut NodeState, kind: ArrangeKind, i: u32, n: u32, spread: f64, p: f64, raw: f64, seed: u64) {
    let c = f64::from(i) - f64::from(n.saturating_sub(1)) / 2.0;
    let r = |k: u64| crate::noise::lattice(seed ^ k, 0);
    let card = st.size.unwrap_or(0.3).max(0.02);
    let k = card / 0.3;
    match kind {
        ArrangeKind::Fan => {
            // the cards turn round a grip below the deck, never past a 110° hand
            let step = (10.0 * spread).min(110.0 / f64::from(n.saturating_sub(1).max(1)));
            let theta = (-c * step * p).to_radians();
            let grip = card * 0.9;
            st.pos[0] -= grip * theta.sin();
            st.pos[1] += grip * (theta.cos() - 1.0);
            st.rotation += theta.to_degrees();
            st.tilt += 4.0 * p;
        }
        ArrangeKind::Cascade => {
            // a curved run stepping down and bowing out: each card flies in from above and
            // outside (the side the deck bows toward), turning as it lands, so the deck peels
            // out along a curve beside the speaker (the reference reels' card cascades)
            // a deck set right of centre is mirrored: it bows and flies in from the right
            // edge, the edge nearest it, so the cascade never crosses the speaker
            let m = if st.pos[0] > 0.0 { -1.0 } else { 1.0 };
            let bow = c * c * 0.018 * spread * k;
            let target = [m * (c * 0.03 * spread * k - bow), -c * 0.105 * spread * k];
            let from = [target[0] - m * 0.32 * k, target[1] + 0.42 * k];
            let q = 1.0 - p;
            // the flight bows outward on a curve (a quadratic Bezier through a control point
            // past the outside edge), never a straight slide
            let bend = (std::f64::consts::PI * q).sin();
            st.pos[0] += target[0] + (from[0] - target[0]) * q - m * 0.10 * k * bend;
            st.pos[1] += target[1] + (from[1] - target[1]) * q + 0.03 * k * bend;
            st.rotation += m * (c * 3.5 + 28.0 * q);
            st.spin += m * 16.0 * spread.min(1.5) * (0.4 + 0.6 * q);
            st.tilt += 22.0 * q;
            st.opacity *= (raw * 4.0).clamp(0.0, 1.0);
        }
        ArrangeKind::Tumble => {
            // thrown from above the frame, turning in all three axes, settling slightly askew
            let target = [c * 0.12 * spread * k + r(1) * 0.02 * k, r(2) * 0.03 * k];
            let from = [target[0] + r(4) * 0.25, 1.25];
            st.pos[0] += from[0] + (target[0] - from[0]) * p;
            st.pos[1] += from[1] + (target[1] - from[1]) * p;
            let (rot0, rot1) = (r(5) * 220.0, r(3) * 12.0);
            st.rotation += rot0 + (rot1 - rot0) * p;
            st.tilt += r(6) * 75.0 * (1.0 - p);
            st.spin += r(7) * 110.0 * (1.0 - p);
        }
        ArrangeKind::Diorama => {
            // layers from back (first) to front (last) drift against each other: a truck past
            // a paper diorama, the front layers moving most and growing a little
            let d = if n > 1 { f64::from(i) / f64::from(n - 1) - 0.5 } else { 0.0 };
            let travel = 0.16 * spread;
            let m = 2.0 * p - 1.0;
            st.pos[0] += d * travel * m;
            st.pos[1] += d * travel * 0.15 * m;
            st.scale *= 1.0 + d * 0.08 * spread * p;
        }
    }
}

fn progress(t: Ticks, start: Ticks, dur: Ticks) -> f64 {
    if dur.0 <= 0 {
        return if t >= start { 1.0 } else { 0.0 };
    }
    ((t.0 - start.0) as f64 / dur.0 as f64).clamp(0.0, 1.0)
}

impl Solver<'_> {
    pub fn curve(&self, name: &str, p: f64) -> f64 {
        // names were resolved by cue-doc; an absent curve cannot reach the solver
        self.lib.curves.get(name).map_or(p, |c| c.eval(p))
    }

    fn eased(&self, e: &IrEase, t: Ticks, start: Ticks, dur: Ticks) -> f64 {
        let p = progress(t, start, dur);
        match e {
            IrEase::Curve(n) => self.curve(n, p),
            IrEase::Spring(s) => s.eval((t - start).as_secs_f64().max(0.0), 0.0),
            IrEase::LinearOpacityRamp | IrEase::ConstantSpeed => p,
        }
    }

    fn preset(&self, p: &IrPreset, t: Ticks, st: &mut NodeState, entering: bool) {
        let prog = progress(t, p.start, p.dur);
        let active = t >= p.start && t < p.start + p.dur;
        // before an entry or after an exit the end state holds
        let v = self.curve(&p.curve, prog);
        for (k, [a, b]) in &p.props {
            let x = a + (b - a) * v;
            match k.as_str() {
                "opacity" => st.opacity *= x.clamp(0.0, 1.0),
                "blur" => st.blur += x.max(0.0),
                "scale" => st.scale *= x,
                "dx" => st.pos[0] += x,
                "dy" => st.pos[1] -= x, // preset dy is screen-down positive
                "tilt" => st.tilt += x,
                "reveal" => st.reveal = st.reveal.min(x.clamp(0.0, 1.0)),
                _ => {}
            }
        }
        if active {
            st.moving = true;
        }
        let _ = entering;
    }

    fn anchor_pos(&self, n: &IrNode, t: Ticks, beat: Option<&IrBeat>, tracks: &dyn Tracks) -> [f64; 2] {
        let Some(a) = &n.anchor else { return [0.0, 0.0] };
        if let Some(z) = a.zone {
            // a free zone is measured on the source: it sits where the plate at rest puts it
            // (inside a letterbox's cover), and holds still while a rig reframes
            let rest = beat.map_or_else(|| self.rest_plate(tracks), |b| self.beat_rest(b, tracks));
            return plate_point(rest, to_scene([z[0] + z[2] / 2.0, z[1] + z[3] / 2.0], source_aspect(tracks, self.aspect)));
        }
        let name = a.name.as_str();
        if name == "frame.center" {
            return [0.0, 0.0];
        }
        // lag: the follower reads the track `lag` seconds late (a critically damped follow)
        let src_t = beat.map_or(t, |b| b.src.start + (t - b.span.start)) - Ticks::from_secs_f64(n.lag);
        let p = tracks.at(name, src_t).map_or([0.0, 0.0], |uv| to_scene(uv, source_aspect(tracks, self.aspect)));
        // a reframed shot carries what was tracked on it
        match beat {
            Some(b) => plate_point(self.plate(b, t, tracks), p),
            None => plate_point(self.rest_plate(tracks), p),
        }
    }

    /// The plate at rest: the source's content box (inside any letterbox bars) centred and
    /// scaled to cover the frame.
    #[must_use]
    pub fn rest_plate(&self, tracks: &dyn Tracks) -> [f64; 4] {
        let [cx, cy, cw, ch] = tracks.content();
        let (cw, ch) = (cw.clamp(0.2, 1.0), ch.clamp(0.2, 1.0));
        let sa = source_aspect(tracks, self.aspect);
        let c = to_scene([cx + cw / 2.0, cy + ch / 2.0], sa);
        // cover: the content box (cw*sa wide, ch tall in source scene units) fills the frame
        [c[0], c[1], 0.0, (self.aspect / (cw * sa)).max(1.0 / ch)]
    }

    /// The plate at rest for one beat. When the cover crop discards part of a wider source's
    /// width (a 16:9 shot in a 9:16 frame), the kept window frames the subject: it slides
    /// across the content box to the head's mean place over the beat, never past the picture.
    /// A source that fits the frame's width keeps the content box's centre.
    #[must_use]
    pub fn beat_rest(&self, b: &IrBeat, tracks: &dyn Tracks) -> [f64; 4] {
        let rest = self.rest_plate(tracks);
        let [ox, oy, roll, scale] = rest;
        let [_, _, cw, _] = tracks.content();
        let sa = source_aspect(tracks, self.aspect);
        // half the content box's width and half the frame's width, both in plate units
        let (hx, fx) = (cw.clamp(0.2, 1.0) * sa / 2.0, self.aspect / 2.0 / scale);
        let room = hx - fx;
        if room <= 1e-6 {
            return rest;
        }
        let span = (b.src.end - b.src.start).as_secs_f64().max(0.0);
        let mut xs = Vec::with_capacity(5);
        for i in 0..5 {
            let st = b.src.start + Ticks::from_secs_f64(span * (0.1 + 0.2 * f64::from(i)));
            if let Some(uv) = tracks.at("subject.head", st).or_else(|| tracks.at("subject.face", st)) {
                xs.push(to_scene(uv, sa)[0]);
            }
        }
        if xs.is_empty() {
            return rest;
        }
        let mean = xs.iter().sum::<f64>() / xs.len() as f64;
        [ox + (mean - ox).clamp(-room, room), oy, roll, scale]
    }

    /// How a beat's camera reframes the source plate at `t`: pan x, pan y (scene units, the
    /// plate point that lands on the frame centre), roll (degrees) and scale. At rest the
    /// content box covers the frame; a follow or a headlock pans and turns inside it.
    #[must_use]
    pub fn plate(&self, b: &IrBeat, t: Ticks, tracks: &dyn Tracks) -> [f64; 4] {
        let rest = self.beat_rest(b, tracks);
        let [ox, oy, _, scale] = self.rest_plate(tracks);
        let Some(cam) = &b.camera.authored else { return rest };
        let src = |t: Ticks| b.src.start + (t - b.span.start);
        let sa = source_aspect(tracks, self.aspect);
        let at = |a: &str, st: Ticks| tracks.at(a, st).map(|uv| to_scene(uv, sa));
        let (dolly, [px, py], roll) = match &cam.rig {
            Rig::Follow { anchor, lag, stiffness } => {
                // an operator keeping the anchor framed: late, and only part of the way
                let Some(a) = at(anchor.as_str(), src(t) - Ticks::from_secs_f64(*lag)) else { return rest };
                let k = (stiffness / 240.0).clamp(0.2, 0.9);
                (FOLLOW_PUSH, [ox + (a[0] - ox) * k, oy + (a[1] - oy) * k], 0.0)
            }
            Rig::Headlock { anchor, amount } => {
                let (Some(a), Some(a0)) = (at(anchor.as_str(), src(t)), at(anchor.as_str(), b.src.start)) else {
                    return rest;
                };
                // level: the eye line's turn since the beat began, undone
                let eye_angle = |st: Ticks| {
                    let (l, r) = (at("subject.eye.l", st)?, at("subject.eye.r", st)?);
                    Some((r[1] - l[1]).atan2(r[0] - l[0]).to_degrees())
                };
                let roll = match (eye_angle(src(t)), eye_angle(b.src.start)) {
                    (Some(e), Some(e0)) => -((e - e0 + 540.0).rem_euclid(360.0) - 180.0).clamp(-HEADLOCK_ROLL, HEADLOCK_ROLL),
                    _ => 0.0,
                };
                // the plate point under the frame centre that puts the anchor back where it
                // sat at rest when the beat began
                let (s, c) = (-roll).to_radians().sin_cos();
                let d0 = [a0[0] - rest[0], a0[1] - rest[1]];
                let r0 = [d0[0] * c - d0[1] * s, d0[0] * s + d0[1] * c];
                (*amount, [a[0] - r0[0], a[1] - r0[1]], roll)
            }
            _ => return rest,
        };
        // never past the picture (no frame edge, no letterbox bar may show): the turned
        // frame's bounding box, in plate units, must sit inside the content box; the roll
        // takes its share first (capped to what fits) and the pan gets the rest
        let m = scale / (1.0 - dolly).max(0.2);
        // the push is the plate's: it magnifies the footage and its tracks only
        let [_, _, cw, ch] = tracks.content();
        let (hx, hy) = (cw.clamp(0.2, 1.0) * self.aspect / 2.0, ch.clamp(0.2, 1.0) / 2.0);
        let bound = |r: f64| {
            let (s, c) = r.abs().to_radians().sin_cos();
            ((self.aspect / 2.0 * c + 0.5 * s) / m, (self.aspect / 2.0 * s + 0.5 * c) / m)
        };
        let fits = |r: f64| {
            let (bx, by) = bound(r);
            bx <= hx * 0.985 && by <= hy * 0.985
        };
        let mut roll = roll;
        for _ in 0..12 {
            if fits(roll) {
                break;
            }
            roll *= 0.7;
        }
        if !fits(roll) {
            roll = 0.0;
        }
        let (bx, by) = bound(roll);
        let (mx, my) = ((hx - bx).max(0.0), (hy - by).max(0.0));
        [ox + (px - ox).clamp(-mx, mx), oy + (py - oy).clamp(-my, my), roll, m]
    }

    /// Evaluate a node at output time `t`.
    #[must_use]
    pub fn node(&self, n: &IrNode, t: Ticks, beat: Option<&IrBeat>, tracks: &dyn Tracks) -> NodeState {
        let mut st = NodeState { visible: n.span.contains(t), ..NodeState::default() };
        let rest = self.anchor_pos(n, t, beat, tracks);
        st.pos = [rest[0] + n.offset[0], rest[1] + n.offset[1]];
        st.scale = n.scale;
        st.rotation = n.rotation;
        st.tilt = n.tilt;
        st.opacity = n.opacity;
        st.blur = n.blur;
        st.glow = n.glow;
        st.size = n.size;
        st.spin = n.surface.spin;
        st.deform = n.surface.deform.map_or(0.0, |d| d.1);
        st.mask = n.surface.mask.as_ref().map_or(1.0, |m| m.amount);
        if let Some(p) = &n.enter {
            self.preset(p, t, &mut st, true);
        }
        if let Some(p) = &n.exit
            && t >= p.start
        {
            self.preset(p, t, &mut st, false);
        }
        let secs = t.as_secs_f64();
        for m in &n.motions {
            match m {
                IrMotion::Animate { prop, from, to, ease, start, dur } => {
                    if t < *start {
                        if let Some(f) = from {
                            apply(&mut st, *prop, f, 1.0, rest, self.aspect, tracks, t);
                        }
                        continue;
                    }
                    let v = self.eased(ease, t, *start, *dur);
                    if let Some(f) = from {
                        apply(&mut st, *prop, f, 1.0 - v, rest, self.aspect, tracks, t);
                        apply(&mut st, *prop, to, v, rest, self.aspect, tracks, t);
                    } else {
                        apply(&mut st, *prop, to, v, rest, self.aspect, tracks, t);
                    }
                    if t < *start + *dur {
                        st.moving = true;
                    }
                }
                IrMotion::Spring { prop, to, spring, velocity, start } => {
                    let dt = (t - *start).as_secs_f64();
                    let v = if dt <= 0.0 { 0.0 } else { spring.eval(dt, *velocity) };
                    apply(&mut st, *prop, to, v, rest, self.aspect, tracks, t);
                    if dt > 0.0 && dt < spring.settle_time(0.001) {
                        st.moving = true;
                    }
                }
                IrMotion::Wiggle { prop, freq, amp, octaves, seed } => {
                    let w = fbm1(*seed, secs * freq, *octaves) * amp;
                    match prop {
                        AnimProp::Position => {
                            st.pos[0] += w;
                            st.pos[1] += fbm1(seed ^ 0x5bd1_e995, secs * freq, *octaves) * amp;
                        }
                        AnimProp::Rotation => st.rotation += w * 10.0,
                        AnimProp::Tilt => st.tilt += w * 10.0,
                        AnimProp::Spin => st.spin += w * 10.0,
                        AnimProp::Deform => st.deform += w,
                        AnimProp::Scale => st.scale *= 1.0 + w,
                        AnimProp::Opacity => st.opacity = (st.opacity + w).clamp(0.0, 1.0),
                        _ => {}
                    }
                    st.moving = true;
                }
                IrMotion::FollowPath { .. } => {
                    // path geometry lives in the vector stage; the solver only marks motion
                    st.moving = true;
                }
                IrMotion::Track { .. } => st.moving = true,
                IrMotion::Hinge { pivot, angle, ease, start, dur } => {
                    st.hinge_pivot = *pivot;
                    st.hinge_deg = angle * self.eased(ease, t, *start, *dur);
                    if t >= *start && t < *start + *dur {
                        st.moving = true;
                    }
                }
                IrMotion::Float { amp, freq, seed } => {
                    st.pos[1] += fbm1(*seed, secs * freq, 2) * amp;
                    st.rotation += fbm1(seed ^ 0x27d4_eb2d, secs * freq * 0.8, 1) * 0.6;
                    st.moving = true;
                }
                IrMotion::SnapToSocket { from, to, ease, start, dur } => {
                    st.snap_from = *from;
                    st.snap_to = *to;
                    st.snap = self.eased(ease, t, *start, *dur);
                    if t >= *start && t < *start + *dur {
                        st.moving = true;
                    }
                }
                IrMotion::MaskFill { level, ease, start, dur, .. } => {
                    let v = self.eased(ease, t, *start, *dur);
                    st.mask_level = level.lo + (level.hi - level.lo) * v;
                    if t >= *start && t < *start + *dur {
                        st.moving = true;
                    }
                }
                IrMotion::SplitWipe { ease, start, dur, .. } => {
                    st.split = self.eased(ease, t, *start, *dur);
                    if t >= *start && t < *start + *dur {
                        st.moving = true;
                    }
                }
                IrMotion::Deal { kind, index, count, spread, ease, start, dur, seed } => {
                    let p = self.eased(ease, t, *start, *dur);
                    let raw = progress(t, *start, *dur);
                    deal(&mut st, *kind, *index, *count, *spread, p, raw, *seed);
                    if t >= *start && t < *start + *dur {
                        st.moving = true;
                    }
                }
            }
        }
        if !st.visible {
            st.opacity = 0.0;
            st.moving = false;
        }
        st
    }
}

#[allow(clippy::too_many_arguments)]
fn apply(
    st: &mut NodeState,
    prop: AnimProp,
    v: &IrValue,
    w: f64,
    rest: [f64; 2],
    aspect: f64,
    tracks: &dyn Tracks,
    t: Ticks,
) {
    match (prop, v) {
        (AnimProp::Position, IrValue::Rel { dx, dy }) => {
            st.pos[0] += dx * w;
            st.pos[1] += dy * w;
        }
        (AnimProp::Position, IrValue::Anchor(a)) => {
            let target = tracks.at(a.as_str(), t).map_or([0.0, 0.0], |uv| to_scene(uv, source_aspect(tracks, aspect)));
            st.pos[0] += (target[0] - rest[0]) * w;
            st.pos[1] += (target[1] - rest[1]) * w;
        }
        (AnimProp::Position, IrValue::Num(_)) => {} // raw positions are rejected at the schema
        (p, IrValue::Num(x)) => {
            let x = *x;
            match p {
                AnimProp::Rotation => st.rotation += x * w,
                AnimProp::Tilt => st.tilt += x * w,
                AnimProp::Scale => st.scale *= 1.0 + (x - 1.0) * w,
                AnimProp::Opacity => st.opacity = st.opacity * (1.0 - w) + x * w,
                AnimProp::Size => st.size = Some(st.size.unwrap_or(x) * (1.0 - w) + x * w),
                AnimProp::Blur => st.blur += x * w,
                AnimProp::Glow => st.glow += x * w,
                AnimProp::Reveal => st.reveal = st.reveal * (1.0 - w) + x * w,
                AnimProp::Trim => st.trim.1 = st.trim.1 * (1.0 - w) + x * w,
                AnimProp::Dash => st.dash_offset += x * w,
                AnimProp::Fill => st.mask_level = st.mask_level * (1.0 - w) + x * w,
                AnimProp::Spin => st.spin += x * w,
                AnimProp::Deform => st.deform = st.deform * (1.0 - w) + x * w,
                AnimProp::Mask => st.mask = st.mask * (1.0 - w) + x * w,
                AnimProp::Focus | AnimProp::Morph | AnimProp::Taper | AnimProp::Position => {}
            }
        }
        _ => {}
    }
}

/// The default lens: a 35 mm-equivalent vertical field of view (01 §3).
pub const DEFAULT_FOV_DEG: f64 = 37.849;

/// Camera depth warp: scene z → camera distance `D·e^(−a·z)`, so parallax under a truck is
/// `e^(a·z)`: far (z = −8) moves ≈ 0.3×, subject (z = 0) 1.0×, front (z ≈ 1.2) ≈ 1.2× (01 §3).
pub const DEPTH_WARP: f64 = 0.150_498;

/// Distance of the camera to the z = 0 plane for a field of view (frame height 1 fills it).
#[must_use]
pub fn camera_distance(fov_deg: f64) -> f64 {
    0.5 / (fov_deg.to_radians() / 2.0).tan()
}

/// Camera state for a beat at a time.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CameraState {
    /// Lateral position (scene units) and dolly (fraction of the distance; + = closer).
    pub x: f64,
    pub y: f64,
    pub dolly: f64,
    pub rx: f64,
    pub ry: f64,
    pub rz: f64,
    pub fov: f64,
    /// Focus distance in scene z; `None` = everything sharp.
    pub focus_z: Option<f64>,
    pub aperture: f64,
    /// Angular speed in degrees/s (motion-modulated aberration, motion blur).
    pub angular_speed: f64,
    /// The source plate's reframe (follow, headlock): pan x, pan y (scene units) and roll
    /// (degrees). It moves the footage, the subject and their matte and depth, and every
    /// tracked anchor with them, never the screen-fixed graphics.
    pub plate: [f64; 4],
}

/// The push a follow rig takes for its crop room.
const FOLLOW_PUSH: f64 = 0.08;
/// The most a headlock levels the head, degrees.
const HEADLOCK_ROLL: f64 = 8.0;

/// Where a point on the source plate lands after the plate's reframe (`plate` = pan x, pan y,
/// roll degrees, scale).
#[must_use]
pub fn plate_point(plate: [f64; 4], p: [f64; 2]) -> [f64; 2] {
    let (s, c) = plate[2].to_radians().sin_cos();
    let (x, y) = (p[0] - plate[0], p[1] - plate[1]);
    [(x * c - y * s) * plate[3], (x * s + y * c) * plate[3]]
}

impl Default for CameraState {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            dolly: 0.0,
            rx: 0.0,
            ry: 0.0,
            rz: 0.0,
            fov: DEFAULT_FOV_DEG,
            focus_z: None,
            aperture: 0.0,
            angular_speed: 0.0,
            plate: [0.0, 0.0, 0.0, 1.0],
        }
    }
}

impl Solver<'_> {
    /// Evaluate a beat's camera at `t`, including mandatory ambient drift (01 §4), with its
    /// angular speed from a symmetric difference over ±1/120 s (motion-modulated optics).
    #[must_use]
    pub fn camera(
        &self,
        b: &IrBeat,
        t: Ticks,
        z_of: &dyn Fn(&str) -> Option<f64>,
        tracks: &dyn Tracks,
    ) -> CameraState {
        const DT: i64 = 2000; // 1/120 s in ticks
        let mut c = self.camera_at(b, t, z_of);
        c.plate = self.plate(b, t, tracks);
        let a = self.camera_at(b, Ticks(t.0 - DT), z_of);
        let z = self.camera_at(b, Ticks(t.0 + DT), z_of);
        let d = [z.rx - a.rx, z.ry - a.ry, z.rz - a.rz];
        c.angular_speed = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt() / (2.0 * DT as f64 / 240_000.0);
        c
    }

    fn camera_at(&self, b: &IrBeat, t: Ticks, z_of: &dyn Fn(&str) -> Option<f64>) -> CameraState {
        let mut c = CameraState::default();
        let span = b.camera.span;
        let p = progress(t, span.start, Ticks(span.end.0 - span.start.0));
        let ease_v = |e: Option<&IrEase>| -> f64 {
            match e {
                Some(IrEase::Curve(n)) => self.curve(n, p),
                Some(IrEase::Spring(s)) => s.eval((t - span.start).as_secs_f64().max(0.0), 0.0),
                _ => self.curve("glide", p),
            }
        };
        if let Some(cam) = &b.camera.authored {
            if let Some(f) = cam.fov {
                c.fov = f;
            }
            if let Some(a) = cam.aperture {
                c.aperture = a;
            }
            if let Some(f) = &cam.focus {
                c.focus_z = z_of(f.as_str());
            }
            match &cam.rig {
                Rig::Push { amount, .. } => c.dolly += amount * ease_v(b.camera.ease.as_ref()),
                // a pull starts pushed in and eases back to rest, so it never shows the frame edge
                Rig::Pull { amount, .. } => c.dolly += amount * (1.0 - ease_v(b.camera.ease.as_ref())),
                Rig::Truck { dir, amount, .. } => {
                    let v = amount * ease_v(b.camera.ease.as_ref());
                    match dir {
                        Dir::Left => c.x -= v,
                        Dir::Right => c.x += v,
                        Dir::Up => c.y += v,
                        Dir::Down => c.y -= v,
                    }
                }
                Rig::Orbit { deg, .. } => c.ry += deg * ease_v(b.camera.ease.as_ref()),
                Rig::TiltSettle { deg, .. } => {
                    let s = match b.camera.ease {
                        Some(IrEase::Spring(s)) => s,
                        _ => Spring { stiffness: 170.0, damping: 26.0, mass: 1.0 },
                    };
                    c.rx += deg * (1.0 - s.eval((t - span.start).as_secs_f64().max(0.0), 0.0));
                }
                Rig::Rack { from, to } => {
                    let a = z_of(from.as_str()).unwrap_or(0.0);
                    let bz = z_of(to.as_str()).unwrap_or(0.0);
                    c.focus_z = Some(a + (bz - a) * self.curve("depth", p));
                    if c.aperture == 0.0 {
                        c.aperture = 2.0;
                    }
                }
                Rig::Whip { dir } => {
                    // a whip lives in the last 6 frames of the beat (with its transition)
                    let tail = (p - 0.85).max(0.0) / 0.15;
                    let v = self.curve("counter-sweep", tail) * 35.0;
                    match dir {
                        Dir::Left => c.ry -= v,
                        Dir::Right => c.ry += v,
                        Dir::Up => c.rx += v,
                        Dir::Down => c.rx -= v,
                    }
                }
                Rig::Topdown { .. } => c.rx = -90.0,
                // the reframe is the plate's alone (`Solver::plate`, from the tracks), its push
                // included: the footage and what is tracked on it move, the screen-fixed
                // graphics never do
                Rig::Follow { .. } | Rig::Headlock { .. } => {}
            }
        }
        if let Drift::Breath = b.camera.drift {
            // 0.3–0.8% slow push across the beat, plus a 0.1° sway
            let push = 0.003 + 0.005 * (0.5 + 0.5 * crate::noise::noise1(b.camera.seed, 0.37));
            c.dolly += push * self.curve("glide", p);
            c.rz += 0.1 * fbm1(b.camera.seed ^ 0x9e37, t.as_secs_f64() * 0.25, 2);
        }
        c
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_deal_fans_symmetrically_and_a_tumble_lands() {
        let at = |kind, i, p| {
            let mut st = NodeState { size: Some(0.3), ..NodeState::default() };
            deal(&mut st, kind, i, 5, 1.0, p, p, 42);
            st
        };
        // stacked before the deal, opened after it: the outer cards mirror each other
        assert!(at(ArrangeKind::Fan, 0, 0.0).rotation.abs() < 1e-12);
        let (l, r) = (at(ArrangeKind::Fan, 0, 1.0), at(ArrangeKind::Fan, 4, 1.0));
        assert!((l.rotation + r.rotation).abs() < 1e-9 && l.rotation > 10.0);
        assert!((l.pos[0] + r.pos[0]).abs() < 1e-9 && l.pos[0] < 0.0);
        // a tumble starts above the frame and settles near the deck, slightly askew
        let (a, b) = (at(ArrangeKind::Tumble, 2, 0.0), at(ArrangeKind::Tumble, 2, 1.0));
        assert!(a.pos[1] > 1.0 && b.pos[1].abs() < 0.05 && b.rotation.abs() <= 12.0 && b.tilt.abs() < 1e-9);
        // a cascade card is invisible until its drop begins
        assert!(at(ArrangeKind::Cascade, 1, 0.0).opacity < 1e-9);
    }

    #[test]
    fn a_plate_point_round_trips_pan_and_roll() {
        let p = plate_point([0.1, -0.05, 90.0, 2.0], [0.3, 0.2]);
        // pan first, then a quarter turn counter-clockwise, then the scale
        assert!((p[0] + 0.5).abs() < 1e-12 && (p[1] - 0.4).abs() < 1e-12, "{p:?}");
        assert_eq!(plate_point([0.0, 0.0, 0.0, 1.0], [0.4, -0.1]), [0.4, -0.1]);
    }

    #[test]
    fn a_landscape_source_is_cover_cropped_never_stretched() {
        struct Wide([f64; 4]);
        impl Tracks for Wide {
            fn at(&self, _: &str, _: Ticks) -> Option<[f64; 2]> {
                None
            }
            fn fingerprint(&self) -> cue_contracts::ids::ContentHash {
                cue_contracts::ids::ContentHash::of(b"wide")
            }
            fn content(&self) -> [f64; 4] {
                self.0
            }
            fn source_aspect(&self) -> Option<f64> {
                Some(16.0 / 9.0)
            }
        }
        let lib = Library::default();
        let s = Solver { lib: &lib, aspect: 9.0 / 16.0 };
        // full picture: height fills, the sides crop, one source pixel stays square
        let r = s.rest_plate(&Wide([0.0, 0.0, 1.0, 1.0]));
        assert!((r[3] - 1.0).abs() < 1e-12, "{r:?}");
        // a 0.1-wide, 0.1-tall source box keeps its 16:9 shape on the frame
        let (a, b) = (plate_point(r, to_scene([0.4, 0.4], 16.0 / 9.0)), plate_point(r, to_scene([0.5, 0.5], 16.0 / 9.0)));
        assert!((((b[0] - a[0]) / (a[1] - b[1])) - 16.0 / 9.0).abs() < 1e-9);
        // letterboxed (bars top and bottom): the content box still covers, at its own aspect
        let r = s.rest_plate(&Wide([0.0, 0.1, 1.0, 0.8]));
        assert!((r[3] - 1.25).abs() < 1e-12, "{r:?}");
        // a portrait frame of a portrait source is unchanged
        let p = Solver { lib: &lib, aspect: 9.0 / 16.0 }.rest_plate(&NoTracks);
        assert_eq!(p, [0.0, 0.0, 0.0, 1.0]);
    }

    #[test]
    fn a_wide_source_keeps_the_subject_in_the_kept_window() {
        struct Wide(f64);
        impl Tracks for Wide {
            fn at(&self, a: &str, _: Ticks) -> Option<[f64; 2]> {
                (a == "subject.head").then_some([self.0, 0.3])
            }
            fn fingerprint(&self) -> cue_contracts::ids::ContentHash {
                cue_contracts::ids::ContentHash::of(b"wide-head")
            }
            fn content(&self) -> [f64; 4] {
                [0.0, 0.0, 1.0, 1.0]
            }
            fn source_aspect(&self) -> Option<f64> {
                Some(16.0 / 9.0)
            }
        }
        let lib = Library::default();
        let s = Solver { lib: &lib, aspect: 9.0 / 16.0 };
        let b = IrBeat {
            id: cue_contracts::ids::BeatId::parse("b01").expect("beat id"),
            span: cue_doc::ir::Span { start: Ticks(0), end: Ticks(240_000) },
            src: cue_doc::ir::Span { start: Ticks(0), end: Ticks(240_000) },
            archetype: None,
            camera: cue_doc::ir::IrCamera {
                authored: None,
                ease: None,
                drift: Drift::Breath,
                span: cue_doc::ir::Span { start: Ticks(0), end: Ticks(240_000) },
                seed: 0,
            },
            hits: Vec::new(),
        };
        // a speaker left of centre: the window slides to them, scale unchanged (no stretch)
        let r = s.beat_rest(&b, &Wide(0.3));
        assert!((r[0] - (0.3 - 0.5) * 16.0 / 9.0).abs() < 1e-9, "{r:?}");
        assert_eq!(r[3], s.rest_plate(&Wide(0.3))[3]);
        // at the picture's edge the window stops before the frame would leave the source
        let r = s.beat_rest(&b, &Wide(0.0));
        let half_frame = 9.0 / 16.0 / 2.0 / r[3];
        assert!((r[0] - half_frame - (-16.0 / 9.0 / 2.0)).abs() < 1e-9, "{r:?}");
        // the head lands on the frame centre
        let p = plate_point(s.beat_rest(&b, &Wide(0.4)), to_scene([0.4, 0.3], 16.0 / 9.0));
        assert!(p[0].abs() < 1e-9, "{p:?}");
    }

    #[test]
    fn parallax_ratios_match_the_spec() {
        let f = |z: f64| (DEPTH_WARP * z).exp();
        assert!((f(-8.0) - 0.3).abs() < 0.01);
        assert!((f(0.0) - 1.0).abs() < 1e-12);
        assert!((f(1.2) - 1.2).abs() < 0.01);
        assert!((camera_distance(DEFAULT_FOV_DEG) - 1.458).abs() < 0.01);
    }
}
