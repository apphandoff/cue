//! The built-in library (`library/`): named curves, springs, in/out presets, looks and light
//! presets (01 §5–6, 07 §2). Loaded once, validated, then read by resolution and by the motion
//! solver. Curve and spring evaluation live here because both are pure functions of library
//! data: deterministic and frame-rate independent (00 invariant 3).

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

/// A library loading failure, with the file that caused it.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("library {file}: {reason}")]
pub struct LibraryError {
    pub file: String,
    pub reason: String,
}

fn lerr(file: &Path, reason: impl Into<String>) -> LibraryError {
    LibraryError { file: file.display().to_string(), reason: reason.into() }
}

/// One cubic segment in (t, v) space; the start point is the previous segment's end.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Segment {
    pub c1: [f64; 2],
    pub c2: [f64; 2],
    pub to: [f64; 2],
}

/// A named curve: piecewise cubic Bézier from (0,0) to (1,1), monotonic in t, free to overshoot
/// in v. There is no linear curve in the library (01 §6).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Curve {
    pub name: String,
    #[serde(default)]
    pub doc: String,
    #[serde(rename = "segment")]
    pub segments: Vec<Segment>,
}

fn bez(p0: f64, p1: f64, p2: f64, p3: f64, s: f64) -> f64 {
    let u = 1.0 - s;
    u * u * u * p0 + 3.0 * u * u * s * p1 + 3.0 * u * s * s * p2 + s * s * s * p3
}

fn bez_d(p0: f64, p1: f64, p2: f64, p3: f64, s: f64) -> f64 {
    let u = 1.0 - s;
    3.0 * u * u * (p1 - p0) + 6.0 * u * s * (p2 - p1) + 3.0 * s * s * (p3 - p2)
}

impl Curve {
    /// Check the curve is a legal library curve (monotone in t, ends at (1, 1), in the value band).
    pub fn validate(&self, file: &Path) -> Result<(), LibraryError> {
        if self.name == "linear" {
            return Err(lerr(file, "the library has no linear curve"));
        }
        if self.segments.is_empty() {
            return Err(lerr(file, "a curve has at least one segment"));
        }
        let mut start = [0.0, 0.0];
        for (i, s) in self.segments.iter().enumerate() {
            let ok_t = |x: f64| x >= start[0] - 1e-9 && x <= s.to[0] + 1e-9;
            if !(s.to[0] > start[0] && ok_t(s.c1[0]) && ok_t(s.c2[0])) {
                return Err(lerr(file, format!("segment {i} is not monotonic in t")));
            }
            for v in [s.c1, s.c2, s.to] {
                if !v.iter().all(|x| x.is_finite()) || v[1] < -0.5 || v[1] > 1.6 {
                    return Err(lerr(file, format!("segment {i} leaves the value band -0.5..1.6")));
                }
            }
            start = s.to;
        }
        if (start[0] - 1.0).abs() > 1e-9 || (start[1] - 1.0).abs() > 1e-9 {
            return Err(lerr(file, "a curve ends at (1, 1)"));
        }
        Ok(())
    }

    /// The curve's value at progress `t` (clamped to 0..1). Exact to 1e-9 in t by
    /// Newton iteration with a bisection fallback.
    #[must_use]
    pub fn eval(&self, t: f64) -> f64 {
        let t = t.clamp(0.0, 1.0);
        let mut start = [0.0, 0.0];
        for s in &self.segments {
            if t <= s.to[0] + 1e-12 {
                let (t0, t3) = (start[0], s.to[0]);
                // solve bez_t(u) = t for u in [0,1]
                let mut u = if t3 > t0 { (t - t0) / (t3 - t0) } else { 0.0 };
                let mut lo = 0.0;
                let mut hi = 1.0;
                for _ in 0..48 {
                    let x = bez(t0, s.c1[0], s.c2[0], t3, u) - t;
                    if x.abs() < 1e-12 {
                        break;
                    }
                    if x > 0.0 {
                        hi = u;
                    } else {
                        lo = u;
                    }
                    let d = bez_d(t0, s.c1[0], s.c2[0], t3, u);
                    let nu = if d.abs() > 1e-9 { u - x / d } else { f64::NAN };
                    u = if nu.is_finite() && nu > lo && nu < hi { nu } else { 0.5 * (lo + hi) };
                }
                return bez(start[1], s.c1[1], s.c2[1], s.to[1], u);
            }
            start = s.to;
        }
        1.0
    }

