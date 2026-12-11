//! The craft kit (01 §9): thirteen native components backed by engine primitives, the six
//! tactile micro-primitives (§9.1) and the seven diagram-kit primitives (§9.2).
//!
//! Each primitive is a component like any other: a manifest in `library/components/<id>.kdl`
//! declares its slots, dials and authored layers, so canvas forks it (`from="diagram-morph"`)
//! and `place` fills it. What a manifest cannot say without coordinates (where the third orbit
//! badge sits, how a 2×2 splits, where a dimension line runs) is computed here: [`expand`]
//! lays the primitive out from its slots and dials into [`Piece`]s placed relative to the
//! instance's anchor, in frame heights. No model ever writes one of these numbers (05 §4).
//!
//! Pieces use palette tokens and type roles by name; the resolver resolves them against the
//! template like authored nodes, so a missing token is `E_TOKEN_MISSING`, not a silent colour.
//! Every random choice is seeded from the instance id (00 invariant 3).

use std::collections::BTreeMap;
use std::f64::consts::{FRAC_PI_2, TAU};

use cue_contracts::doc::node::{AnimProp, Camera, Dir, Rig, SlotValue, VectorProps};
use cue_contracts::doc::values::{Drift, Ease, Range};
use cue_contracts::ids::Name;

use crate::ir::{AirKind, IrValue, KitDraw, TextKit, seed};

/// The thirteen kit primitives, in spec order (01 §9.1, §9.2).
pub const PRIMITIVES: [&str; 13] = [
    "tape-label",
    "odometer",
    "frame-wrap",
    "particles-air",
    "graph-line",
    "type-cursor",
    "orbit-ring",
    "diagram-morph",
    "matrix-2x2",
    "callout-measure",
    "timeline-rail",
    "path-draw",
    "halo-dial",
];

/// The manifest of a kit primitive (`library/components/<id>.kdl`).
#[must_use]
pub fn manifest(id: &str) -> Option<&'static str> {
    Some(match id {
        "tape-label" => include_str!("../../../library/components/tape-label.kdl"),
        "odometer" => include_str!("../../../library/components/odometer.kdl"),
        "frame-wrap" => include_str!("../../../library/components/frame-wrap.kdl"),
        "particles-air" => include_str!("../../../library/components/particles-air.kdl"),
        "graph-line" => include_str!("../../../library/components/graph-line.kdl"),
        "type-cursor" => include_str!("../../../library/components/type-cursor.kdl"),
        "orbit-ring" => include_str!("../../../library/components/orbit-ring.kdl"),
        "diagram-morph" => include_str!("../../../library/components/diagram-morph.kdl"),
        "matrix-2x2" => include_str!("../../../library/components/matrix-2x2.kdl"),
        "callout-measure" => include_str!("../../../library/components/callout-measure.kdl"),
        "timeline-rail" => include_str!("../../../library/components/timeline-rail.kdl"),
        "path-draw" => include_str!("../../../library/components/path-draw.kdl"),
        "halo-dial" => include_str!("../../../library/components/halo-dial.kdl"),
        _ => return None,
    })
}

/// The primitive a component is backed by: itself, or the primitive it was forked from.
#[must_use]
pub fn primitive_of(id: &str, from: Option<&str>) -> Option<&'static str> {
    PRIMITIVES.iter().copied().find(|p| *p == id || Some(*p) == from)
}

/// What a primitive is laid out from.
#[allow(missing_debug_implementations)]
pub struct KitIn<'a> {
    /// The instance's node id (seeds).
    pub node: &'a str,
    pub slots: &'a BTreeMap<String, SlotValue>,
    /// Numeric dials, clamped and defaulted by the resolver.
    pub nums: &'a BTreeMap<String, f64>,
    pub beat_secs: f64,
    /// Width / height of an image resource (`@res:…`), when it resolves.
    pub aspect: &'a dyn Fn(&str) -> Option<f64>,
}

