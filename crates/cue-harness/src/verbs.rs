//! The verbs (05 §1) behind the MCP surface. Each one validates, runs atomically (it commits
//! its whole diff or nothing), records its result under its `call_id` (a retry with the same
//! id returns the recorded result, 05 §1 idempotency) and returns the one envelope.
//!
//! This module holds the space-level verbs that read or plan: `clone`, `find`, `look`,
//! `storyboard`, `ask` and `history`, plus the engine bridge they share with the building verbs
//! ([`Harness::compile`], [`Harness::render_still`]).

// VerbError is the contract envelope's error (05 §6); it travels by value to the executor.
#![allow(clippy::result_large_err)]

use std::path::{Path, PathBuf};
use std::sync::Arc;

use cue_contracts::codes::{Code, Diagnostics};
use cue_contracts::doc::storyboard::{
    StoryContext, StoryKind, StoryStatus, Storyboard, check_story, parse_storyboard,
};
use cue_contracts::ids::{BeatId, CallId, ContentHash, FrameUri, GateId, HistoryRef, MediaRef, ResRef, RunId, Seq, SpaceId};
use cue_contracts::index::BeatRecord;
use cue_contracts::log::{LogKind, TxRecord};
use cue_contracts::media::CpuFrame;
use cue_contracts::run::{Gate, GateKind, GateOption};
use cue_contracts::time::Ticks;
use cue_contracts::traits::IndexReader;
use cue_contracts::verbs::{
    ArchetypeLine, AskArgs, BeatDetail, BeatSel, CloneArgs, CloneResult, ComponentLine, FindArgs, FindResult,
    FrameSize, HistoryArgs, HistoryOp, HistoryResult, LookArgs, LookQuery, LookResult, StoryboardArgs, StoryboardOp,
    StoryboardResult, VerbError, VerbResult, VerbStatus,
};
use cue_doc::compile::DocCompiler;
use cue_doc::ir::Ir;
use cue_doc::library::Library;
use cue_doc::resolve::Ctx;
use cue_index::reader::StoreReader;
use cue_index::source::{IndexLocator, IndexTracks};
use cue_media::export::{FileSource, Locator};
use cue_res::space::{SpaceRes, scope};
use cue_res::{FrameStore, ResDb};
use image::RgbaImage;
use serde_json::{Value, json};

use crate::HarnessError;
use crate::space::{Space, SpaceToml, space_id};
use crate::storyboard::print_storyboard;
use crate::templates::{Template, Templates, component_line, enabled};

/// What re-applying the taste layers did to each patch.
pub type PatchOutcomes = Vec<(cue_contracts::ids::PatchId, cue_doc::patch::PatchOutcome)>;

/// The uniform envelope the executor handles.
pub type Envelope = VerbResult<Value>;

/// A verb failure: a code, a path and a hint (05 §6).
#[must_use]
pub fn fail(code: Code, path: Option<&str>, hint: impl Into<String>) -> VerbError {
    let mut e = VerbError::new(code);
    e.path = path.map(str::to_owned);
    e.hint = hint.into();
    e
}

impl From<HarnessError> for VerbError {
    fn from(e: HarnessError) -> VerbError {
        match e {
            HarnessError::NotFound(m) => fail(Code::NotFound, None, m),
            HarnessError::Args(m) => fail(Code::Args, None, m),
            HarnessError::Conflict(m) => fail(Code::Conflict, None, m),
            HarnessError::Template(m) => fail(Code::StyleSchema, None, m),
            HarnessError::Storage(m) => fail(Code::Internal, None, m),
        }
    }
}

fn to_value<T: serde::Serialize>(v: &T) -> Result<Value, VerbError> {
    serde_json::to_value(v).map_err(|e| fail(Code::Internal, None, e.to_string()))
}

/// Everything the verbs share.
#[derive(Debug)]
pub struct Harness {
    pub spaces_root: PathBuf,
    pub templates: Templates,
    pub res: Arc<ResDb>,
    /// `~/.cue/index`: per-media index folders (02 §9).
    pub index_root: PathBuf,
    /// `~/.cue/blobs`: content-addressed media (`blob:<sha256>` → `<sha256>.<ext>`).
    pub blobs: PathBuf,
    pub models: PathBuf,
    pub library: Library,
}

/// One open space plus what compiling it needs.
#[derive(Debug)]
pub struct Open {
    pub space: Space,
    pub tpl: Template,
    pub res: SpaceRes,
}

impl Harness {
    /// The default harness over `~/.cue`, the repo's `templates/` and `library/`.
    pub fn new(
        cue_home: &Path,
        templates: Templates,
        res: Arc<ResDb>,
    ) -> Result<Harness, HarnessError> {
        let library = Library::load(&templates.library).map_err(|e| HarnessError::Storage(e.to_string()))?;
        Ok(Harness {
            spaces_root: cue_home.join("spaces"),
            index_root: cue_home.join("index"),
            blobs: cue_home.join("blobs"),
            models: cue_home.join("models"),
            templates,
            res,
            library,
        })
    }

    #[must_use]
    pub fn frames(&self) -> &FrameStore {
        self.res.frames()
    }

    /// Copy a media file into the blob store; returns its `blob:` ref.
    pub fn import_media(&self, path: &Path) -> Result<MediaRef, HarnessError> {
        let hash = cue_res::media::hash_path(path).map_err(|e| HarnessError::Storage(e.to_string()))?;
        std::fs::create_dir_all(&self.blobs).map_err(|e| HarnessError::Storage(e.to_string()))?;
        let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
        let dst = self.blobs.join(format!("{}.{ext}", hash.as_str()));
        if !dst.exists() && std::fs::hard_link(path, &dst).is_err() {
            std::fs::copy(path, &dst).map_err(|e| HarnessError::Storage(e.to_string()))?;
        }
        MediaRef::parse(&format!("blob:{}", hash.as_str())).map_err(|e| HarnessError::Storage(e.to_string()))
    }

