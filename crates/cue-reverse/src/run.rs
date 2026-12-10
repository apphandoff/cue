//! The run: the `/reverse` pipeline as a resumable state machine over the journal. cue owns
//! the stages it can measure (detect, measure, prove, present); the model, a [`Brain`],
//! owns judgment and forging, through the Toolsmith tools only. Each stage opens and closes
//! with an event, every tool call is journaled with its proof, and a resumed run skips what
//! the journal says is done and carries on with the budget it has left.

use std::path::Path;

use async_trait::async_trait;
use cue_contracts::codes::Code;
use cue_contracts::reverse::{
    Measured, ReverseEvent, ReverseMode, ReverseRequest, ReverseStage, ReverseStageState, ToolsmithCall, ToolsmithResult,
};
use cue_contracts::verbs::ToolDef;

use crate::ReverseError;
use crate::forge::Forge;
use crate::journal::Journal;

/// The default budget of tool calls (a multi-hour run is long, not unbounded).
pub const DEFAULT_BUDGET: u32 = 400;

/// What the brain sees before each move.
#[derive(Debug)]
pub struct View<'a> {
    pub request: &'a ReverseRequest,
    pub measured: &'a [Measured],
    /// The beats a proof can render in.
    pub beats: &'a [String],
    /// The answer to the brain's previous call.
    pub last: Option<&'a ToolsmithResult>,
    pub used: u32,
    pub budget: u32,
}

/// The brain's next move.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    Call(Box<ToolsmithCall>),
    /// A completed call executed by the ACP Toolsmith MCP server.
    Executed(Box<ToolsmithResult>),
    /// Words between calls, for the run card.
    Note(String),
    /// The style is written; stop forging.
    Finish,
}

