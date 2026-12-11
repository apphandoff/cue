//! Real-pixel smoke renders (v1 laws): compile a scene body against an indexed clip and render
//! a few frames to PNG, so every primitive, shader and effect is judged on real footage, never
//! coded blind. The Toolsmith's `render_compare` renders its held-out beats through the same
//! path.
//!
//! Muted or untranscribed clips have no beats from the index, so the beats are synthetic: a
//! fixed grid of `beat_s`-second beats with placeholder words and a stress on every second
//! word (the audio-transient stand-in), carrying the anchors the index actually tracked in
//! each beat's window and the free zones stage 8 would find there (clear of the body, the
//! source's own text and its letterbox). Everything else (footage, mattes, tracks) is the
//! index's own.

use std::path::{Path, PathBuf};

use cue_contracts::cfg::style::{StyleCue, parse_style};
use cue_contracts::ids::{Anchor, BeatId, ContentHash, MediaRef, WordId};
use cue_contracts::index::{
    BeatRecord, Breath, Busy, Energy, Framing, Headroom, Level, Peak, SecSpan, SubjectRec, Transient, WordRec,
};
use cue_contracts::time::Ticks;
use cue_core::compositor::Engine;
use cue_core::solver::Tracks;
use cue_doc::compile::DocCompiler;
use cue_doc::ir::{Ir, ResolvedRes};
use cue_doc::library::Library;
use cue_doc::resolve::{Ctx, Registry, Resources};
use cue_index::source::{IndexLocator, IndexTracks};
use cue_media::export::FileSource;

use crate::HarnessError;

/// Resources for smoke scenes: plugins and template files from one folder, nothing else.
struct SmokeRes {
    dir: PathBuf,
    /// `@res:<folder>/<slug>` resolves to `<res>/<folder>/<slug>.<ext>` (craft outputs).
    res: PathBuf,
}

impl SmokeRes {
    fn find(&self, r: &cue_contracts::ids::ResRef, exts: &[&str]) -> Option<ResolvedRes> {
        let (folder, slug) = r.as_str().strip_prefix("@res:")?.split_once('/')?;
        let base = self.res.join(cue_res::db::canon(folder));
        exts.iter().find_map(|e| {
            let p = base.join(format!("{slug}.{e}"));
            let bytes = std::fs::read(&p).ok()?;
            let (w, h) = if *e == "svg" { (0, 0) } else { image::image_dimensions(&p).ok()? };
            Some(ResolvedRes { hash: ContentHash::of(&bytes), path: p.display().to_string(), w, h, alpha: true })
        })
    }
}

impl Resources for SmokeRes {
    fn image(&self, r: &cue_contracts::doc::node::ImageRef) -> Option<ResolvedRes> {
        match r {
            cue_contracts::doc::node::ImageRef::Res { res } => self.find(res, &["png", "jpg", "jpeg", "webp"]),
            cue_contracts::doc::node::ImageRef::Asset { .. } => None,
        }
    }
    fn vector(&self, r: &cue_contracts::ids::ResRef) -> Option<ResolvedRes> {
        self.find(r, &["svg"])
    }
    fn part_set(&self, _r: &cue_contracts::ids::ResRef) -> Option<cue_contracts::doc::parts::PartSet> {
        None
    }
    fn template_file(&self, rel: &str) -> Option<ResolvedRes> {
        let p = self.dir.join(rel);
        let bytes = std::fs::read(&p).ok()?;
        Some(ResolvedRes { hash: ContentHash::of(&bytes), path: p.display().to_string(), w: 0, h: 0, alpha: false })
    }
}

/// An indexed clip ready for smoke renders.
pub struct Smoke {
    pub engine: Engine,
    lib: Library,
    style: StyleCue,
    registry: Registry,
    res: SmokeRes,
    media: MediaRef,
    locator: IndexLocator,
    tracks: IndexTracks,
    pub records: Vec<BeatRecord>,
    duration: f64,
    canvas: [u32; 2],
    /// The header's `template=` value: `@raw`, or `<id>@<version>` for a template's style.
    tpl: String,
}

/// How [`Smoke::open_with`] departs from the raw smoke defaults.
#[derive(Debug, Clone, Default)]
pub struct SmokeOpts {
    /// A template folder (holding `style.cue`) whose style replaces `library/raw.style.cue`.
    pub template: Option<PathBuf>,
    /// The output canvas; by default the source's orientation picks 1920x1080 or 1080x1920.
    pub canvas: Option<[u32; 2]>,
    /// Use the index's own beat records (real words, stress, free zones) when stage 8 has run.
    pub real_beats: bool,
}