    /// The file behind a media ref.
    pub fn media_path(&self, space: &Space, m: &MediaRef) -> Result<PathBuf, HarnessError> {
        if let Some(h) = m.as_str().strip_prefix("blob:") {
            let rd = std::fs::read_dir(&self.blobs).map_err(|_| HarnessError::NotFound(format!("{m}")))?;
            for e in rd.filter_map(Result::ok) {
                let p = e.path();
                if p.file_stem().is_some_and(|s| s == h) {
                    return Ok(p);
                }
            }
            return Err(HarnessError::NotFound(format!("{m} is not in the blob store")));
        }
        let name = m.as_str().trim_start_matches("media:");
        let p = space.path("media").join(name);
        if p.exists() { Ok(p) } else { Err(HarnessError::NotFound(format!("{m}"))) }
    }

    /// Open a space by id with its pinned template.
    pub fn open(&self, id: &str) -> Result<Open, HarnessError> {
        let space = Space::open(&self.spaces_root.join(id))?;
        let tpl_ref = space.template()?;
        let mut tpl = self.templates.resolve(&tpl_ref)?;
        // the space's own pinned copy is the truth (a template upgrade never reaches it silently)
        if let Some(src) = space.read("style.cue")? {
            tpl.style = crate::templates::load_style(&src, "style.cue")?;
            tpl.src = src;
        }
        let res = SpaceRes {
            db: self.res.clone(),
            scope: scope(&space.res_key(), (!tpl.is_raw()).then_some(space.toml.resources_key.as_str())),
            template_dir: tpl.dir.clone(),
            library_dir: self.templates.library.clone(),
        };
        Ok(Open { space, tpl, res })
    }

    fn reader(&self, o: &Open) -> StoreReader {
        StoreReader::new(self.index_root.clone(), Some(o.space.path("media")))
    }

    /// The beat records of every media in the space, in order. `E_INDEX_PENDING` while the
    /// beat build has not finished.
    pub fn records(&self, o: &Open) -> Result<Vec<BeatRecord>, VerbError> {
        let r = self.reader(o);
        let mut out = Vec::new();
        for m in &o.space.toml.media {
            let m = MediaRef::parse(m).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
            match r.beats(&m) {
                Ok(b) => out.extend(b),
                Err(e) => return Err(fail(Code::IndexPending, None, format!("{m}: {e}; index.ready will arrive"))),
            }
        }
        Ok(out)
    }

    /// Compile the space's scene (or `src`) against its records, template and resources.
    pub fn compile(&self, o: &Open, src: &str, records: &[BeatRecord]) -> Result<Ir, Diagnostics> {
        self.compile_full(o, src, records).map(|(ir, _, _)| ir)
    }

    /// The taste layers of a space in precedence order (04 §6): the user's template layer, the
    /// space layer, pending edits. Raw spaces have no template layer.
    pub fn taste_layers(&self, o: &Open) -> Result<Vec<cue_contracts::doc::taste::TasteLayer>, HarnessError> {
        let mut v = Vec::new();
        if !o.tpl.is_raw() {
            let home = self.spaces_root.parent().unwrap_or(&self.spaces_root);
            let p = home.join("taste").join(format!("{}.kdl", o.tpl.style.header.template.id));
            v.push(crate::taste::read_layer(&p).map_err(|e| HarnessError::Template(e.to_string()))?);
        }
        for f in ["taste/layer.kdl", "taste/pending.kdl"] {
            v.push(crate::taste::read_layer(&o.space.path(f)).map_err(|e| HarnessError::Template(e.to_string()))?);
        }
        Ok(v)
    }

    /// Compile with every active taste patch re-applied (00 invariant 5: patches target stable
    /// ids, so they survive regeneration). Returns the IR, the warnings and each patch's outcome.
    pub fn compile_full(
        &self,
        o: &Open,
        src: &str,
        records: &[BeatRecord],
    ) -> Result<(Ir, Diagnostics, PatchOutcomes), Diagnostics> {
        self.compile_with(o, src, records, &[])
    }

    /// [`Harness::compile_full`] with extra component sources registered on top of the space's
    /// (a canvas draft under preview).
    pub fn compile_with(
        &self,
        o: &Open,
        src: &str,
        records: &[BeatRecord],
        extra: &[&str],
    ) -> Result<(Ir, Diagnostics, PatchOutcomes), Diagnostics> {
        let diag = |code: Code, m: String| Diagnostics(vec![cue_contracts::codes::Diagnostic::new(code, m)]);
        let mut reg = self.templates.registry(&o.tpl, Some(&o.space.root)).map_err(|e| diag(Code::NotEnabled, e.to_string()))?;
        for c in extra {
            reg.add(c)?;
        }
        let layers = self.taste_layers(o).map_err(|e| diag(Code::BadValue, e.to_string()))?;
        let (src, outcomes) = if layers.iter().all(|l| l.patches.is_empty()) {
            (src.to_owned(), vec![])
        } else {
            let p = cue_contracts::doc::scene::parse_scene(src);
            let mut doc = match p.doc {
                Some(d) if !p.diagnostics.has_errors() => d,
                _ => return Err(p.diagnostics),
            };
            let refs: Vec<&cue_contracts::doc::taste::TasteLayer> = layers.iter().collect();
            let out = cue_doc::patch::apply_patches(&mut doc, &refs);
            (cue_doc::print::print_scene(&doc), out)
        };
        let ctx = Ctx { lib: &self.library, style: &o.tpl.style, records, res: &o.res, registry: &reg };
        DocCompiler::new().compile_src(&src, &ctx, 0).map(|c| (c.ir, c.warnings, outcomes))
    }