    /// Slope dv/dt at progress `t` (momentum handoff, 01 §6).
    #[must_use]
    pub fn slope(&self, t: f64) -> f64 {
        let h = 1e-5;
        let a = (t - h).max(0.0);
        let b = (t + h).min(1.0);
        (self.eval(b) - self.eval(a)) / (b - a)
    }

    /// The largest value reached (overshoot).
    #[must_use]
    pub fn peak(&self) -> f64 {
        (0..=200).map(|i| self.eval(f64::from(i) / 200.0)).fold(f64::MIN, f64::max)
    }
}

/// A named spring.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Spring {
    pub stiffness: f64,
    pub damping: f64,
    pub mass: f64,
}

impl Spring {
    /// Closed-form damped harmonic oscillator from 0 toward 1 with initial velocity `v0`
    /// (units of target per second), evaluated at `t` seconds. Exact at any t (01 §6).
    #[must_use]
    pub fn eval(&self, t: f64, v0: f64) -> f64 {
        if t <= 0.0 {
            return 0.0;
        }
        let w0 = (self.stiffness / self.mass).sqrt();
        let zeta = self.damping / (2.0 * (self.stiffness * self.mass).sqrt());
        // displacement x = target - value; x(0) = 1, x'(0) = -v0
        let x0 = 1.0;
        let dx0 = -v0;
        let x = if zeta < 1.0 - 1e-9 {
            let wd = w0 * (1.0 - zeta * zeta).sqrt();
            let a = x0;
            let b = (dx0 + zeta * w0 * x0) / wd;
            (-zeta * w0 * t).exp() * (a * (wd * t).cos() + b * (wd * t).sin())
        } else if zeta > 1.0 + 1e-9 {
            let r = (zeta * zeta - 1.0).sqrt();
            let r1 = -w0 * (zeta - r);
            let r2 = -w0 * (zeta + r);
            let c2 = (dx0 - r1 * x0) / (r2 - r1);
            let c1 = x0 - c2;
            c1 * (r1 * t).exp() + c2 * (r2 * t).exp()
        } else {
            (x0 + (dx0 + w0 * x0) * t) * (-w0 * t).exp()
        };
        1.0 - x
    }

    /// Time after which the spring stays within `eps` of rest (for scheduling and dead-frame checks).
    #[must_use]
    pub fn settle_time(&self, eps: f64) -> f64 {
        let w0 = (self.stiffness / self.mass).sqrt();
        let zeta = self.damping / (2.0 * (self.stiffness * self.mass).sqrt());
        let rate = if zeta < 1.0 { zeta * w0 } else { w0 * (zeta - (zeta * zeta - 1.0).max(0.0).sqrt()) };
        if rate <= 0.0 { f64::INFINITY } else { (1.0 / eps).ln() / rate }
    }
}

/// An in/out preset.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Preset {
    /// Duration in output frames at 30 fps (scaled to the document's fps and the node's speed).
    pub frames: u32,
    pub curve: String,
    /// Property → [from, to], relative to the node's resting state.
    pub props: BTreeMap<String, [f64; 2]>,
}

/// One role of a look.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LookRole {
    #[serde(rename = "in")]
    pub in_: String,
    pub out: String,
    pub curve: String,
    pub stagger: u32,
}

/// A Quick Look (07 §2): every look maps every layer role.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Look {
    pub name: String,
    pub role: BTreeMap<String, LookRole>,
}

