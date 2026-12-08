//! 3D LUTs (01 §8.2 stage 1): the template's `.cube` grade, applied by the glue pass to the
//! display-referred (sRGB-encoded) frame. Parsed strictly: a malformed file is an asset error,
//! never a silent identity.

use std::fmt::Write as _;

/// A parsed 3D LUT: `size³` RGB entries, red fastest (the `.cube` order and the 3D texel order).
#[derive(Debug, Clone, PartialEq)]
pub struct Lut3d {
    pub size: u32,
    pub domain_min: [f32; 3],
    pub domain_max: [f32; 3],
    pub data: Vec<[f32; 3]>,
}

/// The largest grid accepted (Resolve and OCIO export up to 65; 256 bounds the texture at 256 MiB).
pub const MAX_SIZE: u32 = 256;

fn three(words: &[&str], line: usize) -> Result<[f32; 3], String> {
    if words.len() != 3 {
        return Err(format!("line {line}: expected 3 numbers"));
    }
    let mut v = [0.0f32; 3];
    for (o, w) in v.iter_mut().zip(words) {
        *o = w.parse::<f32>().map_err(|_| format!("line {line}: {w:?} is not a number"))?;
        if !o.is_finite() {
            return Err(format!("line {line}: non-finite value"));
        }
    }
    Ok(v)
}

/// Parse an Adobe/Resolve `.cube` file (3D only).
pub fn parse_cube(src: &str) -> Result<Lut3d, String> {
    let mut size = None;
    let mut domain_min = [0.0f32; 3];
    let mut domain_max = [1.0f32; 3];
    let mut data = Vec::new();
    for (i, raw) in src.lines().enumerate() {
        let line = i + 1;
        let l = raw.split('#').next().unwrap_or("").trim();
        if l.is_empty() {
            continue;
        }
        let words: Vec<&str> = l.split_whitespace().collect();
        match words[0] {
            "TITLE" => {}
            "LUT_1D_SIZE" => return Err(format!("line {line}: 1D LUTs are not a template grade")),
            "LUT_3D_SIZE" => {
                if size.is_some() || !data.is_empty() {
                    return Err(format!("line {line}: LUT_3D_SIZE must come once, before the data"));
                }
                let n: u32 = words
                    .get(1)
                    .and_then(|w| w.parse().ok())
                    .ok_or_else(|| format!("line {line}: LUT_3D_SIZE needs an integer"))?;
                if !(2..=MAX_SIZE).contains(&n) {
                    return Err(format!("line {line}: LUT_3D_SIZE {n} outside 2..={MAX_SIZE}"));
                }
                size = Some(n);
                data.reserve((n as usize).pow(3));
            }
            "DOMAIN_MIN" => domain_min = three(&words[1..], line)?,
            "DOMAIN_MAX" => domain_max = three(&words[1..], line)?,
            "LUT_3D_INPUT_RANGE" => {
                let r = three(&[words.get(1).copied().unwrap_or(""), words.get(2).copied().unwrap_or(""), "0"], line)?;
                domain_min = [r[0]; 3];
                domain_max = [r[1]; 3];
            }
            w if w.starts_with(|c: char| c.is_ascii_digit() || c == '-' || c == '+' || c == '.') => {
                if size.is_none() {
                    return Err(format!("line {line}: data before LUT_3D_SIZE"));
                }
                data.push(three(&words, line)?);
            }
            other => return Err(format!("line {line}: unknown keyword {other}")),
        }
    }
    let size = size.ok_or("no LUT_3D_SIZE")?;
    let want = (size as usize).pow(3);
    if data.len() != want {
        return Err(format!("{} entries for LUT_3D_SIZE {size} (want {want})", data.len()));
    }
    if (0..3).any(|c| domain_max[c] <= domain_min[c]) {
        return Err("DOMAIN_MAX must exceed DOMAIN_MIN".into());
    }
    Ok(Lut3d { size, domain_min, domain_max, data })
}

impl Lut3d {
    /// The identity grade at `size`.
    #[must_use]
    pub fn identity(size: u32) -> Lut3d {
        let n = size.max(2);
        let s = (n - 1) as f32;
        let mut data = Vec::with_capacity((n as usize).pow(3));
        for b in 0..n {
            for g in 0..n {
                for r in 0..n {
                    data.push([r as f32 / s, g as f32 / s, b as f32 / s]);
                }
            }
        }
        Lut3d { size: n, domain_min: [0.0; 3], domain_max: [1.0; 3], data }
    }