    /// The media locator for rendering: footage and mattes from the index, part sets from the
    /// Resource DB.
    pub fn locator(&self, o: &Open) -> Result<SpaceLocator, VerbError> {
        let store = cue_index::job::model_store(self.models.clone()).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
        let mut index = IndexLocator::new(self.spaces_root.clone(), store);
        let reader = self.reader(o);
        for m in &o.space.toml.media {
            let m = MediaRef::parse(m).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
            let path = self.media_path(&o.space, &m)?;
            let dir = reader.index_dir(&m).map_err(|e| fail(Code::IndexPending, None, e.to_string()))?;
            let hash = dir
                .file_name()
                .and_then(|n| ContentHash::parse(&n.to_string_lossy()).ok())
                .ok_or_else(|| fail(Code::Internal, None, "index folder is not a content hash"))?;
            index.add(&m, &path, hash, &dir);
        }
        Ok(SpaceLocator { index, res: o.res.clone() })
    }

    /// Anchor tracks of the space's (first) media.
    pub fn tracks(&self, o: &Open) -> Result<Box<dyn cue_core::solver::Tracks>, VerbError> {
        let reader = self.reader(o);
        match o.space.toml.media.first() {
            Some(m) => {
                let m = MediaRef::parse(m).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
                let dir = reader.index_dir(&m).map_err(|e| fail(Code::IndexPending, None, e.to_string()))?;
                Ok(Box::new(IndexTracks::load(&dir).map_err(|e| fail(Code::IndexPending, None, e.to_string()))?))
            }
            None => Ok(Box::new(cue_core::solver::NoTracks)),
        }
    }

    /// Render one frame of a compiled document (`into` = 0..1 through the beat).
    pub fn render_still(
        &self,
        o: &Open,
        engine: &mut cue_core::compositor::Engine,
        ir: &Ir,
        beat: &BeatId,
        into: f64,
        height: u32,
    ) -> Result<RgbaImage, VerbError> {
        let b = ir
            .beats
            .iter()
            .find(|b| &b.id == beat)
            .ok_or_else(|| fail(Code::BeatMissing, Some("/beat"), format!("{beat} is not in the cut")))?;
        let tpf = ir.fps.ticks_per_frame();
        let f = (b.span.start.0 + ((b.span.end.0 - b.span.start.0) as f64 * into.clamp(0.0, 1.0)) as i64) / tpf;
        let w = (f64::from(height) * f64::from(ir.canvas[0]) / f64::from(ir.canvas[1])).round() as u32;
        let loc = self.locator(o)?;
        let tracks = self.tracks(o)?;
        let src = FileSource::new(&loc);
        let fr = engine
            .render(ir, f, w, height, &src, tracks.as_ref())
            .map_err(|e| fail(Code::Internal, None, format!("render: {e}")))?;
        rgba(&fr.pixels).ok_or_else(|| fail(Code::Internal, None, "render returned a short frame"))
    }

    // ── clone ────────────────────────────────────────────────────────────────────────────

    /// `clone` (04 §3): validate the style, create the folder, connect the resources, compute
    /// the tool surface, return the body, archetypes, components and the beat header.
    ///
    /// `adopt` names the session's draft space (see [`Harness::create_draft`]): a draft is
    /// initialised in place, so the conversation that led to the clone stays in the space's
    /// log. Without a draft to adopt, a new space folder is created.
    pub fn clone_space(&self, call: &CallId, a: &CloneArgs, adopt: Option<&str>) -> Result<(String, Envelope), VerbError> {
        let tpl = self.templates.resolve(&a.template)?;
        let key = tpl.style.header.resources.key.clone();
        if let Some(dir) = &tpl.dir {
            cue_res::import::import_template(&self.res, &key, dir).map_err(|e| fail(Code::ResMissing, None, e.to_string()))?;
        }
        std::fs::create_dir_all(&self.spaces_root).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
        let draft = match adopt {
            Some(d) => {
                let s = Space::open(&self.spaces_root.join(d))?;
                (s.db.meta("draft")?.as_deref() == Some("1")).then_some(s)
            }
            None => None,
        };
        let id = draft.as_ref().map_or_else(|| space_id(&self.spaces_root, &a.name), |s| s.toml.id.clone());
        let toml = SpaceToml {
            id: id.clone(),
            name: a.name.clone(),
            template: a.template.to_string(),
            version: tpl.style.header.template.version,
            resources_key: key,
            mode: draft.as_ref().map_or_else(|| "auto".into(), |s| s.toml.mode.clone()),
            media: a.media.iter().map(ToString::to_string).collect(),
        };
        match draft {
            Some(mut s) => {
                s.write("style.cue", &tpl.src)?;
                s.toml = toml;
                s.save_toml()?;
                s.db.set_meta("draft", "0")?;
            }
            None => {
                Space::create(&self.spaces_root, toml, &tpl.src)?;
            }
        }
        let o = self.open(&id)?;
        let reg = self.templates.registry(&o.tpl, Some(&o.space.root))?;
        let comps = enabled(&o.tpl, &reg, &crate::canvas::space_enabled(&o));
        let components = comps
            .iter()
            .filter_map(|c| {
                let (doc, _) = reg.components.get(c)?;
                Some(ComponentLine { id: doc.id.clone(), line: component_line(doc) })
            })
            .collect();
        let archetypes = o
            .tpl
            .style
            .header
            .archetypes
            .iter()
            .map(|a| ArchetypeLine { id: a.id.clone(), for_: a.for_.clone() })
            .collect();
        // the cut is compiled automatically from the index on clone (05 §2)
        let beats_header = match self.records(&o) {
            Ok(r) if !r.is_empty() => {
                o.space.commit_scene(&initial_scene(&o, &r))?;
                Some(beats_header(&self.reader(&o), &o, &r))
            }
            _ => None,
        };
        let res = CloneResult {
            space: o.space.id()?,
            style_body: o.tpl.style.body.clone(),
            archetypes,
            components,
            beats_header,
        };
        let env = VerbResult::success(call.clone(), to_value(&res)?, None);
        Ok((id, env))
    }