/// The layer roles every look maps (07 §2).
pub const LOOK_ROLES: [&str; 5] = ["primary-text", "secondary-text", "container", "number", "media"];

/// A light preset.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LightPreset {
    pub kind: String,
    pub pos: [f64; 3],
    pub aim: [f64; 3],
    pub angle: f64,
    pub softness: f64,
    pub warmth: f64,
    pub intensity: f64,
    pub ambient: f64,
}

/// The loaded, validated library.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Library {
    pub curves: BTreeMap<String, Curve>,
    pub springs: BTreeMap<String, Spring>,
    pub ins: BTreeMap<String, Preset>,
    pub outs: BTreeMap<String, Preset>,
    pub looks: BTreeMap<String, Look>,
    pub lights: BTreeMap<String, LightPreset>,
    /// Core shaders (`library/shaders/<name>.wgsl`, v1 §2.3): name → (path, content hash).
    pub shaders: BTreeMap<String, (String, cue_contracts::ids::ContentHash)>,
}

#[derive(Deserialize)]
struct CurveFile {
    curve: Curve,
}
#[derive(Deserialize)]
struct LookFile {
    look: Look,
}
#[derive(Deserialize)]
struct SpringsFile {
    spring: BTreeMap<String, Spring>,
}
#[derive(Deserialize)]
struct PresetsFile {
    #[serde(rename = "in")]
    ins: BTreeMap<String, Preset>,
    out: BTreeMap<String, Preset>,
}
#[derive(Deserialize)]
struct LightsFile {
    light: BTreeMap<String, LightPreset>,
}

fn read(p: &Path) -> Result<String, LibraryError> {
    fs::read_to_string(p).map_err(|e| lerr(p, e.to_string()))
}

fn toml_of<T: serde::de::DeserializeOwned>(p: &Path) -> Result<T, LibraryError> {
    toml::from_str(&read(p)?).map_err(|e| lerr(p, e.message().to_owned()))
}

fn toml_files(dir: &Path) -> Result<Vec<std::path::PathBuf>, LibraryError> {
    let mut v: Vec<_> = fs::read_dir(dir)
        .map_err(|e| lerr(dir, e.to_string()))?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "toml"))
        .collect();
    v.sort();
    Ok(v)
}

/// Animatable preset properties.
pub const PRESET_PROPS: [&str; 7] = ["opacity", "blur", "scale", "dx", "dy", "tilt", "reveal"];