impl std::fmt::Debug for Smoke {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Smoke").field("media", &self.media).field("beats", &self.records.len()).finish_non_exhaustive()
    }
}

fn herr(e: impl std::fmt::Display) -> HarnessError {
    HarnessError::Storage(e.to_string())
}

impl Smoke {
    /// Open `clip`, whose index lives under `index_root/<content hash>/`, with synthetic beats
    /// of `beat_s` seconds. `plugins` is where `@plugin:` shaders and template files resolve;
    /// `@res:` references resolve under `res` (the craft runner's output root).
    ///
    /// # Errors
    /// The clip is not indexed (stage 6), the library or a model store does not load, no GPU.
    pub fn open(
        clip: &Path,
        index_root: &Path,
        library: &Path,
        plugins: &Path,
        res: &Path,
        beat_s: f64,
    ) -> Result<Smoke, HarnessError> {
        Smoke::open_with(clip, index_root, library, plugins, res, beat_s, &SmokeOpts::default())
    }

    /// [`Smoke::open`] under a template's style, on a set canvas, with the index's own beats.
    ///
    /// # Errors
    /// As [`Smoke::open`], or the template's `style.cue` does not parse.
    pub fn open_with(
        clip: &Path,
        index_root: &Path,
        library: &Path,
        plugins: &Path,
        res: &Path,
        beat_s: f64,
        opts: &SmokeOpts,
    ) -> Result<Smoke, HarnessError> {
        let hash = ContentHash::of(&std::fs::read(clip).map_err(herr)?);
        let dir = index_root.join(hash.as_str());
        let tracks = IndexTracks::load(&dir).map_err(herr)?;
        let media = MediaRef::parse(&format!("blob:{}", hash.as_str())).map_err(herr)?;
        let store = cue_index::job::model_store(cue_index::models::default_root()).map_err(herr)?;
        let mut locator = IndexLocator::new(plugins.to_owned(), store);
        locator.add(&media, clip, hash, &dir);
        let probe = cue_media::ff::probe(clip).map_err(herr)?;
        let (w, h) = (probe.width, probe.height);
        let duration = probe.duration.as_secs_f64();
        let canvas = opts.canvas.unwrap_or(if w >= h { [1920, 1080] } else { [1080, 1920] });
        let lib = Library::load(library).map_err(herr)?;
        let style_path = opts.template.as_ref().map_or_else(|| library.join("raw.style.cue"), |t| t.join("style.cue"));
        let src = std::fs::read_to_string(&style_path).map_err(herr)?;
        let p = parse_style(&src);
        let mut style = p.doc.ok_or_else(|| herr(format!("{} does not parse: {:?}", style_path.display(), p.diagnostics)))?;
        style.header.template.canvas = format!("{}x{}", canvas[0], canvas[1]);
        let tpl = if opts.template.is_some() {
            format!("{}@{}", style.header.template.id, style.header.template.version)
        } else {
            "@raw".to_owned()
        };
        let mut registry = Registry::with_kit();
        for d in [library.join("components"), library.join("effects"), plugins.join("effects")] {
            let Ok(rd) = std::fs::read_dir(&d) else { continue };
            let mut files: Vec<PathBuf> = rd
                .filter_map(Result::ok)
                .map(|e| e.path())
                .map(|p| if p.is_dir() { p.join("manifest.kdl") } else { p })
                .filter(|p| p.is_file())
                .filter(|p| p.extension().is_some_and(|x| x == "kdl"))
                .collect();
            files.sort();
            for f in files {
                let src = std::fs::read_to_string(&f).map_err(herr)?;
                let id = registry.add(&src).map_err(|d| herr(format!("{}: {d:?}", f.display())))?;
                if f.ends_with("manifest.kdl") {
                    registry.web_dirs.insert(id.to_string(), f.parent().unwrap_or(&d).to_owned());
                }
            }
        }
        let real = if opts.real_beats {
            cue_index::store::Store::open(&dir).and_then(|st| st.beats()).unwrap_or_default()
        } else {
            Vec::new()
        };
        let records = if real.is_empty() { synthetic_beats(&dir, &tracks, duration, beat_s)? } else { real };
        let engine = Engine::new(library).map_err(herr)?;
        Ok(Smoke {
            engine,
            lib,
            style,
            registry,
            res: SmokeRes { dir: plugins.to_owned(), res: res.to_owned() },
            media,
            locator,
            tracks,
            records,
            duration,
            canvas,
            tpl,
        })
    }

