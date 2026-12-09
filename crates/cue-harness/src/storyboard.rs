//! `storyboard.kdl` (05 §3): printing (the parser lives in the contracts) and the verb's
//! structural rules. Warnings are returned, never applied: the storyboard verb does not rewrite
//! the model's plan.

use cue_contracts::doc::storyboard::{StoryKind, StoryLine, StoryRes, StoryStatus, Storyboard};
use cue_doc::print::q;

fn tag<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_value(v).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()
}

fn line(l: &StoryLine, out: &mut String) {
    out.push_str(&format!("    beat {} archetype={}", q(l.beat.as_str()), q(l.archetype.as_str())));
    if let Some(k) = &l.key {
        out.push_str(&format!(" key={}", q(k)));
    }
    if !l.res.is_empty() {
        let r: Vec<String> = l
            .res
            .iter()
            .map(|r| match r {
                StoryRes::Res(r) => r.to_string(),
                StoryRes::Asset(a) => a.to_string(),
            })
            .collect();
        out.push_str(&format!(" res={}", q(&r.join(","))));
    }
    if let Some(i) = &l.idea {
        out.push_str(&format!(" idea={}", q(i)));
    }
    if let Some(h) = &l.hero {
        out.push_str(&format!(" hero={}", q(h.as_str())));
    }
    if let Some(t) = &l.transition_in {
        out.push_str(&format!(" transition_in={}", q(&tag(t))));
    }
    if let Some(n) = l.ladder {
        out.push_str(&format!(" ladder={n}"));
    }
    out.push('\n');
}

/// Print a storyboard as `storyboard.kdl`.
#[must_use]
pub fn print_storyboard(sb: &Storyboard) -> String {
    let mut out = String::from("storyboard");
    if sb.kind == StoryKind::MotionGraphics {
        out.push_str(" kind=\"motion-graphics\"");
    }
    if let Some(s) = &sb.space {
        out.push_str(&format!(" space={}", q(s)));
    }
    out.push_str(&format!(" status={} {{\n", q(if sb.status == StoryStatus::Approved { "approved" } else { "draft" })));
    for h in &sb.heroes {
        out.push_str(&format!("    hero {} ref={}", q(h.name.as_str()), q(h.asset.as_str())));
        if let Some(r) = &h.role {
            out.push_str(&format!(" role={}", q(r)));
        }
        out.push('\n');
    }
    for m in &sb.motifs {
        out.push_str(&format!("    motif {} ref={}", q(m.name.as_str()), q(m.asset.as_str())));
        if let Some(r) = &m.role {
            out.push_str(&format!(" role={}", q(r)));
        }
        out.push('\n');
    }
    if let Some(a) = &sb.accent {
        out.push_str(&format!("    accent token={} thread={}\n", q(a.token.as_str()), q(&a.thread.join(", "))));
    }
    for l in &sb.beats {
        line(l, &mut out);
    }
    out.push_str("}\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use cue_contracts::doc::storyboard::parse_storyboard;

    #[test]
    fn fixtures_round_trip() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../contracts/fixtures/storyboard/valid");
        let mut n = 0;
        for e in std::fs::read_dir(dir).unwrap() {
            let src = std::fs::read_to_string(e.unwrap().path()).unwrap();
            let a = parse_storyboard(&src).doc.unwrap();
            let printed = print_storyboard(&a);
            let b = parse_storyboard(&printed);
            assert!(!b.diagnostics.has_errors(), "{printed}\n{:?}", b.diagnostics);
            assert_eq!(b.doc.unwrap(), a, "{printed}");
            n += 1;
        }
        assert!(n >= 2);
    }
}
