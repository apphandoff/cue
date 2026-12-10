//! The harness side of the critic (09): compile the reviewed document with its taste patches,
//! lend it to the gates, read the render's pixels for contrast, and find the template's
//! critic-only references (`refs/<archetype>*.mp4`, 04 §1) for gate 2.

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use cue_contracts::critic::ClipRef;
use cue_contracts::time::Ticks;
use cue_contracts::traits::{CriticError, CriticGate, CriticInput, EyesProvider};
use cue_core::fonts::FontLibrary;
use cue_critic::{AnalyticGate, EyesGate, Frame, FrameSource, Scene, Stage, TasteGate};
use cue_media::ff;

use crate::verbs::Harness;

/// Reads frames of a rendered video by output time.
struct RenderFrames {
    path: PathBuf,
    reader: RefCell<Option<(ff::VideoReader, ff::Fit)>>,
}

impl FrameSource for RenderFrames {
    fn frame(&self, t: Ticks) -> Option<Frame> {
        let mut slot = self.reader.borrow_mut();
        if slot.is_none() {
            *slot = Some((ff::VideoReader::open(&self.path).ok()?, ff::Fit::default()));
        }
        let (r, fit) = slot.as_mut()?;
        let f = r.frame_at(t).ok()?;
        let (w, h) = (f.desc.w, f.desc.h);
        let rgba = fit.rgba(&f, w, h).ok()?;
        Some(Frame { w, h, rgba: rgba.data })
    }
}

/// The harness as the critic's stage.
pub struct HarnessStage {
    pub hx: Arc<Harness>,
    fonts: OnceLock<Result<FontLibrary, String>>,
}

impl std::fmt::Debug for HarnessStage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HarnessStage").finish_non_exhaustive()
    }
}

impl HarnessStage {
    #[must_use]
    pub fn new(hx: Arc<Harness>) -> HarnessStage {
        HarnessStage { hx, fonts: OnceLock::new() }
    }
}

fn ce(e: impl std::fmt::Display) -> CriticError {
    CriticError::Internal(e.to_string())
}

impl Stage for HarnessStage {
    fn with_scene(&self, input: &CriticInput, f: &mut dyn FnMut(&Scene<'_>)) -> Result<(), CriticError> {
        if !input.render_path.exists() {
            return Err(CriticError::RenderMissing(input.render_path.display().to_string()));
        }
        let fonts = self
            .fonts
            .get_or_init(|| FontLibrary::load(&self.hx.templates.library.join("fonts")).map_err(|e| e.to_string()))
            .as_ref()
            .map_err(ce)?;
        let o = self.hx.open(input.space.as_str()).map_err(ce)?;
        let records = self.hx.records(&o).map_err(|e| CriticError::Index(e.hint))?;
        let src = cue_doc::print::print_scene(&input.doc);
        let (ir, _, outcomes) =
            self.hx.compile_full(&o, &src, &records).map_err(|d| ce(format!("the document does not compile: {d:?}")))?;
        let tracks = self.hx.tracks(&o).map_err(|e| CriticError::Index(e.hint))?;
        let patches: Vec<_> =
            self.hx.taste_layers(&o).map_err(ce)?.into_iter().flat_map(|l| l.patches).collect();
        let frames = RenderFrames { path: input.render_path.clone(), reader: RefCell::new(None) };
        f(&Scene {
            ir: &ir,
            lib: &self.hx.library,
            fonts,
            tracks: tracks.as_ref(),
            records: &records,
            frames: Some(&frames),
            patches: &patches,
            outcomes: &outcomes,
        });
        Ok(())
    }

    fn reference(&self, input: &CriticInput, archetype: Option<&str>) -> Option<ClipRef> {
        let o = self.hx.open(input.space.as_str()).ok()?;
        let dir = o.tpl.dir.as_ref()?.join("refs");
        let mut clips: Vec<PathBuf> = std::fs::read_dir(&dir)
            .ok()?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("mp4")))
            .collect();
        clips.sort();
        let stem = |p: &Path| p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        // the closest by archetype, else the template's first reference
        let pick = archetype
            .and_then(|a| clips.iter().find(|p| stem(p).starts_with(a)))
            .or_else(|| clips.first())?
            .clone();
        let info = ff::probe(&pick).ok()?;
        Some(ClipRef { path: pick.display().to_string(), fps: 8.0, start_s: 0.0, end_s: info.duration.as_secs_f64() })
    }
}

/// The three gates over a harness; gate 2 only with the user's eyes provider.
#[must_use]
pub fn gates(hx: Arc<Harness>, eyes: Option<Arc<dyn EyesProvider>>) -> Vec<Box<dyn CriticGate>> {
    let stage: Arc<dyn Stage> = Arc::new(HarnessStage::new(hx));
    let mut v: Vec<Box<dyn CriticGate>> =
        vec![Box::new(AnalyticGate { stage: stage.clone() }), Box::new(TasteGate { stage: stage.clone() })];
    if let Some(eyes) = eyes {
        v.push(Box::new(EyesGate { stage, eyes, seed: 0x0c0e_c121 }));
    }
    v
}

/// [`gates`] with gate 2 on the first eyes provider the environment configures (09 §3: without
/// one, gate 2 is skipped and the card says so).
#[must_use]
pub fn gates_from_env(hx: Arc<Harness>) -> Vec<Box<dyn CriticGate>> {
    let eyes = cue_index::stages::eyes::providers_from_env().into_iter().next().map(Arc::<dyn EyesProvider>::from);
    gates(hx, eyes)
}