    /// Compile the same semantic place operations as the interactive harness on a fixed grid.
    pub fn place_all(&self, calls: &[cue_contracts::verbs::PlaceArgs]) -> Result<(String, Ir), String> {
        let mut src = self.header();
        for r in &self.records {
            src.push_str(&format!(
                r#"beat "{}" archetype="raw" {{ }}
"#,
                r.beat
            ));
        }
        let mut doc = crate::build::doc_of(&src).map_err(|e| format!("{e:?}"))?;
        for call in calls {
            let (c, _) = self
                .registry
                .components
                .get(call.component.as_str())
                .ok_or_else(|| format!("unknown {}", call.component))?;
            let (_, node) = crate::build::placement(&doc, c, call).map_err(|e| format!("{e:?}"))?;
            cue_doc::patch::insert_node(&mut doc, node).map_err(|e| e.to_string())?;
        }
        let src = cue_doc::print::print_scene(&doc);
        let ctx = Ctx {
            lib: &self.lib,
            style: &self.style,
            records: &self.records,
            res: &self.res,
            registry: &self.registry,
        };
        let ir = DocCompiler::new().compile_src(&src, &ctx, 0).map_err(|d| format!("{d:?}"))?.ir;
        Ok((src, ir))
    }

    /// Export through the native decode ring, shared compositor, audio mixer and encoder.
    pub fn export(&mut self, ir: &Ir, path: &Path) -> Result<(), String> {
        cue_media::export::export(ir, &mut self.engine, &self.locator, &self.tracks, path, None, &Default::default())
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    /// The scene header and timeline every smoke body is compiled under.
    #[must_use]
    pub fn header(&self) -> String {
        let end = self.duration;
        format!(
            "cue version=1 canvas=\"{}x{}\" fps=30 template=\"{}\"\n\ntimeline {{\n    source \"clip\" media=\"{}\" in=\"00:00:00.000\" out=\"{}\"\n    cut grid=\"words\" pacing=\"natural\"\n}}\n\n",
            self.canvas[0],
            self.canvas[1],
            self.tpl,
            self.media.as_str(),
            clock(end)
        )
    }

    /// The header for a cut that keeps only `keep` (index order), dropping every other beat.
    #[must_use]
    pub fn header_keep(&self, keep: &[&str]) -> String {
        let drop: Vec<&str> =
            self.records.iter().map(|r| r.beat.as_str()).filter(|b| !keep.contains(b)).collect();
        let h = self.header();
        if drop.is_empty() {
            return h;
        }
        h.replace("pacing=\"natural\"\n", &format!("pacing=\"natural\" drop=\"{}\"\n", drop.join(" ")))
    }

    /// Compile a whole scene (header and body).
    ///
    /// # Errors
    /// The compiler's diagnostics, rendered as text.
    pub fn compile_scene(&self, src: &str) -> Result<Ir, String> {
        let ctx = Ctx { lib: &self.lib, style: &self.style, records: &self.records, res: &self.res, registry: &self.registry };
        DocCompiler::new().compile_src(src, &ctx, 0).map(|c| c.ir).map_err(|d| {
            d.0.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n")
        })
    }

    /// Gate 1 over a scene body on this clip's real tracks (09 §2); contrast is sampled only in
    /// a real render review, so it is not run here.
    ///
    /// # Errors
    /// The compiler's diagnostics, rendered as text.
    pub fn critique(&self, body: &str) -> Result<Vec<cue_contracts::critic::Finding>, String> {
        let ir = self.compile(body)?;
        let scene = cue_critic::Scene {
            ir: &ir,
            lib: &self.lib,
            fonts: &self.engine.fonts,
            tracks: &self.tracks,
            records: &self.records,
            frames: None,
            patches: &[],
            outcomes: &[],
        };
        Ok(cue_critic::analytic::review(&scene))
    }

    /// Compile a scene body (beats, nodes) under the smoke header.
    ///
    /// # Errors
    /// The compiler's diagnostics, rendered as text.
    pub fn compile(&self, body: &str) -> Result<Ir, String> {
        let src = format!("{}{body}", self.header());
        let ctx = Ctx { lib: &self.lib, style: &self.style, records: &self.records, res: &self.res, registry: &self.registry };
        DocCompiler::new().compile_src(&src, &ctx, 0).map(|c| c.ir).map_err(|d| {
            d.0.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n")
        })
    }

    /// Render frame `into` (0..1) of `beat` at `height`, as RGBA8.
    ///
    /// # Errors
    /// The beat is not in the cut, or the engine fails.
    pub fn render(&mut self, ir: &Ir, beat: &str, into: f64, height: u32) -> Result<image::RgbaImage, String> {
        let b = ir.beats.iter().find(|b| b.id.as_str() == beat).ok_or_else(|| format!("{beat} is not in the cut"))?;
        let tpf = ir.fps.ticks_per_frame();
        let f = (b.span.start.0 + ((b.span.end.0 - b.span.start.0) as f64 * into.clamp(0.0, 1.0)) as i64) / tpf;
        let w = (f64::from(height) * f64::from(ir.canvas[0]) / f64::from(ir.canvas[1])).round() as u32;
        let src = FileSource::new(&self.locator);
        let fr = self.engine.render(ir, f, w, height, &src, &self.tracks).map_err(|e| e.to_string())?;
        image::RgbaImage::from_raw(w, height, fr.pixels.data).ok_or_else(|| "short frame".to_owned())
    }

    /// The style scenes compile under (the template's, or raw).
    #[must_use]
    pub fn style(&self) -> &StyleCue {
        &self.style
    }

    /// A beat strip: frames at `(beat, seconds into the beat)` side by side, each `height`
    /// tall and labelled with its beat and time, on one image (the cheap visual check).
    ///
    /// # Errors
    /// A beat not in the cut, or the engine fails.
    pub fn strip(&mut self, ir: &Ir, frames: &[(String, f64)], height: u32) -> Result<image::RgbaImage, String> {
        let mut tiles = Vec::with_capacity(frames.len());
        for (beat, secs) in frames {
            let b = ir.beats.iter().find(|b| b.id.as_str() == beat).ok_or_else(|| format!("{beat} is not in the cut"))?;
            let len = (b.span.end.0 - b.span.start.0) as f64 / Ticks::from_secs_f64(1.0).0 as f64;
            let into = if len > 0.0 { secs / len } else { 0.0 };
            let mut img = self.render(ir, beat, into, height)?;
            crate::label::draw(&mut img, &format!("{beat} +{secs:.2}S"), 2.max(height / 270));
            tiles.push(img);
        }
        let gap = 6u32;
        let w: u32 = tiles.iter().map(|t| t.width()).sum::<u32>() + gap * tiles.len().saturating_sub(1) as u32;
        let mut out = image::RgbaImage::from_pixel(w.max(1), height, image::Rgba([12, 12, 14, 255]));
        let mut x = 0i64;
        for t in &tiles {
            image::imageops::overlay(&mut out, t, x, 0);
            x += i64::from(t.width() + gap);
        }
        Ok(out)
    }

    /// Grade every shot through a `.cube` (the template's `[optics].lut`; a path inside the
    /// plugins folder, or an absolute one).
    pub fn grade(&mut self, lut: &str) {
        self.style.header.optics.lut = Some(lut.to_owned());
    }

    /// Render and save frames; returns their paths.
    ///
    /// # Errors
    /// Compile, render or write failures.
    pub fn shots(
        &mut self,
        body: &str,
        frames: &[(&str, f64)],
        height: u32,
        out: &Path,
        name: &str,
    ) -> Result<Vec<PathBuf>, String> {
        let ir = self.compile(body)?;
        std::fs::create_dir_all(out).map_err(|e| e.to_string())?;
        let mut paths = Vec::new();
        for (beat, into) in frames {
            let img = self.render(&ir, beat, *into, height)?;
            let p = out.join(format!("{name}-{beat}-{:02}.png", (into * 100.0).round() as u32));
            img.save(&p).map_err(|e| e.to_string())?;
            paths.push(p);
        }
        Ok(paths)
    }

    /// Mount a validated web manifest and its local entry point for proof rendering.
    pub fn mount_web(&mut self, src: &str, dir: &Path) -> Result<(), String> {
        let id = self.registry.add(src).map_err(|d| format!("{d:?}"))?;
        self.registry.web_dirs.insert(id, dir.to_owned());
        Ok(())
    }

    /// Register one more component or effect (the Toolsmith's `create_effect`): it is
    /// validated by the same registry the library's own effects load through.
    ///
    /// # Errors
    /// The registry's diagnostics, rendered as text.
    pub fn add_component(&mut self, src: &str) -> Result<(), String> {
        self.registry.add(src).map(|_| ()).map_err(|d| d.0.iter().map(ToString::to_string).collect::<Vec<_>>().join("\n"))
    }

    /// The library the clip's scenes compile against (curves, shaders, fonts).
    #[must_use]
    pub fn library(&self) -> &Library {
        &self.lib
    }

    /// The clip's tracks (anchors, mattes) from its index.
    #[must_use]
    pub fn tracks(&self) -> &dyn Tracks {
        &self.tracks
    }

    /// The clip's length in seconds.
    #[must_use]
    pub fn duration(&self) -> f64 {
        self.duration
    }

    /// The tracked box of an anchor at a source time (tests, the Toolsmith's checks).
    #[must_use]
    pub fn rect(&self, anchor: &str, secs: f64) -> Option<[f64; 4]> {
        Tracks::rect(&self.tracks, anchor, Ticks::from_secs_f64(secs))
    }
}

fn clock(s: f64) -> String {
    let ms = (s.max(0.0) * 1000.0).round() as u64;
    format!("{:02}:{:02}:{:02}.{:03}", ms / 3_600_000, (ms / 60_000) % 60, (ms / 1000) % 60, ms % 1000)
}

/// A fixed grid of beats over the clip, each carrying the anchors tracked in its window and
/// its free zones.
///
/// # Errors
/// The index store or its proxy does not read.
pub fn synthetic_beats(
    index_dir: &Path,
    tracks: &IndexTracks,
    duration: f64,
    beat_s: f64,
) -> Result<Vec<BeatRecord>, HarnessError> {
    let st = cue_index::store::Store::open(index_dir).map_err(herr)?;
    let (info, fps) = cue_index::stages::shots::proxy_info(&st).map_err(herr)?;
    let frames = cue_index::stages::shots::frame_count(&info, fps);
    let (all, content) = cue_index::stages::beats::all_tracks(&st, frames).map_err(herr)?;
    let mut reader =
        cue_media::ff::VideoReader::open(&st.file(cue_index::stages::probe::PROXY)).map_err(herr)?;
    let fr = |t: f64| ((t * fps.as_f64()).floor().max(0.0) as usize).min(frames.saturating_sub(1));
    let mut out = Vec::new();
    let n = (duration / beat_s + 1e-6).floor().max(1.0) as usize;
    let mut wid = 1u32;
    for i in 0..n {
        let start = i as f64 * beat_s + 0.025;
        let words: Option<Vec<WordRec>> = (0u32..4)
            .map(|k| {
                let ws = start + f64::from(k) * (beat_s - 0.05) / 4.0;
                let we = ws + (beat_s - 0.05) / 4.0;
                let stressed = k % 2 == 1;
                let w = WordRec {
                    id: WordId::parse(&format!("w{wid:04}")).ok()?,
                    text: ["one", "two", "three", "four"][k as usize].to_owned(),
                    t: SecSpan { start: ws, end: we },
                    stress_st: stressed.then_some(6.0),
                    stress_at: stressed.then_some(ws + 0.08),
                    pause_after: false,
                };
                wid += 1;
                Some(w)
            })
            .collect();
        let Some(words) = words else { continue };
        let peak = words.iter().find(|w| w.stress_st.is_some()).map(|w| Peak {
            word: w.id.clone(),
            at: w.stress_at.unwrap_or(w.t.start),
            strength: 0.8,
        });
        let mid = Ticks::from_secs_f64(start + beat_s / 2.0);
        let anchors: Vec<Anchor> = tracks
            .anchors()
            .into_iter()
            .filter(|a| a.starts_with("frame.") || tracks.rect(a, mid).is_some())
            .filter_map(|a| Anchor::parse(a).ok())
            .collect();
        let end = words.last().map_or(start + beat_s, |w| w.t.end);
        // muted clips have no onsets: each stressed word stands in, the first of a hit beat as
        // its drop
        let hits: Vec<Transient> = words
            .iter()
            .filter_map(|w| w.stress_at)
            .enumerate()
            .map(|(j, at)| Transient { at, strength: 0.8, drop: j == 0 && i % 2 == 1 })
            .collect();
        let still = reader.frame_at(mid).map_err(herr)?;
        let (free, _) = cue_index::stages::beats::free_zones(
            &all,
            content,
            fr(start),
            fr(end),
            info.width as usize,
            info.height as usize,
            &still,
        );
        let Ok(beat) = BeatId::parse(&format!("b{:02}", i + 1)) else { continue };
        out.push(BeatRecord {
            beat,
            t: SecSpan { start, end },
            shot: "s01".into(),
            speaker: None,
            words,
            pause_before_ms: 0,
            peak,
            energy: if i % 2 == 0 { Energy::Rise } else { Energy::Hit },
            breath: Breath { after: false, dramatic: false },
            subject: Some(SubjectRec { framing: Framing::MCU, face_h: 0.2, pos: "center".into(), moving: "still".into() }),
            free,
            busy: Busy { bg: Level::Medium, motion: Level::Low, contrast_at_free: Level::Medium },
            headroom: Headroom { value: 0.7, reasons: "synthetic smoke beat".into() },
            eyes: None,
            matte_unstable: vec![],
            anchors,
            hits,
        });
    }
    Ok(out)
}
