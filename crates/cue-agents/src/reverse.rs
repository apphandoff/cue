//! The Toolsmith's brain: a native-loop main model driving a `/reverse` run (08 §13) through
//! the Toolsmith tools only. The run (`cue-reverse`) owns the stages and every proof; this side
//! keeps the conversation: the brief, what was measured, each call's checks and frames, and
//! the model's own words between calls, which the run journals as notes.
//!
//! An ACP agent owns its own loop and reaches tools over MCP; the Toolsmith's tools are not on
//! cue's ordinary MCP surface. An ACP run mounts the separate Toolsmith server.

use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use cue_contracts::ids::{CallId, MsgId, SpaceId};
use cue_contracts::log::{WireBlock, WireMessage, WireRole};
use cue_contracts::traits::{MainProvider, ProviderSession, SessionConfig, TurnInput, TurnSink};
use cue_reverse::{Brain, ReverseError, Step, View};

/// The standing brief: what the Toolsmith is for and the laws its artifacts are held to.
pub const BRIEF: &str = "You are cue's Toolsmith, running /reverse. You rebuild an editor's style, you never describe it.

cue has already measured each reference (cuts, palette, accent, the grade as a LUT spec, burnt-in type and its entrance curves); the numbers are below and they write the template's header. Your job is judgment and tools:
1. Decide which moments the editor adds (archetypes) and when they stay raw.
2. For each archetype, reuse a library effect, or forge what is missing: create_web_effect (offline scene.html plus a web manifest), create_effect (a component with an `effect` block and at most 4 dials, proven by a sample scene on the reference clip), create_shader (WGSL `fn effect(uv, px) -> vec4<f32>` over cue's prelude: scene(), matte(), time(), param_or()), create_curve (fit a motion), craft (strokes, arrows, LUTs, masks, textures).
3. Look at every proof: each call returns checks (naga, 64x64 dry run, renders, changes-the-frame, deterministic, registry, compiles, critic gate 1) and frames. A failed check is yours to fix; never move on with a failing artifact.
4. render_compare a rebuild beside the reference at matching moments.
5. write_style: a body of at most 250 words, every line backed by what you measured or saw, archetypes as `<id>: <when>`, and the components they use.
6. A look that only a hack reproduces: file_gap with the one primitive that would make it effortless.
7. Call finish when the style is written and proven.

Laws: no linear easing on visible motion, no raw coordinates, nothing over the face, hands, mic or burnt-in text, nothing in the reel's UI zones; an effect anchors to the subject or a free zone so it rides the footage.";

#[derive(Default)]
struct Collect(Mutex<String>);

impl TurnSink for Collect {
    fn text_delta(&self, _: &MsgId, text: &str) {
        if let Ok(mut s) = self.0.lock() {
            s.push_str(text);
        }
    }
    fn tool_call_start(&self, _: &CallId, _: &str) {}
    fn tool_args_delta(&self, _: &CallId, _: &str) {}
    fn permission(&self, _: &str, _: &[String]) -> Option<String> {
        None
    }
}

/// Trim a tool answer for the wire: head and tail of an over-long payload (the journal keeps
/// it whole).
fn clip(s: String, max: usize) -> String {
    if s.len() <= max {
        return s;
    }
    let cut = |i: usize| (0..=i).rev().find(|j| s.is_char_boundary(*j)).unwrap_or(0);
    let head = &s[..cut(max * 2 / 3)];
    let tail = &s[cut(s.len() - max / 3)..];
    format!("{head}\n…[{} bytes cut; the run journal has all of it]…\n{tail}", s.len() - head.len() - tail.len())
}

/// A native-loop model as the run's brain.
pub struct ModelBrain {
    provider: Arc<dyn MainProvider>,
    space: SpaceId,
    model: Option<String>,
    session: Option<ProviderSession>,
    msgs: Vec<WireMessage>,
    /// Calls from the model's last turn not yet run, and the answers already in.
    queue: VecDeque<(CallId, Step)>,
    open: Option<CallId>,
    answers: Vec<WireBlock>,
    /// The brief's measured part is sent once, on the first turn.
    briefed: bool,
    ledger: BTreeMap<String, String>,
}

impl std::fmt::Debug for ModelBrain {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ModelBrain").field("messages", &self.msgs.len()).finish_non_exhaustive()
    }
}

impl ModelBrain {
    #[must_use]
    pub fn new(provider: Arc<dyn MainProvider>, space: SpaceId, model: Option<String>) -> ModelBrain {
        ModelBrain {
            provider,
            space,
            model,
            session: None,
            msgs: Vec::new(),
            queue: VecDeque::new(),
            open: None,
            answers: Vec::new(),
            briefed: false,
            ledger: BTreeMap::new(),
        }
    }