impl Library {
    /// Load and validate `library/`.
    pub fn load(dir: &Path) -> Result<Library, LibraryError> {
        let mut lib = Library::default();
        for p in toml_files(&dir.join("curves"))? {
            let c: CurveFile = toml_of(&p)?;
            c.curve.validate(&p)?;
            if p.file_stem().and_then(|s| s.to_str()) != Some(c.curve.name.as_str()) {
                return Err(lerr(&p, "the file name is the curve name"));
            }
            lib.curves.insert(c.curve.name.clone(), c.curve);
        }
        let springs: SpringsFile = toml_of(&dir.join("springs.toml"))?;
        for (n, s) in &springs.spring {
            if !(s.stiffness > 0.0 && s.damping > 0.0 && s.mass > 0.0) {
                return Err(lerr(
                    &dir.join("springs.toml"),
                    format!("spring {n} needs positive stiffness, damping and mass"),
                ));
            }
        }
        lib.springs = springs.spring;
        let presets_path = dir.join("presets.toml");
        let presets: PresetsFile = toml_of(&presets_path)?;
        for (n, p) in presets.ins.iter().chain(presets.out.iter()) {
            if !lib.curves.contains_key(&p.curve) {
                return Err(lerr(&presets_path, format!("preset {n} uses unknown curve {}", p.curve)));
            }
            if p.frames == 0 || p.frames > 120 {
                return Err(lerr(&presets_path, format!("preset {n} lasts 1..120 frames")));
            }
            for k in p.props.keys() {
                if !PRESET_PROPS.contains(&k.as_str()) {
                    return Err(lerr(&presets_path, format!("preset {n} animates unknown prop {k}")));
                }
            }
        }
        lib.ins = presets.ins;
        lib.outs = presets.out;
        for p in toml_files(&dir.join("looks"))? {
            let l: LookFile = toml_of(&p)?;
            for r in LOOK_ROLES {
                let Some(role) = l.look.role.get(r) else {
                    return Err(lerr(&p, format!("look {} does not map role {r}", l.look.name)));
                };
                if !lib.ins.contains_key(&role.in_)
                    || !lib.outs.contains_key(&role.out)
                    || !lib.curves.contains_key(&role.curve)
                {
                    return Err(lerr(&p, format!("look {} role {r} names an unknown preset or curve", l.look.name)));
                }
            }
            lib.looks.insert(l.look.name.clone(), l.look);
        }
        let lights: LightsFile = toml_of(&dir.join("lights.toml"))?;
        for (n, l) in &lights.light {
            if !matches!(l.kind.as_str(), "cone" | "spot-sweep" | "area" | "rim" | "ambient")
                || !(1.0..=180.0).contains(&l.angle)
            {
                return Err(lerr(&dir.join("lights.toml"), format!("light {n} has a bad kind or angle")));
            }
        }
        lib.lights = lights.light;
        let sdir = dir.join("shaders");
        if sdir.is_dir() {
            let mut files: Vec<_> = fs::read_dir(&sdir)
                .map_err(|e| lerr(&sdir, e.to_string()))?
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|x| x == "wgsl"))
                .collect();
            files.sort();
            for p in files {
                let name = p.file_stem().and_then(|s| s.to_str()).unwrap_or_default().to_owned();
                if !cue_contracts::ids::is_kebab_ident(&name) {
                    return Err(lerr(&p, "a shader file is named <kebab>.wgsl"));
                }
                let bytes = fs::read(&p).map_err(|e| lerr(&p, e.to_string()))?;
                lib.shaders.insert(name, (p.display().to_string(), cue_contracts::ids::ContentHash::of(&bytes)));
            }
        }
        Ok(lib)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lib() -> Library {
        Library::load(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../library")).unwrap()
    }

    #[test]
    fn library_loads() {
        let l = lib();
        assert_eq!(l.curves.len(), 12);
        assert!(l.looks.len() >= 9);
        assert!(l.lights.contains_key("gallery-cone"));
    }

    #[test]
    fn curves_hit_endpoints_and_overshoot_where_named() {
        let l = lib();
        for c in l.curves.values() {
            assert!(c.eval(0.0).abs() < 1e-9, "{}", c.name);
            assert!((c.eval(1.0) - 1.0).abs() < 1e-9, "{}", c.name);
        }
        assert!(l.curves["smart-overshoot"].peak() > 1.08);
        assert!(l.curves["glide"].peak() <= 1.0 + 1e-9);
        // glide decelerates: fast start, slow end
        let g = &l.curves["glide"];
        assert!(g.slope(0.05) > g.slope(0.95));
    }

    #[test]
    fn springs_settle_and_overshoot_when_underdamped() {
        let s = Spring { stiffness: 320.0, damping: 18.0, mass: 1.0 };
        let peak = (1..400).map(|i| s.eval(f64::from(i) / 400.0, 0.0)).fold(0.0, f64::max);
        assert!(peak > 1.0);
        assert!((s.eval(5.0, 0.0) - 1.0).abs() < 1e-4);
        let crit = Spring { stiffness: 100.0, damping: 20.0, mass: 1.0 };
        assert!((0..200).all(|i| crit.eval(f64::from(i) / 50.0, 0.0) <= 1.0 + 1e-9));
        assert!(s.settle_time(0.001).is_finite());
    }
}