    /// An empty draft space for a new session: its log holds the conversation until `clone`
    /// adopts it (05 §2: the build loop starts with clone).
    pub fn create_draft(&self, mode: &str) -> Result<String, HarnessError> {
        std::fs::create_dir_all(&self.spaces_root).map_err(|e| HarnessError::Storage(e.to_string()))?;
        let id = space_id(&self.spaces_root, "untitled");
        let raw = self.templates.resolve(&cue_contracts::ids::TemplateRef::parse("@raw").map_err(|e| HarnessError::Storage(e.to_string()))?)?;
        let toml = SpaceToml {
            id: id.clone(),
            name: "untitled".into(),
            template: "@raw".into(),
            version: raw.style.header.template.version,
            resources_key: "global".into(),
            mode: mode.into(),
            media: vec![],
        };
        let s = Space::create(&self.spaces_root, toml, &raw.src)?;
        s.db.set_meta("draft", "1")?;
        Ok(id)
    }

    // ── find ─────────────────────────────────────────────────────────────────────────────

    pub fn find(&self, o: &Open, call: &CallId, a: &FindArgs) -> Result<Envelope, VerbError> {
        use cue_contracts::traits::ResourceStore;
        let opts = a.opts.clone().unwrap_or_default();
        let results =
            self.res.find(&o.res.scope, &a.query, &opts).map_err(|e| fail(Code::NotFound, Some("/query"), e.to_string()))?;
        Ok(VerbResult::success(call.clone(), to_value(&FindResult { results })?, None))
    }

    // ── storyboard ───────────────────────────────────────────────────────────────────────

    /// `storyboard` (05 §3): write, set one beat, or set the status. Structural errors fail
    /// with nothing written; warnings come back and never rewrite the plan. In manual mode
    /// approval is the user's: it opens a storyboard-review gate instead.
    pub fn storyboard(&self, o: &Open, run: Option<&RunId>, call: &CallId, a: &StoryboardArgs) -> Result<Envelope, VerbError> {
        let mut sb = match o.space.read("storyboard.kdl")? {
            Some(src) => parse_storyboard(&src)
                .doc
                .ok_or_else(|| fail(Code::Internal, None, "storyboard.kdl does not parse"))?,
            None => Storyboard {
                kind: StoryKind::Reel,
                status: StoryStatus::Draft,
                space: Some(o.space.toml.id.clone()),
                heroes: vec![],
                motifs: vec![],
                accent: None,
                beats: vec![],
            },
        };
        let records = self.records(o).unwrap_or_default();
        let known = |b: &BeatId| records.is_empty() || records.iter().any(|r| &r.beat == b);
        match &a.op {
            StoryboardOp::Write(w) => {
                if let Some((i, l)) = w.write.iter().enumerate().find(|(_, l)| !known(&l.beat)) {
                    return Err(fail(Code::BeatMissing, Some(&format!("/op/write/{i}/beat")), format!("{} is not a beat of this video", l.beat)));
                }
                sb.beats = w.write.clone();
                sb.status = StoryStatus::Draft;
            }
            StoryboardOp::Set(s) => {
                if !known(&s.set) {
                    return Err(fail(Code::BeatMissing, Some("/op/set"), format!("{} is not a beat of this video", s.set)));
                }
                match sb.beats.iter_mut().find(|l| l.beat == s.set) {
                    Some(l) => *l = s.line.clone(),
                    None => {
                        sb.beats.push(s.line.clone());
                        sb.beats.sort_by(|a, b| a.beat.as_str().cmp(b.beat.as_str()));
                    }
                }
                sb.status = StoryStatus::Draft;
            }
            StoryboardOp::Status(st) => {
                if st.status == StoryStatus::Approved && sb.beats.is_empty() {
                    return Err(fail(Code::StoryboardNotApproved, Some("/op/status"), "write the storyboard first"));
                }
                if st.status == StoryStatus::Approved && o.space.toml.mode == "manual" {
                    let run = run.ok_or_else(|| fail(Code::Mode, Some("/op/status"), "approval needs a run"))?;
                    let gate = self.open_gate(o, run, call, GateKind::StoryboardReview, "Approve the storyboard?", &[("approve", "Approve"), ("revise", "Ask for changes")])?;
                    return Ok(awaiting(call, gate));
                }
                sb.status = st.status;
            }
        }
        let ctx = StoryContext {
            archetypes: o.tpl.style.archetype_ids(),
            forbid_back_to_back: forbids_back_to_back(&o.tpl.style.body),
            headroom: records.iter().map(|r| (r.beat.clone(), r.headroom.value, r.headroom.reasons.clone())).collect(),
        };
        let d = check_story(&sb, &ctx);
        if d.has_errors() {
            let first = d.errors().next().cloned();
            let code = first.as_ref().map_or(Code::StoryIdea, |x| x.code);
            let at = first.as_ref().and_then(|x| x.path.clone());
            let mut e = fail(code, at.as_deref(), first.map(|x| x.message).unwrap_or_default());
            e.errors = d.errors().cloned().collect();
            return Err(e);
        }
        let printed = print_storyboard(&sb);
        let before = o.space.read("storyboard.kdl")?.unwrap_or_default();
        o.space.write("storyboard.kdl", &printed)?;
        let res = StoryboardResult { storyboard: sb.beats.clone(), warnings: d.warnings().map(|w| w.message.clone()).collect() };
        Ok(VerbResult::success(call.clone(), to_value(&res)?, Some(cue_doc::patch::text_diff(&before, &printed))))
    }