    fn situation(v: &View<'_>) -> String {
        let measured = serde_json::to_string_pretty(v.measured).unwrap_or_default();
        let notes: Vec<String> = v
            .request
            .inputs
            .iter()
            .map(|i| format!("- {}{}", i.path, i.note.as_deref().map(|n| format!(" ({n})")).unwrap_or_default()))
            .collect();
        format!(
            "Mode: {:?}. Budget: {} tool calls ({} used).\nInputs:\n{}\n\nProof scenes render on the first input; its beats: {}.\nA scene body is KDL beats, e.g. beat \"b03\" {{ component \"b03.x\" use=\"<effect>\" {{ slots word=\"...\" }} }}.\n\nMeasured:\n{measured}",
            v.request.mode,
            v.budget,
            v.used,
            notes.join("\n"),
            v.beats.join(", "),
        )
    }

    fn compact(&mut self) {
        const KEEP: usize = 18;
        let bytes = self.msgs.iter().skip(2).map(|m| serde_json::to_vec(m).map_or(0, |x| x.len())).sum::<usize>();
        if bytes < 96_000 && self.msgs.len() <= KEEP + 8 {
            return;
        }
        let cut = self
            .msgs
            .iter()
            .enumerate()
            .skip(3)
            .take(self.msgs.len().saturating_sub(KEEP + 2))
            .filter(|(_, m)| matches!(m.role, WireRole::Assistant))
            .map(|(i, _)| i)
            .next_back();
        let Some(cut) = cut else { return };
        self.msgs.drain(2..cut);
        let ledger = self.ledger.values().rev().take(32).cloned().collect::<Vec<_>>().join("\n");
        self.msgs.insert(
            2,
            WireMessage {
                role: WireRole::User,
                blocks: vec![WireBlock::Text {
                    text: format!("Earlier tool results. Successful artifacts and unresolved failures:\n{ledger}"),
                }],
                cache_breakpoint: false,
            },
        );
    }

    async fn turn(&mut self) -> Result<(), ReverseError> {
        let pe = |e: cue_contracts::traits::ProviderError| ReverseError::Spec(format!("provider: {e}"));
        let session = match &self.session {
            Some(s) => s.clone(),
            None => {
                let cfg = SessionConfig {
                    space: self.space.clone(),
                    cwd: String::new(),
                    mcp_command: Vec::new(),
                    tools: cue_reverse::tool_defs(),
                    prefix: BRIEF.to_owned(),
                    model: self.model.clone(),
                    handoff: None,
                };
                let s = self.provider.start_session(cfg).await.map_err(pe)?;
                self.session = Some(s.clone());
                s
            }
        };
        self.compact();
        let sink = Collect::default();
        let end = self.provider.turn(&session, TurnInput::Projection(self.msgs.clone()), &sink).await.map_err(pe)?;
        let text = sink.0.lock().map(|s| s.clone()).unwrap_or_default();
        let mut blocks = Vec::new();
        if !text.trim().is_empty() {
            blocks.push(WireBlock::Text { text: text.clone() });
            self.queue.push_back((CallId::parse("note").map_err(|e| ReverseError::Spec(e.to_string()))?, Step::Note(text)));
        }
        let mut bad = Vec::new();
        for (id, name, input) in end.tool_calls {
            blocks.push(WireBlock::ToolUse { id: id.clone(), name: name.clone(), input: input.clone() });
            match cue_reverse::run::step_of(&name, &input) {
                Ok(step) => self.queue.push_back((id, step)),
                // a malformed call is answered at once, so the model can fix it
                Err(e) => bad.push(WireBlock::ToolResult { id, content: e.to_string(), is_error: true }),
            }
        }
        let called = blocks.iter().any(|b| matches!(b, WireBlock::ToolUse { .. }));
        self.msgs.push(WireMessage { role: WireRole::Assistant, blocks, cache_breakpoint: false });
        self.answers.extend(bad);
        if !called {
            // no tool call: the model has said its piece; the run is over
            self.queue.push_back((CallId::parse("finish").map_err(|e| ReverseError::Spec(e.to_string()))?, Step::Finish));
        }
        Ok(())
    }
}