    /// Trilinear lookup on the CPU (the reference the glue shader's manual trilinear matches).
    #[must_use]
    pub fn apply(&self, c: [f32; 3]) -> [f32; 3] {
        let n = self.size as usize;
        let s = (n - 1) as f32;
        let mut i0 = [0usize; 3];
        let mut f = [0.0f32; 3];
        for k in 0..3 {
            let x = ((c[k] - self.domain_min[k]) / (self.domain_max[k] - self.domain_min[k])).clamp(0.0, 1.0) * s;
            let fl = x.floor().min(s - 1.0);
            i0[k] = fl as usize;
            f[k] = x - fl;
        }
        let at = |r: usize, g: usize, b: usize| self.data[r + g * n + b * n * n];
        let mut out = [0.0f32; 3];
        for (dr, wr) in [(0, 1.0 - f[0]), (1, f[0])] {
            for (dg, wg) in [(0, 1.0 - f[1]), (1, f[1])] {
                for (db, wb) in [(0, 1.0 - f[2]), (1, f[2])] {
                    let v = at(i0[0] + dr, i0[1] + dg, i0[2] + db);
                    for k in 0..3 {
                        out[k] += v[k] * wr * wg * wb;
                    }
                }
            }
        }
        out
    }

    /// Texel bytes for an `Rgba32Float` 3D texture.
    #[must_use]
    pub fn texels(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.data.len() * 16);
        for v in &self.data {
            for x in [v[0], v[1], v[2], 1.0] {
                out.extend_from_slice(&x.to_le_bytes());
            }
        }
        out
    }

    /// Serialise as `.cube` (tests, the reverse agent's fitted LUTs).
    #[must_use]
    pub fn to_cube(&self, title: &str) -> String {
        let mut s = format!("TITLE \"{title}\"\nLUT_3D_SIZE {}\n", self.size);
        let _ = writeln!(s, "DOMAIN_MIN {} {} {}", self.domain_min[0], self.domain_min[1], self.domain_min[2]);
        let _ = writeln!(s, "DOMAIN_MAX {} {} {}", self.domain_max[0], self.domain_max[1], self.domain_max[2]);
        for v in &self.data {
            let _ = writeln!(s, "{:.6} {:.6} {:.6}", v[0], v[1], v[2]);
        }
        s
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn identity_round_trips_and_samples_exactly() {
        let id = Lut3d::identity(17);
        let back = parse_cube(&id.to_cube("id")).unwrap();
        assert_eq!(back.size, 17);
        for c in [[0.0, 0.0, 0.0], [1.0, 1.0, 1.0], [0.3, 0.71, 0.05], [0.999, 0.5, 0.123]] {
            let o = back.apply(c);
            for k in 0..3 {
                assert!((o[k] - c[k]).abs() < 2e-6, "{c:?} -> {o:?}");
            }
        }
    }

    #[test]
    fn malformed_cubes_are_errors() {
        assert!(parse_cube("LUT_3D_SIZE 2\n0 0 0\n").is_err(), "short data");
        assert!(parse_cube("0 0 0\nLUT_3D_SIZE 2\n").is_err(), "data before size");
        assert!(parse_cube("LUT_1D_SIZE 4\n").is_err(), "1D");
        assert!(parse_cube("LUT_3D_SIZE 1\n0 0 0\n").is_err(), "size 1");
        assert!(parse_cube("WHAT 3\n").is_err(), "unknown keyword");
        let mut s = Lut3d::identity(2).to_cube("x");
        s = s.replacen("1.000000 1.000000 1.000000", "1 nan 1", 1);
        assert!(parse_cube(&s).is_err(), "non-finite");
    }

    #[test]
    fn domain_rescales_input() {
        let mut l = Lut3d::identity(2);
        l.domain_max = [2.0; 3];
        let o = l.apply([1.0, 2.0, 0.0]);
        assert!((o[0] - 0.5).abs() < 1e-6 && (o[1] - 1.0).abs() < 1e-6 && o[2].abs() < 1e-6);
    }
}
