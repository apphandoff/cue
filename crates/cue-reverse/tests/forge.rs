//! The Toolsmith on real footage: a scripted brain drives a whole run on the indexed smoke
//! clip (`target/v1-smoke`): measure, forge a shader that must change the frame, forge an
//! effect that must pass the registry, compile, render and critic gate 1, reject a broken
//! shader with located diagnostics, render a rebuild beside the reference, write the style,
//! and resume from the journal. Without the indexed clip (a fresh checkout) it says so and
//! returns: it never fakes a render.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::VecDeque;
use std::path::PathBuf;

use cue_contracts::ids::Name;
use cue_contracts::reverse::{ReverseEvent, ReverseInput, ReverseMode, ReverseRequest, ToolsmithCall};
use cue_reverse::{Brain, Forge, ForgePaths, Journal, ReverseError, Step, View};

struct Script(VecDeque<Step>, Vec<(String, bool, Vec<String>)>);

#[async_trait::async_trait(?Send)]
impl Brain for Script {
    async fn next(&mut self, v: &View<'_>) -> Result<Step, ReverseError> {
        if let Some(r) = v.last {
            self.1.push((r.tool.clone(), r.ok, r.checks.iter().map(|c| format!("{} {} {}", c.check, c.pass, c.detail)).collect()));
        }
        Ok(self.0.pop_front().unwrap_or(Step::Finish))
    }
}

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

const RIPPLE: &str = "// @pad 0.02
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let w = sin(uv.y * 80.0 + time() * 6.0) * 0.004 * (1.0 + param_or(0u, 1.0));
    return scene(uv + vec2(w, 0.0));
}
";

const EFFECT: &str = r#"component "stamp-word" version=1 {
    effect category="emphasis" use-when="one word stamped beside the speaker, slammed in on the stress"
    slots {
        word kind="text"
    }
    anchors primary="subject.head" allow="frame.center"
    sides "front"
    dials {
        size range="0.7..1.3" default=1.0
        lift range="0..0.3" default=0.2
    }
    looks "slam" "snap-settle"
    speed default="default"

    layer "word" text role="display" slot="slot.word" anchor="primary" offset="0,dial.lift" size="dial.size*0.09" z=0 in="slam" out="fade"
}
"#;