    // ── ask and gates ────────────────────────────────────────────────────────────────────

    /// Persist a gate and log it; the run suspends on it (03 §12).
    pub fn open_gate(
        &self,
        o: &Open,
        run: &RunId,
        call: &CallId,
        kind: GateKind,
        question: &str,
        options: &[(&str, &str)],
    ) -> Result<GateId, VerbError> {
        let id = GateId::parse(&format!("g-{}", call.as_str())).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
        let g = Gate {
            id: id.clone(),
            run: run.clone(),
            kind,
            question: question.to_owned(),
            options: options.iter().map(|(i, l)| GateOption { id: (*i).into(), label: (*l).into(), detail: None }).collect(),
            call: Some(call.clone()),
            created_seq: o.space.db.last_seq()?.next(),
            resolved: None,
        };
        o.space.db.put_gate(&g)?;
        o.space.db.append(Some(run), LogKind::GateOpen { gate: g })?;
        Ok(id)
    }

    /// `ask` (manual mode only): a gate with the model's options. ACP agents get
    /// `awaiting_user` at once and end their turn; the answer arrives as the next prompt.
    pub fn ask(&self, o: &Open, run: Option<&RunId>, call: &CallId, a: &AskArgs) -> Result<Envelope, VerbError> {
        if o.space.toml.mode != "manual" {
            return Err(fail(Code::Mode, None, "ask is for manual mode; in auto mode decide and continue"));
        }
        let run = run.ok_or_else(|| fail(Code::Mode, None, "ask needs a run"))?;
        let opts: Vec<(&str, &str)> = a.options.iter().map(|x| (x.id.as_str(), x.label.as_str())).collect();
        let gate = self.open_gate(o, run, call, GateKind::Ask, &a.question, &opts)?;
        Ok(awaiting(call, gate))
    }

    // ── look ─────────────────────────────────────────────────────────────────────────────

    pub fn look(
        &self,
        o: &Open,
        engine: &mut cue_core::compositor::Engine,
        call: &CallId,
        a: &LookArgs,
    ) -> Result<Envelope, VerbError> {
        let res = match &a.q {
            LookQuery::Beats(b) => {
                let records = self.records(o)?;
                let want: Vec<&BeatRecord> = match &b.beats {
                    BeatSel::All(_) => records.iter().collect(),
                    BeatSel::Some(ids) => {
                        let mut v = Vec::new();
                        for (i, id) in ids.iter().enumerate() {
                            v.push(records.iter().find(|r| &r.beat == id).ok_or_else(|| {
                                fail(Code::BeatMissing, Some(&format!("/q/beats/{i}")), format!("no beat {id}"))
                            })?);
                        }
                        v
                    }
                };
                let mut text = String::new();
                if matches!(b.beats, BeatSel::All(_)) {
                    text.push_str(&beats_header(&self.reader(o), o, &records));
                }
                for r in want {
                    text.push_str(&r.compact());
                }
                LookResult { text: Some(text), frames: vec![] }
            }
            LookQuery::Beat(b) => {
                let records = self.records(o)?;
                let r = records
                    .iter()
                    .find(|r| r.beat == b.beat)
                    .ok_or_else(|| fail(Code::BeatMissing, Some("/q/beat"), format!("no beat {}", b.beat)))?;
                LookResult { text: Some(beat_detail(self, o, r, b.detail)?), frames: vec![] }
            }
            LookQuery::Spill(s) => LookResult { text: Some(read_spill(o, &s.spill, s.range)?), frames: vec![] },
            LookQuery::Frames(f) => {
                let h = if f.size == Some(FrameSize::M) { 960 } else { 480 };
                let mut frames = Vec::new();
                for at in &f.frames {
                    let img = self.footage_at(o, &at.0, h)?;
                    frames.push(self.frames().put_webp(&img).map_err(|e| fail(Code::Internal, None, e.to_string()))?);
                }
                LookResult { text: Some(format!("{} frame(s) in order: {}", frames.len(), f.frames.iter().map(|x| x.0.as_str()).collect::<Vec<_>>().join(", "))), frames }
            }
            LookQuery::Sheet(s) => {
                let mut cells = Vec::new();
                for b in &s.sheet {
                    for into in [0.15, 0.5, 0.85] {
                        cells.push(self.footage_beat(o, b, into, 320)?);
                    }
                }
                let sheet = contact_sheet(&cells, 3);
                let uri = self.frames().put_webp(&sheet).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
                LookResult {
                    text: Some(format!("rows = beats {}, columns = 15% / 50% / 85% through each beat", s.sheet.iter().map(BeatId::as_str).collect::<Vec<_>>().join(", "))),
                    frames: vec![uri],
                }
            }
            LookQuery::Render(r) => {
                let records = self.records(o)?;
                let src = o.space.read("scene.kdl")?.ok_or_else(|| fail(Code::IndexPending, None, "the scene is built when the index is ready"))?;
                let ir = self.compile(o, &src, &records).map_err(compile_error)?;
                let h = if r.draft.unwrap_or(true) { 960 } else { 1920 };
                let mut frames = Vec::new();
                for into in [0.2, 0.55, 0.9] {
                    let img = self.render_still(o, engine, &ir, &r.render, into, h)?;
                    frames.push(self.frames().put_webp(&img).map_err(|e| fail(Code::Internal, None, e.to_string()))?);
                }
                LookResult { text: Some(format!("{} as rendered at 20% / 55% / 90%", r.render)), frames }
            }
        };
        Ok(VerbResult::success(call.clone(), to_value(&res)?, None))
    }

