//! Stage 6, synthesis (08 §7, 04 §2): `style.cue` from what was measured and what the model
//! judged. The header is cue's: measured palette, accent, the fitted grade baked to a LUT, and
//! pacing from the cut rhythm; nothing measurable is left to prose. The body (≤ 250 words) and
//! the archetypes are the model's, and every archetype must name a component the run forged or
//! the library holds.

use cue_contracts::cfg::style::parse_style;
use cue_contracts::ids::Name;
use cue_contracts::reverse::Measured;

use crate::ReverseError;
use crate::measure::oklab;

/// One archetype line from the model: `"<id>: <when the editor reaches for it>"`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Archetype {
    pub id: String,
    pub when: String,
}

/// Parse `"<id>: <for>"`.
///
/// # Errors
/// No `:`, an empty half, or an id that is not a name.
pub fn archetype(s: &str) -> Result<Archetype, ReverseError> {
    let (id, when) = s.split_once(':').ok_or_else(|| ReverseError::Spec(format!("archetype `{s}`: write `<id>: <when>`")))?;
    let (id, when) = (id.trim(), when.trim());
    Name::parse(id).map_err(|e| ReverseError::Spec(format!("archetype id `{id}`: {e}")))?;
    if when.is_empty() {
        return Err(ReverseError::Spec(format!("archetype `{id}` says nothing about when it is used")));
    }
    Ok(Archetype { id: id.to_owned(), when: when.to_owned() })
}

fn rgb_of(hex: &str) -> Option<[f64; 3]> {
    let h = hex.strip_prefix('#')?;
    if h.len() != 6 {
        return None;
    }
    let c = |i: usize| u8::from_str_radix(&h[i..i + 2], 16).ok().map(|v| f64::from(v) / 255.0);
    let s = [c(0)?, c(2)?, c(4)?];
    Some(s.map(|v| if v <= 0.040_45 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }))
}

fn chroma_of(hex: &str) -> f64 {
    rgb_of(hex).map_or(0.0, |c| {
        let l = oklab(c);
        l[1].hypot(l[2])
    })
}

/// The pacing word for a mean shot length (s).
#[must_use]
pub fn pacing(shot_mean_s: f64) -> &'static str {
    if shot_mean_s < 2.2 {
        "snappy"
    } else if shot_mean_s < 5.0 {
        "natural"
    } else {
        "storytelling"
    }
}

/// What a synthesis needs.
#[derive(Debug)]
pub struct Draft<'a> {
    /// `library/raw.style.cue`: the neutral defaults every unmeasured key keeps.
    pub base: &'a str,
    pub id: &'a Name,
    pub measured: &'a [Measured],
    /// The LUT the fitted grade was baked to, relative to the template folder.
    pub lut: Option<&'a str>,
    pub body: &'a str,
    pub archetypes: &'a [Archetype],
    pub components: &'a [Name],
}

fn table<'t>(root: &'t mut toml::Table, key: &str) -> Result<&'t mut toml::Table, ReverseError> {
    if !root.get(key).is_some_and(toml::Value::is_table) {
        root.insert(key.to_owned(), toml::Value::Table(toml::Table::new()));
    }
    root.get_mut(key).and_then(toml::Value::as_table_mut).ok_or_else(|| ReverseError::Spec(format!("[{key}] is not a table")))
}

