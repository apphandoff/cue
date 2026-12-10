//! `missing-capabilities.md` (08 §12): the engine's R&D queue. One entry per visual problem; a
//! repeat sighting raises `seen` on the existing entry and never adds a twin. /reverse writes
//! here and never patches the engine.

use std::path::Path;

use cue_contracts::reverse::Gap;

use crate::ReverseError;

const HEAD: &str = "# missing capabilities\n\nThe looks /reverse could only reproduce through a hack, and the one primitive that would make each effortless (08 §12).\n";

/// Where an upsert landed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Filed {
    /// The entry was already open: its sightings were merged.
    pub existed: bool,
    /// Sightings after the merge.
    pub seen: usize,
}

fn render(g: &Gap, seen: &[String], status: &str) -> String {
    let list = |v: &[String]| v.join(", ");
    format!(
        "## gap: {}\nstatus: {status}\nseen: {} · {}\neffect: {}\nhack today: {}\nprimitive: {}\nchecked: {}\nunlocks: {}\n",
        g.name.as_str(),
        seen.len(),
        seen.join(" · "),
        g.effect.trim(),
        g.hack.trim(),
        g.primitive.trim(),
        list(&g.checked),
        list(&g.unlocks),
    )
}

/// The file's entries as (name, text), in order, after its head.
fn entries(src: &str) -> (String, Vec<(String, String)>) {
    let mut head = String::new();
    let mut out: Vec<(String, String)> = Vec::new();
    for line in src.split_inclusive('\n') {
        if let Some(name) = line.strip_prefix("## gap: ") {
            out.push((name.trim().to_owned(), line.to_owned()));
        } else if let Some(last) = out.last_mut() {
            last.1.push_str(line);
        } else {
            head.push_str(line);
        }
    }
    (head, out)
}

fn field<'a>(entry: &'a str, key: &str) -> Option<&'a str> {
    entry.lines().find_map(|l| l.strip_prefix(key).map(str::trim))
}

/// File `gap` in the markdown file at `path`, creating it when absent.
///
/// # Errors
/// The file cannot be read or written, or the gap names no sighting.
pub fn upsert(path: &Path, gap: &Gap) -> Result<Filed, ReverseError> {
    if gap.seen.is_empty() || gap.primitive.trim().is_empty() || gap.effect.trim().is_empty() {
        return Err(ReverseError::Spec("a gap names the effect, one primitive and where it was seen".into()));
    }
    let src = match std::fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(ReverseError::Io(format!("{}: {e}", path.display()))),
    };
    let (mut head, mut list) = entries(&src);
    if head.trim().is_empty() {
        head = HEAD.to_owned();
    }
    let filed = match list.iter_mut().find(|(n, _)| n == gap.name.as_str()) {
        Some((_, text)) => {
            let status = field(text, "status:").unwrap_or("open").to_owned();
            // `seen: 3 · a · b · c`: the count, then the sightings
            let mut seen: Vec<String> = field(text, "seen:")
                .map(|s| s.split(" · ").skip(1).map(str::to_owned).filter(|x| !x.is_empty()).collect())
                .unwrap_or_default();
            for s in &gap.seen {
                if !seen.contains(s) {
                    seen.push(s.clone());
                }
            }
            *text = render(gap, &seen, &status) + "\n";
            Filed { existed: true, seen: seen.len() }
        }
        None => {
            let mut seen = gap.seen.clone();
            seen.dedup();
            list.push((gap.name.as_str().to_owned(), render(gap, &seen, "open") + "\n"));
            Filed { existed: false, seen: seen.len() }
        }
    };
    let mut out = head.trim_end().to_owned() + "\n\n";
    for (_, t) in &list {
        out.push_str(t.trim_end());
        out.push_str("\n\n");
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| ReverseError::Io(format!("{}: {e}", dir.display())))?;
    }
    let tmp = path.with_extension("md.tmp");
    std::fs::write(&tmp, out.trim_end().to_owned() + "\n").map_err(|e| ReverseError::Io(format!("{}: {e}", tmp.display())))?;
    std::fs::rename(&tmp, path).map_err(|e| ReverseError::Io(format!("{}: {e}", path.display())))?;
    Ok(filed)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use cue_contracts::ids::Name;

    fn gap(seen: &[&str]) -> Gap {
        Gap {
            name: Name::parse("pixel-mosaic-trail").unwrap(),
            effect: "a moving object leaves a trail of square blocks that fade behind it".into(),
            hack: "particles + pixelate over 6 duplicated layers".into(),
            primitive: "`trail` fx: resamples a node's last n frames along its path".into(),
            checked: vec!["fx pixelate".into(), "particles-air".into()],
            unlocks: vec!["echo trails".into()],
            seen: seen.iter().map(|s| (*s).to_owned()).collect(),
        }
    }

    #[test]
    fn a_repeat_sighting_raises_seen_and_never_adds_a_twin() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("missing-capabilities.md");
        assert_eq!(upsert(&p, &gap(&["tut_a@07:02"])).unwrap(), Filed { existed: false, seen: 1 });
        // a human accepted it meanwhile: the status survives the merge
        let s = std::fs::read_to_string(&p).unwrap().replace("status: open", "status: accepted");
        std::fs::write(&p, s).unwrap();
        assert_eq!(upsert(&p, &gap(&["tut_a@07:02", "ref_b@00:12"])).unwrap(), Filed { existed: true, seen: 2 });
        let s = std::fs::read_to_string(&p).unwrap();
        assert_eq!(s.matches("## gap: pixel-mosaic-trail").count(), 1, "{s}");
        assert!(s.contains("seen: 2 · tut_a@07:02 · ref_b@00:12"), "{s}");
        assert!(s.contains("status: accepted"), "{s}");
        assert!(s.starts_with("# missing capabilities"));
        assert!(upsert(&p, &gap(&[])).is_err());
    }
}