    /// A footage frame at a beat id or `"<seconds>s"` (source time).
    fn footage_at(&self, o: &Open, at: &str, h: u32) -> Result<RgbaImage, VerbError> {
        if let Ok(b) = BeatId::parse(at) {
            return self.footage_beat(o, &b, 0.5, h);
        }
        let secs: f64 = at.trim_end_matches('s').parse().map_err(|_| fail(Code::Args, Some("/q/frames"), "a frame is b07 or \"12.4s\""))?;
        let m = o.space.toml.media.first().ok_or_else(|| fail(Code::IndexPending, None, "the space has no media"))?;
        let m = MediaRef::parse(m).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
        decode_at(&self.media_path(&o.space, &m)?, secs, h)
    }

    fn footage_beat(&self, o: &Open, b: &BeatId, into: f64, h: u32) -> Result<RgbaImage, VerbError> {
        let records = self.records(o)?;
        let r = records.iter().find(|r| &r.beat == b).ok_or_else(|| fail(Code::BeatMissing, None, format!("no beat {b}")))?;
        let m = o.space.toml.media.first().ok_or_else(|| fail(Code::IndexPending, None, "the space has no media"))?;
        let m = MediaRef::parse(m).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
        decode_at(&self.media_path(&o.space, &m)?, r.t.start + (r.t.end - r.t.start) * into, h)
    }

    // ── history ──────────────────────────────────────────────────────────────────────────

    /// `history` (05 §1): undo, branch, check out, compare. Every document-changing verb
    /// snapshots the scene first, so these are moves over snapshots.
    pub fn history(&self, o: &Open, call: &CallId, a: &HistoryArgs) -> Result<Envelope, VerbError> {
        let s = &o.space;
        let branch = s.branch()?;
        let mut stack = s.stack(&branch)?;
        let cur = s.read("scene.kdl")?.unwrap_or_default();
        let (head, diff) = match &a.op {
            HistoryOp::Undo(u) => {
                let n = u.undo as usize;
                if stack.len() <= n {
                    return Err(fail(Code::Args, Some("/op/undo"), format!("only {} step(s) to undo on {branch}", stack.len().saturating_sub(1))));
                }
                stack.truncate(stack.len() - n);
                let head = stack.last().cloned().unwrap_or_default();
                let src = s.load_snapshot(&head)?;
                s.set_stack(&branch, &stack)?;
                s.write("scene.kdl", &src)?;
                (head, Some(cue_doc::patch::text_diff(&cur, &src)))
            }
            HistoryOp::Branch(b) => {
                if !b.branch.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') || b.branch.is_empty() {
                    return Err(fail(Code::Args, Some("/op/branch"), "branch names are [a-z0-9-]"));
                }
                if s.branches()?.contains(&b.branch) {
                    return Err(fail(Code::Conflict, Some("/op/branch"), format!("branch {} exists", b.branch)));
                }
                s.set_stack(&b.branch, &stack)?;
                s.db.set_meta("history.branch", &b.branch)?;
                (stack.last().cloned().unwrap_or_default(), None)
            }
            HistoryOp::Checkout(c) => {
                let target = c.checkout.as_str();
                let (src, head) = if s.branches()?.iter().any(|b| b == target) {
                    let st = s.stack(target)?;
                    s.db.set_meta("history.branch", target)?;
                    let h = st.last().cloned().ok_or_else(|| fail(Code::NotFound, None, format!("branch {target} is empty")))?;
                    (s.load_snapshot(&h)?, h)
                } else {
                    let src = s.load_snapshot(target)?;
                    stack.push(target.to_owned());
                    s.set_stack(&branch, &stack)?;
                    (src, target.to_owned())
                };
                s.write("scene.kdl", &src)?;
                (head, Some(cue_doc::patch::text_diff(&cur, &src)))
            }
            HistoryOp::Compare(c) => {
                let load = |r: &HistoryRef| -> Result<String, VerbError> {
                    let r = r.as_str();
                    if s.branches()?.iter().any(|b| b == r) {
                        let st = s.stack(r)?;
                        let h = st.last().cloned().ok_or_else(|| fail(Code::NotFound, None, format!("branch {r} is empty")))?;
                        Ok(s.load_snapshot(&h)?)
                    } else {
                        Ok(s.load_snapshot(r)?)
                    }
                };
                let (a0, b0) = (load(&c.compare[0])?, load(&c.compare[1])?);
                let (a0, b0) = match &c.beat {
                    Some(b) => (beat_block(&a0, b), beat_block(&b0, b)),
                    None => (a0, b0),
                };
                (stack.last().cloned().unwrap_or_default(), Some(cue_doc::patch::text_diff(&a0, &b0)))
            }
        };
        let res = HistoryResult {
            head: HistoryRef::parse(if head.is_empty() { "main" } else { &head }).map_err(|e| fail(Code::Internal, None, e.to_string()))?,
            branches: s.branches()?,
            diff: diff.clone(),
        };
        Ok(VerbResult::success(call.clone(), to_value(&res)?, diff))
    }

    /// Record a call's outcome (idempotency + orphan repair) and log the result.
    pub fn record(&self, o: &Open, run: Option<&RunId>, verb: &str, env: &Envelope) -> Result<(), HarnessError> {
        let rec = TxRecord { applied: env.ok && env.diff.is_some(), diff: env.diff.clone() };
        let v = serde_json::to_value(env).map_err(|e| HarnessError::Storage(e.to_string()))?;
        o.space.db.put_tx(&env.call_id, verb, &rec, &v)?;
        o.space.db.append(
            run,
            LogKind::ToolResult { call: env.call_id.clone(), is_error: !env.ok, content: v, aborted: false, applied: Some(rec.applied) },
        )?;
        Ok(())
    }
}