/// Write the template's `style.cue` and check it with the same parser and lints every
/// template loads through.
///
/// # Errors
/// The base does not parse, or the result fails a style lint (body length, measurable prose,
/// schema), rendered as text.
pub fn synthesise(d: &Draft<'_>) -> Result<String, ReverseError> {
    let mut parts = d.base.splitn(3, "+++");
    let (_, header) = (parts.next(), parts.next().ok_or_else(|| ReverseError::Spec("the base style has no +++ header".into()))?);
    let mut t: toml::Table = header.parse().map_err(|e| ReverseError::Spec(format!("the base style header: {e}")))?;
    let tpl = table(&mut t, "template")?;
    tpl.insert("id".into(), d.id.as_str().into());
    tpl.insert("version".into(), 1i64.into());

    // palette: the accent is the most saturated recurring colour; accent-2 the next distinct one
    let mut colours: Vec<String> = d.measured.iter().filter_map(|m| m.accent.clone()).collect();
    for m in d.measured {
        colours.extend(m.palette.iter().filter(|c| chroma_of(c) > 0.06).cloned());
    }
    colours.dedup();
    let pal = table(&mut t, "palette")?;
    if let Some(a) = colours.first() {
        pal.insert("accent".into(), a.clone().into());
        let far = colours.iter().skip(1).find(|c| {
            let (x, y) = (rgb_of(a).map(oklab), rgb_of(c).map(oklab));
            x.zip(y).is_some_and(|(x, y)| (x[1] - y[1]).hypot(x[2] - y[2]) > 0.08)
        });
        if let Some(b) = far {
            pal.insert("accent-2".into(), b.clone().into());
        }
    }
    if let Some(lut) = d.lut {
        table(&mut t, "optics")?.insert("lut".into(), lut.into());
    }
    if !d.measured.is_empty() {
        let mean = d.measured.iter().map(|m| m.shot_mean_s).sum::<f64>() / d.measured.len() as f64;
        table(&mut t, "cut")?.insert("pacing".into(), pacing(mean).into());
    }
    table(&mut t, "components")?.insert(
        "enable".into(),
        toml::Value::Array(d.components.iter().map(|c| c.as_str().into()).collect()),
    );
    let mut arch = toml::value::Array::new();
    for a in d.archetypes {
        let mut e = toml::Table::new();
        e.insert("id".into(), a.id.clone().into());
        e.insert("for".into(), a.when.clone().into());
        if d.components.iter().any(|c| c.as_str() == a.id) {
            let mut uses = toml::Table::new();
            uses.insert("component".into(), a.id.clone().into());
            e.insert("uses".into(), toml::Value::Table(uses));
        }
        arch.push(toml::Value::Table(e));
    }
    if !d.archetypes.iter().any(|a| a.id == "raw") {
        let mut e = toml::Table::new();
        e.insert("id".into(), "raw".into());
        e.insert("for".into(), "everything else; the footage carries it".into());
        arch.push(toml::Value::Table(e));
    }
    t.insert("archetype".into(), toml::Value::Array(arch));
    let header = toml::to_string(&t).map_err(|e| ReverseError::Spec(e.to_string()))?;
    let src = format!("+++\n# Written by /reverse: the header is measured, the body is judged (08 §7).\n{header}+++\n{}\n", d.body.trim());
    let p = parse_style(&src);
    if p.doc.is_none() || p.diagnostics.has_errors() {
        let text: Vec<String> = p.diagnostics.0.iter().map(ToString::to_string).collect();
        return Err(ReverseError::Spec(format!("style.cue does not lint:\n{}", text.join("\n"))));
    }
    Ok(src)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use cue_contracts::craft::LutSpec;

    fn measured() -> Measured {
        let grade: LutSpec = serde_json::from_value(serde_json::json!({"name": "g"})).unwrap();
        Measured {
            input: "ref.mp4".into(),
            duration_s: 30.0,
            cuts_per_min: 40.0,
            shot_mean_s: 1.5,
            palette: vec!["#101010".into(), "#E8432A".into(), "#2A6BE8".into()],
            accent: Some("#E8432A".into()),
            grade,
            type_events: vec![],
        }
    }

    #[test]
    fn the_header_is_measured_and_the_result_lints() {
        let base = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../library/raw.style.cue")).unwrap();
        let id = Name::parse("fast-red").unwrap();
        let m = [measured()];
        let arch = [archetype("keyword-caption: the one word a sentence leans on").unwrap()];
        let comps = [Name::parse("keyword-caption").unwrap()];
        let src = synthesise(&Draft {
            base: &base,
            id: &id,
            measured: &m,
            lut: Some("resources/luts/fast-red-grade.cube"),
            body: "## how it edits\n\nA keyword lands on the stressed word of most beats; the rest stay raw.",
            archetypes: &arch,
            components: &comps,
        })
        .unwrap();
        let doc = parse_style(&src).doc.unwrap();
        assert_eq!(doc.header.template.id.as_str(), "fast-red");
        assert!(src.contains("accent = \"#E8432A\"") && src.contains("accent-2 = \"#2A6BE8\""), "{src}");
        assert!(src.contains("pacing = \"snappy\""), "{src}");
        assert!(src.contains("component = \"keyword-caption\""), "{src}");
        assert!(src.contains("id = \"raw\""));
        assert!(archetype("no colon").is_err() && archetype("Bad Id: x").is_err());
        // prose past 250 words is the style lint's, and it holds here too
        let long = "word ".repeat(300);
        assert!(synthesise(&Draft { base: &base, id: &id, measured: &m, lut: None, body: &long, archetypes: &[], components: &[] }).is_err());
    }
}