/// The model side of a run.
#[async_trait(?Send)]
pub trait Brain {
    async fn next(&mut self, view: &View<'_>) -> Result<Step, ReverseError>;
}

/// The Toolsmith tools for a native-loop model: one per [`ToolsmithCall`] variant, its input
/// schema cut from the contract's own JSON schema (so the two never drift), plus `finish`.
#[must_use]
pub fn tool_defs() -> Vec<ToolDef> {
    let root = serde_json::to_value(schemars::schema_for!(ToolsmithCall)).unwrap_or_default();
    let defs = root.get("$defs").cloned().unwrap_or_default();
    let mut out = Vec::new();
    for v in root.get("oneOf").and_then(|v| v.as_array()).into_iter().flatten() {
        let name = v.pointer("/properties/tool/const").and_then(|c| c.as_str()).unwrap_or_default().to_owned();
        if name.is_empty() {
            continue;
        }
        let mut schema = v.clone();
        if let Some(p) = schema.get_mut("properties").and_then(|p| p.as_object_mut()) {
            p.remove("tool");
        }
        if let Some(r) = schema.get_mut("required").and_then(|r| r.as_array_mut()) {
            r.retain(|x| x != "tool");
        }
        let description = schema.get("description").and_then(|d| d.as_str()).unwrap_or_default().to_owned();
        if let Some(o) = schema.as_object_mut() {
            o.insert("$defs".into(), defs.clone());
            o.remove("description");
        }
        out.push(ToolDef { name, description, input_schema: schema });
    }
    out.push(ToolDef {
        name: "finish".into(),
        description: "End forging: the style is written and every archetype it enables is proven.".into(),
        input_schema: serde_json::json!({"type": "object", "properties": {}}),
    });
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// Read a native-loop tool call back into a [`Step`].
///
/// # Errors
/// An unknown tool or input that does not fit its schema.
pub fn step_of(name: &str, input: &serde_json::Value) -> Result<Step, ReverseError> {
    if name == "finish" {
        return Ok(Step::Finish);
    }
    let mut v = input.clone();
    match v.as_object_mut() {
        Some(o) => {
            o.insert("tool".into(), name.into());
        }
        None => return Err(ReverseError::Spec(format!("{name}: the input is an object"))),
    }
    serde_json::from_value(v).map(|c| Step::Call(Box::new(c))).map_err(|e| ReverseError::Spec(format!("{name}: {e}")))
}

fn stage(j: &mut Journal, s: ReverseStage, state: ReverseStageState) -> Result<(), ReverseError> {
    j.emit(ReverseEvent::Stage { stage: s, state }).map(|_| ())
}

fn fail(j: &mut Journal, code: Code, message: String) -> ReverseError {
    let _ = j.emit(ReverseEvent::Failed { code, message: message.clone() });
    ReverseError::Spec(message)
}

/// Run (or resume) a `/reverse` run to its template. Returns the draft template's folder.
///
/// # Errors
/// The request is refused (08 §14), the journal cannot be written, the brain fails, or the
/// run ends without a style that lints.
pub async fn run(req: &ReverseRequest, forge: &mut Forge, j: &mut Journal, brain: &mut dyn Brain) -> Result<String, ReverseError> {
    let budget = if req.budget == 0 { DEFAULT_BUDGET } else { req.budget };
    if !j.started() {
        j.emit(ReverseEvent::Started { mode: req.mode, inputs: req.inputs.len() as u32, budget })?;
    }
    if j.finished() {
        return Err(ReverseError::Spec(format!("{} already ended; start a new run", j.path().display())));
    }

    // 1 · detect (08 §3, §14)
    if !j.stage_closed(ReverseStage::Detect) {
        stage(j, ReverseStage::Detect, ReverseStageState::Started)?;
        if req.mode == ReverseMode::Finished && req.inputs.len() < 2 {
            return Err(fail(j, Code::Args, "2+ finished videos are needed to separate a style from one-off choices".into()));
        }
        if req.inputs.is_empty() {
            return Err(fail(j, Code::Args, "a run needs at least one input".into()));
        }
        for i in &req.inputs {
            if !Path::new(&i.path).exists() {
                return Err(fail(j, Code::NotFound, format!("{} is not on disk", i.path)));
            }
        }
        stage(j, ReverseStage::Detect, ReverseStageState::Done)?;
    }

    // 2 · decompose: type and anchors come from each input's index (stage 3 reads them)
    if !j.stage_closed(ReverseStage::Decompose) {
        stage(j, ReverseStage::Decompose, ReverseStageState::Skipped)?;
        j.emit(ReverseEvent::Note {
            text: "decomposition reads the index's own tracks (source text, subject, mattes); showcase splitting is not built yet, so inputs are taken as given".into(),
        })?;
    }

    // 3 · measure every input once
    forge.measured = j.measured();
    if !j.stage_closed(ReverseStage::Measure) {
        stage(j, ReverseStage::Measure, ReverseStageState::Started)?;
        let total = req.inputs.len() as u32;
        for (k, i) in req.inputs.iter().enumerate() {
            if forge.measured.iter().any(|m| m.input == Path::new(&i.path).display().to_string()) {
                continue;
            }
            j.emit(ReverseEvent::Progress { stage: ReverseStage::Measure, done: k as u32, total, note: i.path.clone() })?;
            let m = forge.measure(Path::new(&i.path)).map_err(|e| fail(j, Code::Internal, e.to_string()))?;
            forge.measured.push(m.clone());
            j.emit(ReverseEvent::Measured { measured: Box::new(m) })?;
        }
        stage(j, ReverseStage::Measure, ReverseStageState::Done)?;
    }

    // 4–6 · vocabulary, judgment and forging are the brain's, through the Toolsmith
    let beats = forge.beats();
    let mut used = j.tools().len() as u32;
    let mut last: Option<ToolsmithResult> = j.tools().last().map(|r| (*r).clone());
    if !j.stage_closed(ReverseStage::Forge) {
        stage(j, ReverseStage::Forge, ReverseStageState::Started)?;
        while used < budget {
            let measured = forge.measured.clone();
            let view = View { request: req, measured: &measured, beats: &beats, last: last.as_ref(), used, budget };
            match brain.next(&view).await {
                Ok(Step::Finish) => break,
                Ok(Step::Note(text)) => {
                    j.emit(ReverseEvent::Note { text })?;
                }
                Ok(Step::Executed(r)) => {
                    j.emit(ReverseEvent::Tool { result: r.clone() })?;
                    last = Some(*r);
                    used += 1;
                }
                Ok(Step::Call(c)) => {
                    let c = *c;
                    let progress = format!("{} ({}/{budget})", c.tool(), used + 1);
                    j.emit(ReverseEvent::Progress { stage: ReverseStage::Forge, done: used, total: budget, note: progress })?;
                    let r = forge.call(&c);
                    if let (ToolsmithCall::FileGap { gap }, true) = (&c, r.ok) {
                        j.emit(ReverseEvent::Gap { gap: gap.clone() })?;
                    }
                    j.emit(ReverseEvent::Tool { result: Box::new(r.clone()) })?;
                    last = Some(r);
                    used += 1;
                }
                Err(e) => return Err(fail(j, Code::Provider, e.to_string())),
            }
        }
        if used >= budget {
            j.emit(ReverseEvent::Note { text: format!("the budget of {budget} tool calls is spent") })?;
        }
        stage(j, ReverseStage::Forge, ReverseStageState::Done)?;
    }

    // 6 · synthesis must have produced a style that lints
    let wrote = j.tools().iter().rev().find(|r| r.tool == "write_style" && r.ok).and_then(|r| r.artifact.clone());
    let Some(template) = wrote else {
        return Err(fail(j, Code::StyleSchema, "the run ended without a style.cue that lints (write_style never passed)".into()));
    };
    if !j.stage_closed(ReverseStage::Synthesise) {
        stage(j, ReverseStage::Synthesise, ReverseStageState::Done)?;
    }

    // 7 · prove: paired rebuild frames exist for the eyes; the blind pairwise verdict is the
    // interface's and the eyes provider's (08 §8)
    if !j.stage_closed(ReverseStage::Prove) {
        let paired = j.tools().iter().filter(|r| r.tool == "render_compare" && r.ok).count();
        let state = if paired > 0 { ReverseStageState::Done } else { ReverseStageState::Skipped };
        stage(j, ReverseStage::Prove, state)?;
        if paired == 0 {
            j.emit(ReverseEvent::Note { text: "no rebuild was rendered beside its reference: the template is unproven".into() })?;
        }
    }

    // 8 · present
    stage(j, ReverseStage::Present, ReverseStageState::Done)?;
    j.emit(ReverseEvent::Done { template: template.clone() })?;
    Ok(template)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn every_toolsmith_call_is_a_tool_and_reads_back() {
        let defs = tool_defs();
        let names: Vec<&str> = defs.iter().map(|d| d.name.as_str()).collect();
        for n in [
            "measure",
            "create_shader",
            "create_effect",
            "create_web_effect",
            "create_curve",
            "craft",
            "render_compare",
            "write_style",
            "file_gap",
            "finish",
        ] {
            assert!(names.contains(&n), "{n} missing from {names:?}");
        }
        let shader = defs.iter().find(|d| d.name == "create_shader").unwrap();
        assert!(shader.input_schema.pointer("/properties/tool").is_none());
        assert!(!shader.description.is_empty());
        let s = step_of("create_shader", &serde_json::json!({"name": "ripple", "wgsl": "fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> { return scene(uv); }"})).unwrap();
        assert!(matches!(s, Step::Call(c) if matches!(*c, ToolsmithCall::CreateShader { .. })));
        assert_eq!(step_of("finish", &serde_json::json!({})).unwrap(), Step::Finish);
        assert!(step_of("create_shader", &serde_json::json!({"name": "x"})).is_err());
        assert!(step_of("rm_rf", &serde_json::json!({})).is_err());
    }
}