#[async_trait(?Send)]
impl Brain for ModelBrain {
    async fn next(&mut self, v: &View<'_>) -> Result<Step, ReverseError> {
        if !self.briefed {
            self.msgs.push(WireMessage { role: WireRole::System, blocks: vec![WireBlock::Text { text: BRIEF.to_owned() }], cache_breakpoint: true });
            self.msgs.push(WireMessage { role: WireRole::User, blocks: vec![WireBlock::Text { text: Self::situation(v) }], cache_breakpoint: true });
            self.briefed = true;
        }
        // the answer to the call just run
        if let (Some(id), Some(r)) = (self.open.take(), v.last) {
            let item = r.artifact.as_deref().unwrap_or(&r.tool);
            let detail = r.checks.iter().filter(|c| !c.pass).map(|c| c.detail.as_str()).collect::<Vec<_>>().join(" / ");
            if r.ok {
                self.ledger.remove(&format!("{} failed", r.tool));
            }
            let key = if r.ok { format!("{} {item}", r.tool) } else { format!("{} failed", r.tool) };
            self.ledger.insert(
                key,
                clip(format!("{} {item} | {} | {detail}", r.tool, if r.ok { "passed" } else { "open" }), 320),
            );
            while self.ledger.len() > 64 {
                self.ledger.pop_first();
            }
            let content = clip(serde_json::to_string(r).unwrap_or_default(), 6000);
            self.answers.push(WireBlock::ToolResult { id, content, is_error: !r.ok });
        }
        loop {
            if let Some((id, step)) = self.queue.pop_front() {
                if let Step::Call(_) = &step {
                    self.open = Some(id);
                }
                return Ok(step);
            }
            if !self.answers.is_empty() {
                let blocks = std::mem::take(&mut self.answers);
                self.msgs.push(WireMessage { role: WireRole::Tool, blocks, cache_breakpoint: false });
                let left = v.budget.saturating_sub(v.used);
                self.msgs.push(WireMessage {
                    role: WireRole::User,
                    blocks: vec![WireBlock::Text { text: format!("{left} tool calls left.") }],
                    cache_breakpoint: false,
                });
            }
            self.turn().await?;
        }
    }
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct ToolsmithSession {
    pub paths: cue_reverse::ForgePaths,
    pub name: cue_contracts::ids::Name,
    pub measured: Vec<cue_contracts::reverse::Measured>,
    pub budget: u32,
    pub results: std::path::PathBuf,
}

pub struct AcpBrain {
    provider: Arc<dyn MainProvider>,
    space: SpaceId,
    model: Option<String>,
    setup: ToolsmithSession,
    config: std::path::PathBuf,
    queue: VecDeque<Step>,
    started: bool,
}

impl std::fmt::Debug for AcpBrain {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AcpBrain").field("space", &self.space).field("started", &self.started).finish_non_exhaustive()
    }
}

impl AcpBrain {
    pub fn new(
        provider: Arc<dyn MainProvider>,
        space: SpaceId,
        model: Option<String>,
        paths: cue_reverse::ForgePaths,
        name: cue_contracts::ids::Name,
        dir: std::path::PathBuf,
    ) -> Result<Self, String> {
        let dir = std::fs::canonicalize(dir).map_err(|e| e.to_string())?;
        Ok(Self {
            provider,
            space,
            model,
            config: dir.join("toolsmith-session.json"),
            setup: ToolsmithSession {
                paths,
                name,
                measured: Vec::new(),
                budget: 0,
                results: dir.join("toolsmith-results.jsonl"),
            },
            queue: VecDeque::new(),
            started: false,
        })
    }
}

#[async_trait(?Send)]
impl Brain for AcpBrain {
    async fn next(&mut self, v: &View<'_>) -> Result<Step, ReverseError> {
        if self.started {
            return Ok(self.queue.pop_front().unwrap_or(Step::Finish));
        }
        let io = |e: std::io::Error| ReverseError::Io(e.to_string());
        let provider_error =
            |e: cue_contracts::traits::ProviderError| ReverseError::Spec(format!("ACP Toolsmith: {e}"));
        self.started = true;
        self.setup.budget = v.budget.saturating_sub(v.used);
        self.setup.measured = v.measured.to_vec();
        std::fs::write(&self.setup.results, []).map_err(io)?;
        let bytes = serde_json::to_vec(&self.setup).map_err(|e| ReverseError::Spec(e.to_string()))?;
        std::fs::write(&self.config, bytes).map_err(io)?;
        let exe = std::env::current_exe().map_err(io)?.with_file_name(if cfg!(windows) {
            "cue-toolsmith-mcp.exe"
        } else {
            "cue-toolsmith-mcp"
        });
        let cfg = SessionConfig {
            space: self.space.clone(),
            cwd: std::env::current_dir().map_err(io)?.display().to_string(),
            mcp_command: vec![exe.display().to_string(), self.config.display().to_string()],
            tools: Vec::new(),
            prefix: BRIEF.into(),
            model: self.model.clone(),
            handoff: None,
        };
        let session = self.provider.start_session(cfg).await.map_err(provider_error)?;
        let sink = Collect::default();
        self.provider
            .turn(&session, TurnInput::Prompt(ModelBrain::situation(v)), &sink)
            .await
            .map_err(provider_error)?;
        let results = std::fs::read_to_string(&self.setup.results).map_err(io)?;
        for line in results.lines() {
            let result = serde_json::from_str(line).map_err(|e| ReverseError::Spec(e.to_string()))?;
            self.queue.push_back(Step::Executed(result));
        }
        let note = sink.0.into_inner().unwrap_or_default();
        if !note.trim().is_empty() {
            self.queue.push_back(Step::Note(note));
        }
        Ok(self.queue.pop_front().unwrap_or(Step::Finish))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_over_long_answer_keeps_its_head_and_tail() {
        let s = format!("{}{}", "a".repeat(5000), "z".repeat(5000));
        let c = clip(s, 3000);
        assert!(c.len() < 3200 && c.starts_with('a') && c.ends_with('z') && c.contains("bytes cut"));
        assert_eq!(clip("short".into(), 10), "short");
    }
}