#[test]
fn a_scripted_run_forges_proves_and_resumes_on_real_footage() {
    let clip = root().join("target/v1-smoke/clip1.mp4");
    let index = root().join("target/v1-smoke/index");
    if !clip.exists() || !index.exists() {
        eprintln!("skipped: target/v1-smoke/clip1.mp4 is not indexed here (run the v1 smoke setup)");
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let paths = ForgePaths {
        clip: clip.clone(),
        index_root: index,
        library: root().join("library"),
        draft: dir.path().join("template"),
        // the proof frames stay where a human can look at them
        frames: root().join("target/v1-smoke/out/reverse"),
        gaps: dir.path().join("missing-capabilities.md"),
    };
    let mut forge = Forge::open(paths.clone(), Name::parse("smoke-style").unwrap()).unwrap();
    // b04: he leans into frame right and gestures, the hardest of the first beats
    let b = forge.beats()[3].clone();
    let sample = format!("beat \"{b}\" {{\n    component \"{b}.stamp\" use=\"stamp-word\" {{\n        slots word=\"ship\"\n    }}\n}}\n");
    let script = vec![
        Step::Note("measuring the reference, then forging what it needs".into()),
        Step::Call(Box::new(ToolsmithCall::CreateShader { name: Name::parse("ripple").unwrap(), wgsl: RIPPLE.into(), params: vec![1.0] })),
        Step::Call(Box::new(ToolsmithCall::CreateShader {
            name: Name::parse("broken").unwrap(),
            wgsl: "fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {\n    return scene(uv) * nope;\n}\n".into(),
            params: vec![],
        })),
        Step::Call(Box::new(ToolsmithCall::CreateEffect { name: Name::parse("stamp-word").unwrap(), kdl: EFFECT.into(), sample: sample.clone() })),
        Step::Call(Box::new(ToolsmithCall::CreateEffect {
            name: Name::parse("stamp-word").unwrap(),
            // set beside the head it rides with him, clear of the face and inside the rail
            kdl: EFFECT
                .replace(r#"lift range="0..0.3" default=0.2"#, r#"lift range="0.05..0.2" default=0.12"#)
                .replace(r#"offset="0,dial.lift""#, r#"offset="0.15,dial.lift""#)
                .replace(r#"size="dial.size*0.09""#, r#"size="dial.size*0.05""#),
            sample: sample.clone(),
        })),
        Step::Call(Box::new(ToolsmithCall::RenderCompare { scene: sample, frames: vec![format!("{b}:0.6")], reference_s: vec![3.0] })),
        Step::Call(Box::new(ToolsmithCall::WriteStyle {
            body: "## how it edits\n\nMost beats stay raw. One stamped word lands on the stress of a claim.".into(),
            archetypes: vec!["stamp-word: the one word a claim leans on".into()],
            components: vec![Name::parse("stamp-word").unwrap()],
        })),
    ];
    let req = ReverseRequest {
        mode: ReverseMode::Tutorial,
        inputs: vec![ReverseInput { path: clip.display().to_string(), note: None }],
        target: None,
        budget: 20,
    };
    let mut brain = Script(script.into(), Vec::new());
    let mut j = Journal::open(dir.path(), "run-1").unwrap();
    let template = pollster::block_on(cue_reverse::run(&req, &mut forge, &mut j, &mut brain)).unwrap();
    // the last answer is read on the Finish turn
    let log = &brain.1;
    let by = |i: usize| &log[i];
    assert_eq!(log.len(), 6, "{log:#?}");
    assert!(by(0).1, "the ripple forges and proves: {:?}", by(0).2);
    assert!(by(0).2.iter().any(|c| c.starts_with("changes-the-frame true")), "{:?}", by(0).2);
    assert!(!by(1).1 && by(1).2.iter().any(|c| c.starts_with("naga false 2:")), "located at the author's line: {:?}", by(1).2);
    assert!(!by(2).1 && by(2).2.iter().any(|c| c.starts_with("critic-gate-1 false") && c.contains("subject.face")), "a word stamped on the face fails gate 1: {:?}", by(2).2);
    assert!(by(3).1, "set beside the head it passes registry, compile, gate 1 and renders: {:?}", by(3).2);
    assert!(by(4).1, "{:?}", by(4).2);
    assert!(by(5).1, "{:?}", by(5).2);

    let style = std::fs::read_to_string(PathBuf::from(&template).join("style.cue")).unwrap();
    assert!(style.contains("lut = \"resources/luts/smoke-style-grade.cube\""), "{style}");
    assert!(PathBuf::from(&template).join("resources/luts/smoke-style-grade.cube").exists());
    assert!(PathBuf::from(&template).join("plugins/ripple.wgsl").exists());
    assert!(!PathBuf::from(&template).join("plugins/broken.wgsl").exists(), "a failed shader is never filed");
    let measured = j.measured();
    assert_eq!(measured.len(), 1);
    assert!(measured[0].cuts_per_min > 0.0 && !measured[0].palette.is_empty(), "{:?}", measured[0]);
    assert!(matches!(j.events().last().unwrap().event, ReverseEvent::Done { .. }));
    let seqs: Vec<u64> = j.events().iter().map(|e| e.seq).collect();
    assert!(seqs.windows(2).all(|w| w[1] == w[0] + 1), "gapless sequence");

    // a finished run refuses to run again; its journal replays whole
    drop(j);
    let mut j = Journal::open(dir.path(), "run-1").unwrap();
    assert_eq!(j.since(0).len(), seqs.len());
    let mut again = Script(VecDeque::new(), Vec::new());
    let mut forge = Forge::open(paths, Name::parse("smoke-style").unwrap()).unwrap();
    assert!(pollster::block_on(cue_reverse::run(&req, &mut forge, &mut j, &mut again)).is_err());
}