/// The envelope of a call suspended on a gate.
#[must_use]
pub fn awaiting(call: &CallId, gate: GateId) -> Envelope {
    let mut e = VerbResult::success(call.clone(), json!({ "status": "awaiting_user", "gate": gate.as_str() }), None);
    e.status = Some(VerbStatus::AwaitingUser);
    e.gate = Some(gate);
    e
}

/// Compile diagnostics as the model sees them.
#[must_use]
pub fn compile_error(d: Diagnostics) -> VerbError {
    let first = d.errors().next().cloned();
    let code = first.as_ref().map_or(Code::Compile, |x| x.code);
    let at = first.as_ref().and_then(|x| x.at.clone());
    let msg = first.map_or_else(|| "the document does not compile".into(), |x| x.message);
    let mut e = fail(code, at.as_deref(), msg);
    e.errors = d.errors().cloned().collect();
    e
}

/// Does the template body forbid two non-raw archetypes back to back (05 §3)?
fn forbids_back_to_back(body: &str) -> bool {
    let b = body.to_lowercase();
    b.contains("back to back") || b.contains("back-to-back")
}

/// The scene a fresh space starts from: the media as one source, the word-grid cut, every beat
/// raw with a breathing camera (00 invariant 6: no frozen holds).
#[must_use]
pub fn initial_scene(o: &Open, records: &[BeatRecord]) -> String {
    let h = &o.tpl.style.header;
    let curve = o.tpl.style.default_curve().unwrap_or("glide");
    let ts = |s: f64| {
        let ms = (s.max(0.0) * 1000.0).round() as u64;
        format!("{:02}:{:02}:{:02}.{:03}", ms / 3_600_000, (ms / 60_000) % 60, (ms / 1000) % 60, ms % 1000)
    };
    let end = records.iter().map(|r| r.t.end).fold(0.0, f64::max);
    let mut doc = format!(
        "cue version=1 canvas=\"{}\" fps={} template=\"{}\"\n\ntimeline {{\n",
        h.template.canvas,
        h.template.fps,
        if o.tpl.is_raw() { "@raw".to_owned() } else { format!("{}@{}", h.template.id, h.template.version) }
    );
    for (i, m) in o.space.toml.media.iter().enumerate() {
        doc.push_str(&format!(
            "    source \"clip_{}\" media=\"{m}\" in=\"00:00:00.000\" out=\"{}\"\n",
            (b'a' + i as u8) as char,
            ts(end + 0.5)
        ));
    }
    let pacing = serde_json::to_value(h.cut.pacing).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_else(|| "natural".into());
    doc.push_str(&format!("    cut grid=\"words\" pacing=\"{pacing}\"\n}}\n"));
    for r in records {
        let b = r.beat.as_str();
        doc.push_str(&format!(
            "\nbeat \"{b}\" archetype=\"raw\" {{\n    camera \"{b}.cam\" rig=\"push\" amount=0.03 curve=\"{curve}\" drift=\"breath\"\n}}\n"
        ));
    }
    doc
}

fn beats_header(reader: &StoreReader, o: &Open, records: &[BeatRecord]) -> String {
    let mut h = String::new();
    for m in &o.space.toml.media {
        let Ok(m) = MediaRef::parse(m) else { continue };
        if let Ok(Some(bh)) = reader.store(&m).and_then(|s| s.beats_header()) {
            h.push_str(&format!(
                "video duration={:.1}s speakers={} music_under_voice={} framing={} language={} beats={}\n",
                bh.duration_s,
                bh.speakers,
                bh.music_under_voice,
                serde_json::to_value(bh.framing).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default(),
                bh.language,
                bh.beats
            ));
        }
    }
    if h.is_empty() {
        h = format!("video beats={}\n", records.len());
    }
    h
}

fn beat_detail(hx: &Harness, o: &Open, r: &BeatRecord, d: BeatDetail) -> Result<String, VerbError> {
    let mut s = r.compact();
    match d {
        BeatDetail::Words => {
            for w in &r.words {
                s.push_str(&format!(
                    "word {} {:?} t=\"{:.3}-{:.3}\"{}{}\n",
                    w.id,
                    w.text,
                    w.t.start,
                    w.t.end,
                    w.stress_st.map(|x| format!(" stress={x:+.1}st")).unwrap_or_default(),
                    if w.pause_after { " pause-after" } else { "" }
                ));
            }
        }
        BeatDetail::Zones => {
            for z in &r.free {
                s.push_str(&format!(
                    "zone {:?} area={:.0}% rect=[{:.2},{:.2},{:.2},{:.2}]\n",
                    z.name, z.area_pct, z.rect[0], z.rect[1], z.rect[2], z.rect[3]
                ));
            }
        }
        BeatDetail::Tracks => {
            use cue_core::solver::Tracks as _;
            let m = o.space.toml.media.first().ok_or_else(|| fail(Code::IndexPending, None, "the space has no media"))?;
            let m = MediaRef::parse(m).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
            let dir = hx.reader(o).index_dir(&m).map_err(|e| fail(Code::IndexPending, None, e.to_string()))?;
            let tracks = IndexTracks::load(&dir).map_err(|e| fail(Code::IndexPending, None, e.to_string()))?;
            let mid = Ticks::from_secs_f64((r.t.start + r.t.end) / 2.0);
            for a in tracks.anchors() {
                if let Some(p) = tracks.at(a, mid) {
                    s.push_str(&format!("track {a} at=[{:.3},{:.3}]\n", p[0], p[1]));
                }
            }
        }
    }
    Ok(s)
}