/// What a piece is.
#[derive(Debug, Clone, PartialEq)]
pub enum Body {
    /// A vector path starting at `start`, in frame heights relative to the piece's position.
    Shape {
        start: [f64; 2],
        segments: Vec<[f64; 6]>,
        stroke: Option<&'static str>,
        fill: Option<&'static str>,
        vector: VectorProps,
        head: bool,
    },
    Text { role: &'static str, text: String, kit: Option<TextKit> },
    /// A media slot's image as a prop card.
    Image { res: String, shadow: bool },
    Draw(KitDraw),
}

/// A motion, timed in seconds from the instance's start.
#[derive(Debug, Clone, PartialEq)]
pub enum Mo {
    Anim { prop: AnimProp, from: Option<IrValue>, to: IrValue, curve: &'static str, at: f64, dur: f64 },
    /// Constant-speed progress (typing): the pen's speed, not a visible move's easing.
    Steady { prop: AnimProp, from: f64, to: f64, at: f64, dur: f64 },
    Spring { prop: AnimProp, to: f64, spring: &'static str, at: f64 },
    Wiggle { prop: AnimProp, freq: f64, amp: f64, octaves: u32 },
}

/// One laid-out piece of a primitive.
#[derive(Debug, Clone, PartialEq)]
pub struct Piece {
    /// Layer name; the child id is `<beat>.<role>-<name>[.<n>]`.
    pub name: &'static str,
    pub idx: Option<u32>,
    pub body: Body,
    /// From the instance's anchored position, frame heights, y up.
    pub offset: [f64; 2],
    /// Added to the instance's z.
    pub dz: f64,
    pub scale: f64,
    pub rotation: f64,
    pub opacity: f64,
    /// Text size or image height, frame heights.
    pub size: Option<f64>,
    pub glow: f64,
    pub blur: f64,
    pub tint: Option<&'static str>,
    pub motions: Vec<Mo>,
}

impl Piece {
    fn new(name: &'static str, body: Body) -> Piece {
        Piece {
            name,
            idx: None,
            body,
            offset: [0.0, 0.0],
            dz: 0.0,
            scale: 1.0,
            rotation: 0.0,
            opacity: 1.0,
            size: None,
            glow: 0.0,
            blur: 0.0,
            tint: None,
            motions: Vec::new(),
        }
    }
    fn at(mut self, p: [f64; 2]) -> Piece {
        self.offset = p;
        self
    }
    fn n(mut self, i: usize) -> Piece {
        self.idx = Some(i as u32);
        self
    }
    fn tint(mut self, t: &'static str) -> Piece {
        self.tint = Some(t);
        self
    }
    fn size(mut self, s: f64) -> Piece {
        self.size = Some(s);
        self
    }
    fn dz(mut self, z: f64) -> Piece {
        self.dz = z;
        self
    }
    fn mo(mut self, m: Mo) -> Piece {
        self.motions.push(m);
        self
    }
    /// Appear: opacity 0 → 1 on `glide`.
    fn fade_in(self, at: f64, dur: f64) -> Piece {
        self.mo(Mo::Anim {
            prop: AnimProp::Opacity,
            from: Some(IrValue::Num(0.0)),
            to: IrValue::Num(1.0),
            curve: "glide",
            at,
            dur,
        })
    }
    /// Pop in on the `pop` spring from nothing (the spring overshoots, then settles).
    fn pop(mut self, at: f64) -> Piece {
        self.scale *= 0.01;
        self.mo(Mo::Spring { prop: AnimProp::Scale, to: 100.0, spring: "pop", at })
    }
    /// Draw on: trim end 0 → 1.
    fn draw_on(self, at: f64, dur: f64) -> Piece {
        self.mo(Mo::Anim {
            prop: AnimProp::Trim,
            from: Some(IrValue::Num(0.0)),
            to: IrValue::Num(1.0),
            curve: "glide",
            at,
            dur,
        })
    }
}

/// A laid-out primitive.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct KitOut {
    pub pieces: Vec<Piece>,
    /// The beat camera the primitive brings (used when the beat has none).
    pub camera: Option<Camera>,
}

// ── slots and dials ────────────────────────────────────────────────────────────────────────

fn one(k: &KitIn<'_>, name: &str) -> Option<String> {
    match k.slots.get(name)? {
        SlotValue::One(s) => Some(s.clone()),
        SlotValue::List(v) => v.first().cloned(),
    }
}

fn list(k: &KitIn<'_>, name: &str) -> Vec<String> {
    match k.slots.get(name) {
        Some(SlotValue::List(v)) => v.clone(),
        Some(SlotValue::One(s)) => s.split('|').map(|x| x.trim().to_owned()).filter(|x| !x.is_empty()).collect(),
        None => Vec::new(),
    }
}

fn numbers(k: &KitIn<'_>, name: &str) -> Result<Vec<f64>, String> {
    list(k, name)
        .iter()
        .flat_map(|s| s.split([',', ' ']).filter(|x| !x.is_empty()).map(str::to_owned).collect::<Vec<_>>())
        .map(|s| s.parse::<f64>().map_err(|_| format!("slot `{name}`: {s:?} is not a number")))
        .collect()
}

fn dial(k: &KitIn<'_>, name: &str, def: f64) -> f64 {
    k.nums.get(name).copied().unwrap_or(def)
}

fn need(k: &KitIn<'_>, name: &str) -> Result<String, String> {
    one(k, name).filter(|s| !s.trim().is_empty()).ok_or_else(|| format!("slot `{name}` is empty"))
}

// ── geometry (frame heights, y up) ────────────────────────────────────────────────────────

type P = [f64; 2];

fn add(a: P, b: P) -> P {
    [a[0] + b[0], a[1] + b[1]]
}
fn sub(a: P, b: P) -> P {
    [a[0] - b[0], a[1] - b[1]]
}
fn mul(a: P, k: f64) -> P {
    [a[0] * k, a[1] * k]
}
fn neg(a: P) -> P {
    [-a[0], -a[1]]
}

/// A straight cubic from `a` to `b`.
fn line_seg(a: P, b: P) -> [f64; 6] {
    let d = sub(b, a);
    let (c1, c2) = (add(a, mul(d, 1.0 / 3.0)), add(a, mul(d, 2.0 / 3.0)));
    [c1[0], c1[1], c2[0], c2[1], b[0], b[1]]
}

/// A polyline through `pts` as (start, segments).
fn polyline(pts: &[P]) -> (P, Vec<[f64; 6]>) {
    let start = pts.first().copied().unwrap_or([0.0, 0.0]);
    (start, pts.windows(2).map(|w| line_seg(w[0], w[1])).collect())
}

/// A closed polygon through `pts`.
fn polygon(pts: &[P]) -> (P, Vec<[f64; 6]>) {
    let mut closed = pts.to_vec();
    if let Some(f) = pts.first() {
        closed.push(*f);
    }
    polyline(&closed)
}

/// A smooth Catmull–Rom curve through `pts`, as cubic segments.
fn smooth(pts: &[P]) -> (P, Vec<[f64; 6]>) {
    let n = pts.len();
    let start = pts.first().copied().unwrap_or([0.0, 0.0]);
    let at = |i: isize| pts[i.clamp(0, n as isize - 1) as usize];
    let mut segs = Vec::new();
    for i in 0..n.saturating_sub(1) {
        let i = i as isize;
        let (p0, p1, p2, p3) = (at(i - 1), at(i), at(i + 1), at(i + 2));
        let c1 = add(p1, mul(sub(p2, p0), 1.0 / 6.0));
        let c2 = sub(p2, mul(sub(p3, p1), 1.0 / 6.0));
        segs.push([c1[0], c1[1], c2[0], c2[1], p2[0], p2[1]]);
    }
    (start, segs)
}

/// A circle of radius `r` around the piece's position (starts at angle 0).
fn circle(r: f64) -> (P, Vec<[f64; 6]>) {
    let k = 0.552_284_749_8 * r;
    (
        [r, 0.0],
        vec![
            [r, k, k, r, 0.0, r],
            [-k, r, -r, k, -r, 0.0],
            [-r, -k, -k, -r, 0.0, -r],
            [k, -r, r, -k, r, 0.0],
        ],
    )
}

/// A `w`×`h` rectangle around the piece's position.
fn rect(w: f64, h: f64) -> (P, Vec<[f64; 6]>) {
    let (x, y) = (w / 2.0, h / 2.0);
    polygon(&[[-x, -y], [x, -y], [x, y], [-x, y]])
}

fn stroke(path: (P, Vec<[f64; 6]>), token: &'static str, width: f64) -> Body {
    Body::Shape {
        start: path.0,
        segments: path.1,
        stroke: Some(token),
        fill: None,
        vector: VectorProps { width: Some(width), ..VectorProps::default() },
        head: false,
    }
}

fn fill(path: (P, Vec<[f64; 6]>), token: &'static str) -> Body {
    Body::Shape {
        start: path.0,
        segments: path.1,
        stroke: None,
        fill: Some(token),
        vector: VectorProps::default(),
        head: false,
    }
}

fn with_vector(mut b: Body, f: impl FnOnce(&mut VectorProps)) -> Body {
    if let Body::Shape { vector, .. } = &mut b {
        f(vector);
    }
    b
}

fn text(role: &'static str, s: &str) -> Body {
    Body::Text { role, text: s.to_owned(), kit: None }
}

/// A deterministic unit value from the instance seed.
fn unit(s: u64, i: u64) -> f64 {
    let mut x = s ^ i.wrapping_mul(0x9e37_79b9_7f4a_7c15);
    x ^= x >> 33;
    x = x.wrapping_mul(0xff51_afd7_ed55_8ccd);
    x ^= x >> 33;
    (x >> 11) as f64 / (1u64 << 53) as f64
}

// ── the primitives ────────────────────────────────────────────────────────────────────────

/// Lay out a primitive from its bound slots and dials.
///
/// # Errors
/// A slot whose content the primitive cannot lay out (a non-numeric series, too few points).
pub fn expand(primitive: &str, k: &KitIn<'_>) -> Result<KitOut, String> {
    match primitive {
        "tape-label" => tape_label(k),
        "odometer" => odometer(k),
        "frame-wrap" => frame_wrap(k),
        "particles-air" => particles_air(k),
        "graph-line" => graph_line(k),
        "type-cursor" => type_cursor(k),
        "orbit-ring" => orbit_ring(k),
        "diagram-morph" => diagram_morph(k),
        "matrix-2x2" => matrix_2x2(k),
        "callout-measure" => callout_measure(k),
        "timeline-rail" => timeline_rail(k),
        "path-draw" => path_draw(k),
        "halo-dial" => halo_dial(k),
        other => Err(format!("`{other}` is not a kit primitive")),
    }
}

/// Slapped on: a short overshoot down to rest.
fn slap(p: Piece) -> Piece {
    p.mo(Mo::Anim {
        prop: AnimProp::Scale,
        from: Some(IrValue::Num(1.14)),
        to: IrValue::Num(1.0),
        curve: "smart-overshoot",
        at: 0.0,
        dur: 0.4,
    })
    .fade_in(0.0, 0.12)
}

fn tape_label(k: &KitIn<'_>) -> Result<KitOut, String> {
    let s = need(k, "text")?;
    let size = dial(k, "size", 1.0);
    let tilt = dial(k, "tilt", -3.0);
    let chars = s.chars().count() as f64;
    let (w, h) = (0.05 * size + 0.0235 * chars * size, 0.064 * size);
    let mut tape = Piece::new("tape", Body::Draw(KitDraw::Tape { w, h, seed: seed(k.node, "tape") })).tint("ink");
    tape.rotation = tilt;
    let mut label = Piece::new("text", text("mono", &s)).tint("paper").size(0.036 * size).dz(0.002);
    label.rotation = tilt;
    Ok(KitOut { pieces: vec![slap(tape), slap(label)], camera: None })
}

fn odometer(k: &KitIn<'_>) -> Result<KitOut, String> {
    let number = need(k, "number")?;
    if !number.chars().any(|c| c.is_ascii_digit()) {
        return Err(format!("slot `number`: {number:?} has no digits to roll"));
    }
    let from = one(k, "from").unwrap_or_else(|| "0".into());
    let size = dial(k, "size", 0.7);
    let dur = dial(k, "duration", 1.4);
    let p = Piece::new(
        "digits",
        Body::Text { role: "display", text: number, kit: Some(TextKit::Odometer { from, turns: dial(k, "turns", 1.0) }) },
    )
    .tint("ink")
    .size(0.12 * size)
    .mo(Mo::Anim {
        prop: AnimProp::Reveal,
        from: Some(IrValue::Num(0.0)),
        to: IrValue::Num(1.0),
        curve: "counter-sweep",
        at: 0.0,
        dur,
    });
    Ok(KitOut { pieces: vec![p], camera: None })
}

fn type_cursor(k: &KitIn<'_>) -> Result<KitOut, String> {
    let s = need(k, "text")?;
    let select = one(k, "select").filter(|w| !w.is_empty());
    if let Some(w) = &select
        && !s.contains(w.as_str())
    {
        return Err(format!("slot `select`: {w:?} is not in the text"));
    }
    let size = dial(k, "size", 0.5);
    let typed = s.chars().count() as f64 / dial(k, "cps", 16.0);
    let p = Piece::new("line", Body::Text { role: "mono", text: s, kit: Some(TextKit::Cursor { select, typed }) })
        .tint("ink")
        .size(0.06 * size)
        .mo(Mo::Steady { prop: AnimProp::Reveal, from: 0.0, to: 1.0, at: 0.0, dur: typed });
    Ok(KitOut { pieces: vec![p], camera: None })
}

fn frame_wrap(k: &KitIn<'_>) -> Result<KitOut, String> {
    let image = need(k, "image")?;
    let gold = one(k, "finish").is_none_or(|f| f != "wood");
    let s = dial(k, "size", 0.5);
    let tilt = dial(k, "tilt", -2.0);
    let aspect = (k.aspect)(&image).unwrap_or(0.75);
    let (iw, b) = (s * aspect, 0.07 * s);
    let enter = |p: Piece| {
        p.mo(Mo::Anim {
            prop: AnimProp::Position,
            from: Some(IrValue::Rel { dx: 0.0, dy: 0.05 }),
            to: IrValue::Rel { dx: 0.0, dy: 0.0 },
            curve: "smart-overshoot",
            at: 0.0,
            dur: 0.55,
        })
        .fade_in(0.0, 0.2)
    };
    let mut pic = Piece::new("image", Body::Image { res: image, shadow: false }).size(s);
    pic.rotation = tilt;
    let mut moulding = Piece::new(
        "moulding",
        Body::Draw(KitDraw::Moulding { w: iw, h: s, border: b, gold, seed: seed(k.node, "moulding") }),
    )
    .tint(if gold { "accent" } else { "ink" })
    .dz(0.004);
    moulding.rotation = tilt;
    let mut sheen = Piece::new("sheen", Body::Draw(KitDraw::Sheen { w: iw, h: s })).tint("ink").dz(0.006).mo(
        Mo::Anim {
            prop: AnimProp::Reveal,
            from: Some(IrValue::Num(0.0)),
            to: IrValue::Num(1.0),
            curve: "glide",
            at: 0.35,
            dur: 1.1,
        },
    );
    sheen.rotation = tilt;
    sheen.opacity = 0.4;
    let top = s / 2.0 + b;
    let nail_at = [0.0, top + 0.08];
    let wire = Piece::new(
        "wire",
        stroke(polyline(&[[-iw * 0.36, top - b * 0.4], nail_at, [iw * 0.36, top - b * 0.4]]), "ink", 1.4),
    )
    .dz(0.003);
    let nail = Piece::new("nail", fill(circle(0.006), "ink")).at(nail_at).dz(0.005);
    Ok(KitOut { pieces: [wire, nail, pic, moulding, sheen].into_iter().map(enter).collect(), camera: None })
}

fn particles_air(k: &KitIn<'_>) -> Result<KitOut, String> {
    let kind = match one(k, "kind").as_deref() {
        None | Some("dust") => AirKind::Dust,
        Some("smoke") => AirKind::Smoke,
        Some("light-leak") => AirKind::LightLeak,
        Some(o) => return Err(format!("slot `kind`: {o:?} is dust, smoke or light-leak")),
    };
    let density = dial(k, "density", 0.6);
    let count = match kind {
        AirKind::Dust => (110.0 * density).round().max(8.0),
        AirKind::Smoke => (10.0 * density).round().max(3.0),
        AirKind::LightLeak => 3.0,
    } as u32;
    let mut p = Piece::new(
        "air",
        Body::Draw(KitDraw::Particles {
            kind,
            count,
            drift: dial(k, "drift", 0.4),
            w: 0.62,
            h: 1.1,
            seed: seed(k.node, "air"),
        }),
    )
    .tint(if kind == AirKind::LightLeak { "accent" } else { "ink" })
    .fade_in(0.0, 0.6);
    p.opacity = match kind {
        AirKind::Dust => 0.85,
        AirKind::Smoke => 0.35,
        AirKind::LightLeak => 0.5,
    };
    p.glow = if kind == AirKind::LightLeak { 0.5 } else { 0.0 };
    Ok(KitOut { pieces: vec![p], camera: None })
}

/// The drawing move shared by `graph-line` and `path-draw`: the path draws on while the view
/// rides its head (`zoom`× in, offset so the head stays central), then pulls out to the
/// whole shape; the label lands at the end.
#[allow(clippy::too_many_arguments)]
fn drawing(
    k: &KitIn<'_>,
    pts: &[P],
    width: f64,
    taper: f64,
    glow: f64,
    pullout: f64,
    axis: Option<(P, P, u32)>,
) -> KitOut {
    let zoom = 1.0 + 0.9 * pullout;
    let draw = (0.62 * k.beat_secs).clamp(0.6, 6.0);
    let (t0, t1) = (0.15, 0.15 + draw);
    let first = pts.first().copied().unwrap_or([0.0, 0.0]);
    let last = pts.last().copied().unwrap_or([0.0, 0.0]);
    let ride = |mut p: Piece| {
        p.scale = zoom;
        p.mo(Mo::Anim {
            prop: AnimProp::Position,
            from: Some(IrValue::Rel { dx: -first[0] * zoom, dy: -first[1] * zoom }),
            to: IrValue::Rel { dx: -last[0] * zoom, dy: -last[1] * zoom },
            curve: "glide",
            at: t0,
            dur: draw,
        })
        .mo(Mo::Anim {
            prop: AnimProp::Scale,
            from: None,
            to: IrValue::Num(1.0 / zoom),
            curve: "glide",
            at: t1,
            dur: 0.8,
        })
        .mo(Mo::Anim {
            prop: AnimProp::Position,
            from: None,
            to: IrValue::Rel { dx: last[0] * zoom, dy: last[1] * zoom },
            curve: "glide",
            at: t1,
            dur: 0.8,
        })
    };
    let (start, segments) = smooth(pts);
    let line = Piece {
        glow,
        ..Piece::new(
            "line",
            Body::Shape {
                start,
                segments,
                stroke: Some("accent"),
                fill: None,
                vector: VectorProps {
                    width: Some(width),
                    taper: Some(Range { lo: taper, hi: 1.0, unit: None }),
                    ..VectorProps::default()
                },
                head: true,
            },
        )
    };
    let mut pieces = vec![ride(line.draw_on(t0, draw))];
    if let Some((a, b, ticks)) = axis {
        let mut ax = Piece::new("axis", with_vector(stroke(polyline(&[a, b]), "ink", 1.6), |v| v.ticks = Some(ticks)))
            .draw_on(0.0, 0.35)
            .dz(-0.002);
        ax.opacity = 0.55;
        pieces.push(ride(ax));
    }
    if let Some(l) = one(k, "label").filter(|s| !s.is_empty()) {
        pieces.push(
            Piece::new("label", text("caption", &l))
                .tint("ink")
                .size(0.032)
                .at([last[0].min(0.12), last[1] + 0.06])
                .dz(0.003)
                .fade_in(t1 + 0.55, 0.3)
                .mo(Mo::Anim {
                    prop: AnimProp::Position,
                    from: Some(IrValue::Rel { dx: 0.0, dy: -0.02 }),
                    to: IrValue::Rel { dx: 0.0, dy: 0.0 },
                    curve: "smart-overshoot",
                    at: t1 + 0.55,
                    dur: 0.4,
                }),
        );
    }
    KitOut { pieces, camera: None }
}

fn graph_line(k: &KitIn<'_>) -> Result<KitOut, String> {
    let series = numbers(k, "series")?;
    if series.len() < 2 {
        return Err("slot `series` needs at least 2 values".into());
    }
    let (w, h) = (dial(k, "span-w", 0.44), dial(k, "span-h", 0.3));
    let lo = series.iter().copied().fold(f64::INFINITY, f64::min);
    let hi = series.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let n = series.len();
    let pts: Vec<P> = series
        .iter()
        .enumerate()
        .map(|(i, v)| {
            let y = if hi > lo { (v - lo) / (hi - lo) } else { 0.5 };
            [-w / 2.0 + w * i as f64 / (n - 1) as f64, -h / 2.0 + h * y]
        })
        .collect();
    let axis = ([-w / 2.0 - 0.02, -h / 2.0 - 0.025], [w / 2.0 + 0.02, -h / 2.0 - 0.025], (n as u32 - 1).max(1) * 2);
    Ok(drawing(
        k,
        &pts,
        dial(k, "width", 7.0),
        0.35,
        dial(k, "glow", 0.6),
        dial(k, "pullout", 0.8),
        Some(axis),
    ))
}

fn path_draw(k: &KitIn<'_>) -> Result<KitOut, String> {
    let s = dial(k, "size", 0.38);
    let n = 28;
    let pts: Vec<P> = match one(k, "path").as_deref().unwrap_or("s-curve") {
        "s-curve" => (0..=n)
            .map(|i| {
                let f = f64::from(i) / f64::from(n);
                [s * (f - 0.5) * 1.2, s * 0.32 * (std::f64::consts::PI * (f * 2.0 - 0.5)).sin() * (0.4 + f)]
            })
            .collect(),
        "arc" => (0..=n)
            .map(|i| {
                let a = std::f64::consts::PI * (1.0 - f64::from(i) / f64::from(n));
                [s * 0.55 * a.cos(), s * 0.55 * a.sin() - s * 0.2]
            })
            .collect(),
        "spiral" => (0..=n * 2)
            .map(|i| {
                let f = f64::from(i) / f64::from(n * 2);
                let a = f * 2.25 * TAU;
                [s * 0.55 * f * a.cos(), s * 0.55 * f * a.sin()]
            })
            .collect(),
        "rise" => (0..=n)
            .map(|i| {
                let f = f64::from(i) / f64::from(n);
                [s * (f - 0.5) * 1.2, s * (0.9 * f.powf(2.2) - 0.45) + s * 0.03 * (f * 19.0).sin()]
            })
            .collect(),
        "line" => vec![[-s * 0.6, 0.0], [s * 0.6, 0.0]],
        other => return Err(format!("slot `path`: {other:?} is s-curve, arc, spiral, rise or line")),
    };
    Ok(drawing(
        k,
        &pts,
        dial(k, "width", 10.0),
        dial(k, "taper", 0.2),
        dial(k, "glow", 0.5),
        dial(k, "pullout", 0.7),
        None,
    ))
}

fn orbit_ring(k: &KitIn<'_>) -> Result<KitOut, String> {
    let badges = list(k, "badges");
    if badges.is_empty() {
        return Err("slot `badges` needs at least one badge".into());
    }
    let rings = dial(k, "rings", 2.0).round().clamp(1.0, 4.0) as usize;
    let radius = dial(k, "radius", 0.2);
    let spin = dial(k, "spin", 0.5);
    let pop = dial(k, "pop", 0.12);
    let dashed = dial(k, "dash", 1.0) > 0.5;
    let mut pieces = Vec::new();
    // the centre disc shrinks in from filling the frame
    pieces.push(Piece::new("disc", fill(circle(0.075), "accent")).mo(Mo::Anim {
        prop: AnimProp::Scale,
        from: Some(IrValue::Num(9.0)),
        to: IrValue::Num(1.0),
        curve: "glide",
        at: 0.0,
        dur: 0.7,
    }));
    if let Some(c) = one(k, "center").filter(|s| !s.is_empty()) {
        let body = if c.starts_with("@res:") { Body::Image { res: c, shadow: false } } else { text("display", &c) };
        let size = if matches!(body, Body::Image { .. }) { 0.11 } else { 0.05 };
        pieces.push(Piece::new("center", body).tint("paper").size(size).dz(0.002).fade_in(0.45, 0.25));
    }
    let r_of = |i: usize| if rings == 1 { radius } else { radius * (0.55 + 0.45 * i as f64 / (rings - 1) as f64) };
    for i in 0..rings {
        let sign = if i % 2 == 0 { 1.0 } else { -1.0 };
        let mut ring = Piece::new(
            "ring",
            with_vector(stroke(circle(r_of(i)), "ink", 1.6), |v| {
                if dashed {
                    v.dash = Some(vec![7.0, 6.0]);
                }
            }),
        )
        .n(i)
        .dz(-0.001)
        .draw_on(0.35 + 0.1 * i as f64, 0.5)
        .mo(Mo::Anim {
            prop: AnimProp::Rotation,
            from: Some(IrValue::Num(0.0)),
            to: IrValue::Num(sign * spin * 140.0),
            curve: "glide",
            at: 0.0,
            dur: k.beat_secs.max(0.5),
        })
        .mo(Mo::Anim {
            prop: AnimProp::Dash,
            from: Some(IrValue::Num(0.0)),
            to: IrValue::Num(sign * 60.0),
            curve: "glide",
            at: 0.0,
            dur: k.beat_secs.max(0.5),
        });
        ring.opacity = 0.75;
        pieces.push(ring);
    }
    let m = badges.len();
    for (i, b) in badges.iter().enumerate() {
        let ring = i % rings;
        let a = FRAC_PI_2 - TAU * i as f64 / m as f64 - 0.35 * ring as f64;
        let p = mul([a.cos(), a.sin()], r_of(ring));
        let at = 0.7 + pop * i as f64;
        pieces.push(Piece::new("badge", fill(circle(0.034), "ink")).n(i).at(p).dz(0.001).pop(at));
        pieces.push(Piece::new("badge-text", text("caption", b)).n(i).at(p).dz(0.002).tint("paper").size(0.022).pop(at));
    }
    Ok(KitOut { pieces, camera: None })
}

fn diagram_morph(k: &KitIn<'_>) -> Result<KitOut, String> {
    let labels = list(k, "points");
    let n = labels.len();
    if !(2..=6).contains(&n) {
        return Err(format!("slot `points` takes 2..6 labels, got {n}"));
    }
    let shape = one(k, "shape").unwrap_or_else(|| "triangle".into());
    let facets = one(k, "facets").is_none_or(|f| f != "off");
    let r = dial(k, "size", 0.17);
    let split = dial(k, "split", 0.15);
    let s = seed(k.node, "morph");
    let closed = matches!(shape.as_str(), "triangle" | "square" | "polygon") && n >= 3;
    let verts: Vec<P> = match shape.as_str() {
        "triangle" | "square" | "polygon" => (0..n)
            .map(|i| {
                let a = FRAC_PI_2 + TAU * i as f64 / n as f64 + if n == 4 { TAU / 8.0 } else { 0.0 };
                [r * a.cos(), r * a.sin()]
            })
            .collect(),
        "line" => (0..n).map(|i| [-r + 2.0 * r * i as f64 / (n - 1) as f64, 0.0]).collect(),
        "cluster" => (0..n)
            .map(|i| {
                let a = TAU * (i as f64 + 0.35 * unit(s, i as u64)) / n as f64;
                let d = r * (0.55 + 0.45 * unit(s, 100 + i as u64));
                [d * a.cos(), d * a.sin()]
            })
            .collect(),
        o => return Err(format!("slot `shape`: {o:?} is triangle, square, line or cluster")),
    };
    let mut pieces = Vec::new();
    for (i, v) in verts.iter().enumerate() {
        // all dots start as one at the centre and spring apart, one after another
        pieces.push(
            Piece::new("dot", fill(circle(0.016), "accent"))
                .n(i)
                .at(*v)
                .dz(0.003)
                .fade_in(0.0, 0.15)
                .mo(Mo::Anim {
                    prop: AnimProp::Position,
                    from: Some(IrValue::Rel { dx: -v[0], dy: -v[1] }),
                    to: IrValue::Rel { dx: 0.0, dy: 0.0 },
                    curve: "smart-overshoot",
                    at: 0.15 + split * i as f64,
                    dur: 0.5,
                }),
        );
    }
    let te = 0.15 + split * n as f64 + 0.35;
    let edges: Vec<(usize, usize)> =
        if closed { (0..n).map(|i| (i, (i + 1) % n)).collect() } else { (0..n - 1).map(|i| (i, i + 1)).collect() };
    for (e, (a, b)) in edges.iter().enumerate() {
        pieces.push(
            Piece::new("edge", stroke(polyline(&[[0.0, 0.0], sub(verts[*b], verts[*a])]), "ink", 2.2))
                .n(e)
                .at(verts[*a])
                .dz(0.001)
                .draw_on(te + 0.08 * e as f64, 0.3),
        );
    }
    if closed && facets {
        let mut f = Piece::new("facets", with_vector(fill(polygon(&verts), "accent"), |v| v.facets = true))
            .dz(-0.002)
            .mo(Mo::Anim {
                prop: AnimProp::Opacity,
                from: Some(IrValue::Num(0.0)),
                to: IrValue::Num(1.0),
                curve: "glide",
                at: te + 0.3,
                dur: 0.5,
            });
        f.opacity = 0.92;
        pieces.push(f);
    }
    for (i, (v, l)) in verts.iter().zip(&labels).enumerate() {
        let out = if shape == "line" { [v[0], v[1] - 0.05] } else { mul(*v, 1.45) };
        pieces.push(
            Piece::new("label", text("caption", l))
                .n(i)
                .at(out)
                .dz(0.004)
                .tint("ink")
                .size(0.028)
                .pop(te + 0.45 + 0.1 * i as f64),
        );
    }
    Ok(KitOut { pieces, camera: None })
}

fn matrix_2x2(k: &KitIn<'_>) -> Result<KitOut, String> {
    let cells = list(k, "cells");
    if cells.len() != 4 {
        return Err(format!("slot `cells` takes 4 labels, got {}", cells.len()));
    }
    let s = dial(k, "size", 0.16);
    let g = dial(k, "gap", 0.014);
    let step = (s + g) / 2.0;
    let mut pieces = Vec::new();
    for (i, c) in cells.iter().enumerate() {
        let (col, row) = ((i % 2) as f64, (i / 2) as f64);
        let f = [(col * 2.0 - 1.0) * step, (1.0 - row * 2.0) * step];
        // one block → splits on x → then on y, each on an overshooting settle
        let split = |p: Piece| {
            p.mo(Mo::Anim {
                prop: AnimProp::Position,
                from: Some(IrValue::Rel { dx: -f[0], dy: -f[1] }),
                to: IrValue::Rel { dx: 0.0, dy: -f[1] },
                curve: "smart-overshoot",
                at: 0.2,
                dur: 0.45,
            })
            .mo(Mo::Anim {
                prop: AnimProp::Position,
                from: Some(IrValue::Rel { dx: 0.0, dy: 0.0 }),
                to: IrValue::Rel { dx: 0.0, dy: f[1] },
                curve: "smart-overshoot",
                at: 0.75,
                dur: 0.45,
            })
        };
        let token = if i == 0 || i == 3 { "accent" } else { "ink" };
        let mut cell = split(Piece::new("cell", fill(rect(s, s), token)).n(i).at(f).fade_in(0.0, 0.15));
        cell.opacity = 0.92;
        pieces.push(cell);
        pieces.push(
            split(Piece::new("cell-text", text("caption", c)).n(i).at(f).dz(0.002).tint("paper").size(0.024))
                .fade_in(1.2, 0.3),
        );
    }
    if let Some(x) = one(k, "x-axis").filter(|s| !s.is_empty()) {
        pieces.push(
            Piece::new("x-axis", text("caption", &x)).at([0.0, -2.0 * step - 0.045]).tint("ink").size(0.026).fade_in(1.25, 0.3),
        );
    }
    if let Some(y) = one(k, "y-axis").filter(|s| !s.is_empty()) {
        let mut p =
            Piece::new("y-axis", text("caption", &y)).at([-2.0 * step - 0.04, 0.0]).tint("ink").size(0.026).fade_in(1.3, 0.3);
        p.rotation = 90.0;
        pieces.push(p);
    }
    let meter = numbers(k, "meter")?;
    let top = meter.iter().copied().fold(0.0_f64, f64::max);
    for (j, v) in meter.iter().take(6).enumerate() {
        let x = 2.0 * step + 0.05 + 0.035 * j as f64;
        let hgt = if top > 0.0 { 4.0 * step * (v / top).clamp(0.0, 1.0) } else { 0.0 };
        pieces.push(
            Piece::new("meter", stroke(polyline(&[[0.0, 0.0], [0.0, hgt.max(0.004)]]), "accent", 9.0))
                .n(j)
                .at([x, -2.0 * step])
                .mo(Mo::Anim {
                    prop: AnimProp::Trim,
                    from: Some(IrValue::Num(0.0)),
                    to: IrValue::Num(1.0),
                    curve: "snap-settle",
                    at: 1.3 + 0.12 * j as f64,
                    dur: 0.45,
                }),
        );
    }
    Ok(KitOut { pieces, camera: None })
}

fn callout_measure(k: &KitIn<'_>) -> Result<KitOut, String> {
    let labels = list(k, "labels");
    if labels.is_empty() {
        return Err("slot `labels` needs at least one label".into());
    }
    let (w, h) = (dial(k, "w", 0.3), dial(k, "h", 0.36));
    let off = dial(k, "offset", 0.035);
    let sides = (dial(k, "sides", 2.0).round().clamp(1.0, 4.0) as usize).max(labels.len().min(4));
    let ticks = dial(k, "ticks", 1.0) > 0.5;
    let mut pieces = Vec::new();
    let (hx, hy) = (w / 2.0, h / 2.0);
    // per side: (dimension line a→b, extension direction, label position)
    let geo = [
        ([-hx, hy + off], [hx, hy + off], [0.0, 1.0]),
        ([hx + off, hy], [hx + off, -hy], [1.0, 0.0]),
        ([hx, -hy - off], [-hx, -hy - off], [0.0, -1.0]),
        ([-hx - off, -hy], [-hx - off, hy], [-1.0, 0.0]),
    ];
    for (i, (a, b, d)) in geo.iter().take(sides).enumerate() {
        let t = 0.1 + 0.35 * i as f64;
        let n = i * 2;
        for (j, end) in [*a, *b].iter().enumerate() {
            let base = sub(*end, mul(*d, off - 0.006));
            let tip = add(*end, mul(*d, 0.012));
            let mut ext = Piece::new(
                "extension",
                with_vector(stroke(polyline(&[[0.0, 0.0], sub(tip, base)]), "ink", 1.0), |v| {
                    v.dash = Some(vec![3.0, 3.0]);
                }),
            )
            .n(n + j)
            .at(base)
            .draw_on(t, 0.25);
            ext.opacity = 0.7;
            pieces.push(ext);
            if ticks {
                let sl = mul(add(*d, [d[1], -d[0]]), 0.009);
                pieces.push(
                    Piece::new("tick", stroke(polyline(&[neg(sl), sl]), "ink", 1.4))
                        .n(n + j)
                        .at(*end)
                        .fade_in(t + 0.3, 0.1),
                );
            }
        }
        pieces.push(Piece::new("dimension", stroke(polyline(&[[0.0, 0.0], sub(*b, *a)]), "ink", 1.3)).n(i).at(*a).draw_on(t + 0.12, 0.35));
        if let Some(l) = labels.get(i) {
            let mid = add(mul(add(*a, *b), 0.5), mul(*d, 0.028));
            let mut lab = Piece::new("label", text("mono", l)).n(i).at(mid).tint("ink").size(0.022).pop(t + 0.3);
            if d[0] != 0.0 {
                lab.rotation = 90.0 * d[0];
            }
            pieces.push(lab);
        }
    }
    if dial(k, "frame", 1.0) > 0.5 {
        let m = off + 0.07;
        let mut border = Piece::new(
            "frame",
            with_vector(stroke(rect(w + 2.0 * m, h + 2.0 * m), "ink", 1.0), |v| v.dash = Some(vec![10.0, 5.0])),
        )
        .dz(-0.002)
        .draw_on(0.0, 0.6);
        border.opacity = 0.35;
        pieces.push(border);
    }
    Ok(KitOut { pieces, camera: None })
}

fn timeline_rail(k: &KitIn<'_>) -> Result<KitOut, String> {
    let events = list(k, "events");
    let n = events.len();
    if !(2..=8).contains(&n) {
        return Err(format!("slot `events` takes 2..8 events, got {n}"));
    }
    let cards = list(k, "cards");
    let sp = dial(k, "spacing", 0.3);
    let lift = dial(k, "lift", 0.05);
    let span = (n - 1) as f64 * sp;
    let rail_y = -0.08;
    let mut pieces = Vec::new();
    let len = span + 0.7;
    let mut rail = Piece::new(
        "rail",
        with_vector(stroke(polyline(&[[-0.35, rail_y], [span + 0.35, rail_y]]), "ink", 1.6), |v| {
            v.ticks = Some((len / 0.03).round() as u32);
        }),
    )
    .draw_on(0.0, 0.5);
    rail.opacity = 0.75;
    pieces.push(rail);
    let mut prev_year: Option<String> = None;
    for (i, e) in events.iter().enumerate() {
        let (year, caption) = match e.split_once(' ') {
            Some((y, c)) if y.chars().any(|c| c.is_ascii_digit()) => (y.to_owned(), Some(c.trim().to_owned())),
            _ if e.chars().any(|c| c.is_ascii_digit()) => (e.clone(), None),
            _ => (String::new(), Some(e.clone())),
        };
        let x = i as f64 * sp;
        // everything is on the rail before the camera reaches it: a short left-to-right stagger
        let ti = 0.1 + 0.12 * i as f64;
        if !year.is_empty() {
            let from = prev_year.clone().unwrap_or_else(|| year.chars().map(|c| if c.is_ascii_digit() { '0' } else { c }).collect());
            pieces.push(
                Piece::new(
                    "year",
                    Body::Text { role: "display", text: year.clone(), kit: Some(TextKit::Odometer { from, turns: 0.0 }) },
                )
                .n(i)
                .at([x, rail_y + 0.06])
                .tint("ink")
                .size(0.05)
                .mo(Mo::Anim {
                    prop: AnimProp::Reveal,
                    from: Some(IrValue::Num(0.0)),
                    to: IrValue::Num(1.0),
                    curve: "counter-sweep",
                    at: ti,
                    dur: 0.6,
                }),
            );
            prev_year = Some(year);
        }
        if let Some(c) = caption {
            pieces.push(
                Piece::new("caption", text("caption", &c)).n(i).at([x, rail_y - 0.05]).tint("ink").size(0.024).fade_in(ti, 0.3),
            );
        }
        if let Some(card) = cards.get(i).filter(|c| c.starts_with("@res:")) {
            // archival cards float in the front band: real parallax under the truck
            pieces.push(
                Piece::new("card", Body::Image { res: card.clone(), shadow: true })
                    .n(i)
                    .at([x, rail_y + 0.2 + lift])
                    .dz(0.6)
                    .size(0.16)
                    .fade_in(ti, 0.3)
                    .mo(Mo::Wiggle { prop: AnimProp::Position, freq: 0.3, amp: 0.006, octaves: 2 }),
            );
        }
    }
    let camera = Camera {
        rig: Rig::Truck {
            dir: Dir::Right,
            amount: span,
            ease: Ease::Curve { name: Name::parse("glide").map_err(|e| e.to_string())? },
        },
        drift: Some(Drift::Breath),
        fov: None,
        focus: None,
        aperture: None,
        ramp: None,
        ramp_len: None,
    };
    Ok(KitOut { pieces, camera: Some(camera) })
}

fn halo_dial(k: &KitIn<'_>) -> Result<KitOut, String> {
    let r = dial(k, "radius", 0.24);
    let ticks = dial(k, "ticks", 36.0).round().clamp(8.0, 120.0) as u32;
    let spin = dial(k, "spin", 0.5);
    let glow = dial(k, "glow", 0.7);
    let mut halo = Piece::new("halo", fill(circle(r * 0.85), "accent"))
        .dz(-0.02)
        .mo(Mo::Anim {
            prop: AnimProp::Scale,
            from: Some(IrValue::Num(0.6)),
            to: IrValue::Num(1.0),
            curve: "glide",
            at: 0.0,
            dur: 0.9,
        })
        .fade_in(0.0, 0.5);
    halo.opacity = 0.6;
    halo.glow = glow;
    halo.blur = 0.5;
    let mut ring = Piece::new("ring", stroke(circle(r * 1.02), "ink", 1.2)).dz(-0.01).draw_on(0.2, 0.6);
    ring.opacity = 0.8;
    let mut dial_ring = Piece::new("ticks", with_vector(stroke(circle(r * 1.12), "ink", 0.8), |v| v.ticks = Some(ticks)))
        .dz(-0.01)
        .fade_in(0.3, 0.4)
        .mo(Mo::Anim {
            prop: AnimProp::Rotation,
            from: Some(IrValue::Num(0.0)),
            to: IrValue::Num(spin * 120.0),
            curve: "glide",
            at: 0.0,
            dur: k.beat_secs.max(0.5),
        });
    dial_ring.opacity = 0.7;
    let camera = Camera {
        rig: Rig::Pull { amount: 0.05, ease: Ease::Curve { name: Name::parse("glide").map_err(|e| e.to_string())? } },
        drift: Some(Drift::Breath),
        fov: None,
        focus: None,
        aperture: None,
        ramp: None,
        ramp_len: None,
    };
    Ok(KitOut { pieces: vec![halo, ring, dial_ring], camera: Some(camera) })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    fn kin<'a>(slots: &'a BTreeMap<String, SlotValue>, nums: &'a BTreeMap<String, f64>) -> KitIn<'a> {
        KitIn { node: "b01.kit", slots, nums, beat_secs: 3.0, aspect: &|_| Some(0.8) }
    }

    #[test]
    fn every_primitive_has_a_manifest_that_validates() {
        for p in PRIMITIVES {
            let src = manifest(p).unwrap();
            let parsed = cue_contracts::doc::component::parse_component(src);
            assert!(parsed.ok(), "{p}: {:?}", parsed.diagnostics);
            assert_eq!(parsed.doc.unwrap().id.as_str(), p);
        }
    }

    #[test]
    fn layouts_are_deterministic_and_coordinate_free_for_the_model() {
        let mut slots = BTreeMap::new();
        slots.insert("points".to_owned(), SlotValue::List(vec!["A".into(), "B".into(), "C".into()]));
        let nums = BTreeMap::new();
        let a = expand("diagram-morph", &kin(&slots, &nums)).unwrap();
        let b = expand("diagram-morph", &kin(&slots, &nums)).unwrap();
        assert_eq!(a, b);
        // 3 dots, 3 edges, the facets, 3 labels
        assert_eq!(a.pieces.len(), 10);
        // the three vertices are equidistant from the centre (a regular triangle)
        let d: Vec<f64> = a.pieces.iter().filter(|p| p.name == "dot").map(|p| p.offset[0].hypot(p.offset[1])).collect();
        assert!(d.iter().all(|x| (x - d[0]).abs() < 1e-9));
    }

    #[test]
    fn bad_slots_are_reported_not_guessed() {
        let mut slots = BTreeMap::new();
        slots.insert("series".to_owned(), SlotValue::One("1|two|3".into()));
        let nums = BTreeMap::new();
        assert!(expand("graph-line", &kin(&slots, &nums)).unwrap_err().contains("two"));
        slots.insert("cells".to_owned(), SlotValue::List(vec!["a".into()]));
        assert!(expand("matrix-2x2", &kin(&slots, &nums)).is_err());
    }

    #[test]
    fn circles_and_smooth_paths_pass_through_their_points() {
        let (s, segs) = circle(0.2);
        assert_eq!(s, [0.2, 0.0]);
        assert!((segs[3][4] - 0.2).abs() < 1e-12 && segs[3][5].abs() < 1e-12, "closed");
        let pts = [[0.0, 0.0], [0.1, 0.2], [0.3, 0.1]];
        let (_, segs) = smooth(&pts);
        assert_eq!([segs[1][4], segs[1][5]], pts[2]);
    }
}