fn read_spill(o: &Open, uri: &cue_contracts::ids::SpillUri, range: Option<[u32; 2]>) -> Result<String, VerbError> {
    let body = uri.as_str().trim_start_matches("cue://space/");
    let (space, rest) = body.split_once('/').unwrap_or((body, ""));
    if space != o.space.toml.id {
        return Err(fail(Code::NotFound, Some("/q/spill"), "that spill belongs to another space"));
    }
    let sha = rest.trim_start_matches("spill/");
    let dir = o.space.path(".cue/spill");
    let file = std::fs::read_dir(&dir)
        .map_err(|e| fail(Code::Internal, None, e.to_string()))?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .find(|p| p.file_stem().is_some_and(|s| s == sha))
        .ok_or_else(|| fail(Code::NotFound, Some("/q/spill"), format!("no spill {sha}")))?;
    let text = std::fs::read_to_string(&file).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
    let lines: Vec<&str> = text.lines().collect();
    let [a, b] = range.unwrap_or([1, lines.len().min(200) as u32]);
    let (a, b) = (a.max(1) as usize, (b as usize).min(lines.len()));
    if a > b {
        return Err(fail(Code::Args, Some("/q/range"), format!("the spill has {} lines", lines.len())));
    }
    Ok(lines[a - 1..b].iter().enumerate().map(|(i, l)| format!("{:>5} {l}\n", a + i)).collect())
}

/// A beat's block of a printed scene (for `history{compare, beat}`).
fn beat_block(src: &str, b: &BeatId) -> String {
    let head = format!("beat \"{}\"", b.as_str());
    let mut out = String::new();
    let mut on = false;
    for l in src.lines() {
        if l.starts_with("beat ") {
            on = l.starts_with(&head);
        }
        if on {
            out.push_str(l);
            out.push('\n');
        }
    }
    out
}

/// RGBA8 pixels of a frame (tightly packed).
#[must_use]
pub fn rgba(f: &CpuFrame) -> Option<RgbaImage> {
    let (w, h) = (f.desc.w, f.desc.h);
    let row = w as usize * 4;
    let mut px = Vec::with_capacity(row * h as usize);
    for y in 0..h as usize {
        let at = y * f.stride as usize;
        px.extend_from_slice(f.data.get(at..at + row)?);
    }
    RgbaImage::from_raw(w, h, px)
}

fn decode_at(path: &Path, secs: f64, h: u32) -> Result<RgbaImage, VerbError> {
    let err = |e: cue_media::ff::MediaError| fail(Code::Internal, None, format!("{}: {e}", path.display()));
    let mut r = cue_media::ff::VideoReader::open(path).map_err(err)?;
    let f = r.frame_at(Ticks::from_secs_f64(secs.max(0.0))).map_err(err)?;
    let f = match f.desc.format {
        cue_contracts::media::PixelFormat::Rgba8 => f,
        _ => cue_media::ff::nv12_to_rgba_709(&f).map_err(err)?,
    };
    let img = rgba(&f).ok_or_else(|| fail(Code::Internal, None, "short frame"))?;
    let w = (f64::from(img.width()) * f64::from(h) / f64::from(img.height())).round() as u32;
    Ok(image::imageops::resize(&img, w.max(1), h, image::imageops::FilterType::Triangle))
}

/// Tile equally sized cells into a sheet, `cols` per row, with a 4 px gutter.
#[must_use]
pub fn contact_sheet(cells: &[RgbaImage], cols: usize) -> RgbaImage {
    let (cw, ch) = cells.first().map_or((1, 1), |c| (c.width(), c.height()));
    let rows = cells.len().div_ceil(cols.max(1)).max(1);
    let g = 4u32;
    let mut out = RgbaImage::from_pixel(cols as u32 * (cw + g) + g, rows as u32 * (ch + g) + g, image::Rgba([18, 17, 16, 255]));
    for (i, c) in cells.iter().enumerate() {
        let (x, y) = ((i % cols) as u32 * (cw + g) + g, (i / cols) as u32 * (ch + g) + g);
        image::imageops::overlay(&mut out, c, i64::from(x), i64::from(y));
    }
    out
}

/// The renderer's locator for a space.
#[derive(Debug)]
pub struct SpaceLocator {
    pub index: IndexLocator,
    pub res: SpaceRes,
}

impl Locator for SpaceLocator {
    fn media(&self, m: &MediaRef) -> Option<PathBuf> {
        self.index.media(m)
    }
    fn part_dir(&self, set: &ResRef) -> Option<PathBuf> {
        self.res.part_dir(set)
    }
    fn matte(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        self.index.matte(m, src_t)
    }
    fn depth(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        self.index.depth(m, src_t)
    }
    fn identity(&self, m: &MediaRef) -> Option<ContentHash> {
        self.index.identity(m)
    }
}

#[allow(dead_code)]
fn _ids(_: SpaceId, _: Seq, _: FrameUri) {}
