//! The Toolsmith's forge (08 §6, §10; v1 §5): every tool call builds one artifact into the
//! run's draft template and proves it before the model hears back. A shader is validated by
//! naga, dry-run at 64×64 on the GPU, then rendered on the reference clip, where it must change
//! the frame and render the same bytes twice. An effect goes through the registry every
//! library effect loads through, compiles in a sample scene, renders, and passes critic gate 1
//! on the clip's real tracks. Curves and craft resources go through the craft runner. Nothing
//! is reported as made that was not seen in pixels or checked by the engine's own validators.

use std::path::{Path, PathBuf};

use cue_contracts::craft::{CraftJob, CraftResult};
use cue_contracts::critic::FindingSeverity;
use cue_contracts::ids::Name;
use cue_contracts::reverse::{ForgeCheck, Measured, ToolsmithCall, ToolsmithResult};
use cue_contracts::time::Ticks;
use cue_harness::craft::{self, CraftCtx};
use cue_harness::smoke::Smoke;
use cue_index::source::IndexTracks;
use cue_media::ff;

use crate::ReverseError;
use crate::{gaps, measure, style};

fn io(e: std::io::Error) -> ReverseError {
    ReverseError::Io(e.to_string())
}

/// Where a forge reads and writes.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ForgePaths {
    /// The reference clip proofs render on (indexed under `index_root`).
    pub clip: PathBuf,
    pub index_root: PathBuf,
    pub library: PathBuf,
    /// The draft template folder: `plugins/`, `components/`, `curves/`, `resources/`, `style.cue`.
    pub draft: PathBuf,
    /// Proof frames.
    pub frames: PathBuf,
    /// `missing-capabilities.md`.
    pub gaps: PathBuf,
}

/// The executor.
pub struct Forge {
    smoke: Smoke,
    paths: ForgePaths,
    /// The template's id.
    pub id: Name,
    /// What stage 3 measured (the header of `write_style`).
    pub measured: Vec<Measured>,
    /// Proof frame height.
    pub height: u32,
    shots: u32,
}

impl std::fmt::Debug for Forge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Forge").field("paths", &self.paths).field("id", &self.id).finish_non_exhaustive()
    }
}

fn check(check: &str, pass: bool, detail: impl Into<String>) -> ForgeCheck {
    ForgeCheck { check: check.to_owned(), pass, detail: detail.into() }
}

/// A slug from any text: lowercase ASCII words joined by `-`.
#[must_use]
pub fn slug(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let out = out.trim_end_matches('-').to_owned();
    if out.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) { out } else { format!("r-{out}") }
}

fn mean_abs_diff(a: &image::RgbaImage, b: &image::RgbaImage) -> f64 {
    if a.dimensions() != b.dimensions() {
        return 1.0;
    }
    let s: u64 = a.as_raw().iter().zip(b.as_raw()).map(|(x, y)| u64::from(x.abs_diff(*y))).sum();
    s as f64 / (a.as_raw().len().max(1) as f64 * 255.0)
}

impl Forge {
    /// Open the reference clip for proofs, with the draft as its plugins and resources root.
    ///
    /// # Errors
    /// The clip is not indexed, the library does not load, or there is no GPU.
    pub fn open(paths: ForgePaths, id: Name) -> Result<Forge, ReverseError> {
        for d in ["plugins", "components", "curves", "resources"] {
            let p = paths.draft.join(d);
            std::fs::create_dir_all(&p).map_err(|e| ReverseError::Io(format!("{}: {e}", p.display())))?;
        }
        std::fs::create_dir_all(&paths.frames).map_err(|e| ReverseError::Io(format!("{}: {e}", paths.frames.display())))?;
        let smoke = Smoke::open(&paths.clip, &paths.index_root, &paths.library, &paths.draft, &paths.draft.join("resources"), 2.0)
            .map_err(|e| ReverseError::Media(e.to_string()))?;
        // effects forged in an earlier pass of this run are part of the registry again
        let comps = paths.draft.join("components");
        let mut forged: Vec<PathBuf> = std::fs::read_dir(&comps)
            .map_err(|e| ReverseError::Io(format!("{}: {e}", comps.display())))?
            .filter_map(|e| e.ok().map(|e| e.path()))
            .filter(|p| p.extension().is_some_and(|x| x == "kdl"))
            .collect();
        forged.sort();
        let mut forge = Forge { smoke, paths, id, measured: Vec::new(), height: 540, shots: 0 };
        for p in forged {
            let src = std::fs::read_to_string(&p).map_err(|e| ReverseError::Io(format!("{}: {e}", p.display())))?;
            forge.smoke.add_component(&src).map_err(|e| ReverseError::Spec(format!("{}: {e}", p.display())))?;
        }
        Ok(forge)
    }

    #[must_use]
    pub fn paths(&self) -> &ForgePaths {
        &self.paths
    }

    /// The beats a proof can render in (the clip's).
    #[must_use]
    pub fn beats(&self) -> Vec<String> {
        self.smoke.records.iter().map(|r| r.beat.as_str().to_owned()).collect()
    }

    /// Measure one reference (stage 3): its own index's tracks when it has one.
    ///
    /// # Errors
    /// The reference does not decode.
    pub fn measure(&self, input: &Path) -> Result<Measured, ReverseError> {
        let stem = input.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        let name = Name::parse(&format!("{}-grade", slug(&stem))).map_err(|e| ReverseError::Spec(e.to_string()))?;
        if input == self.paths.clip {
            return measure::measure(input, Some(self.smoke.tracks()), self.smoke.library(), name);
        }
        let tracks = cue_index::job::hash_file(input)
            .ok()
            .and_then(|h| IndexTracks::load(&self.paths.index_root.join(h.as_str())).ok());
        measure::measure(input, tracks.as_ref().map(|t| t as &dyn cue_core::solver::Tracks), self.smoke.library(), name)
    }

    fn frame_path(&mut self, tag: &str) -> PathBuf {
        self.shots += 1;
        self.paths.frames.join(format!("{:04}-{}.png", self.shots, slug(tag)))
    }

    fn save(&mut self, img: &image::RgbaImage, tag: &str) -> Result<String, ReverseError> {
        let p = self.frame_path(tag);
        img.save(&p).map_err(|e| ReverseError::Io(format!("{}: {e}", p.display())))?;
        Ok(p.display().to_string())
    }

    fn proof_beat(&self) -> Result<String, ReverseError> {
        let b = self.beats();
        b.get(b.len() / 2).cloned().ok_or_else(|| ReverseError::Spec("the reference clip has no beats".into()))
    }

    fn render_body(&mut self, body: &str, beat: &str, into: f64) -> Result<image::RgbaImage, String> {
        let ir = self.smoke.compile(body)?;
        self.smoke.render(&ir, beat, into, self.height)
    }

    /// Run one Toolsmith call. Failures are answers, never errors: the model reads the checks
    /// and fixes its artifact.
    pub fn call(&mut self, c: &ToolsmithCall) -> ToolsmithResult {
        let mut r = ToolsmithResult {
            tool: c.tool().to_owned(),
            ok: false,
            artifact: None,
            checks: Vec::new(),
            frames: Vec::new(),
            diagnostics: Vec::new(),
            measured: None,
            crafted: None,
        };
        let out = match c {
            ToolsmithCall::Measure { input } => self.t_measure(Path::new(input), &mut r),
            ToolsmithCall::CreateShader { name, wgsl, params } => self.t_shader(name, wgsl, params, &mut r),
            ToolsmithCall::CreateWebEffect { name, manifest, html, sample } => {
                self.t_web(name, manifest, html, sample, &mut r)
            }
            ToolsmithCall::CreateEffect { name, kdl, sample } => self.t_effect(name, kdl, sample, &mut r),
            ToolsmithCall::CreateCurve { spec } => self.t_craft(&CraftJob::FitCurve(spec.clone()), &mut r),
            ToolsmithCall::Craft { job } => self.t_craft(job, &mut r),
            ToolsmithCall::RenderCompare { scene, frames, reference_s } => self.t_compare(scene, frames, reference_s, &mut r),
            ToolsmithCall::WriteStyle { body, archetypes, components } => self.t_style(body, archetypes, components, &mut r),
            ToolsmithCall::FileGap { gap } => gaps::upsert(&self.paths.gaps, gap).map(|f| {
                r.artifact = Some(format!("gap:{}", gap.name.as_str()));
                r.checks.push(check("filed", true, if f.existed { format!("merged, seen {}", f.seen) } else { "new entry".into() }));
            }),
        };
        if let Err(e) = out {
            r.checks.push(check("error", false, e.to_string()));
        }
        r.ok = !r.checks.is_empty() && r.checks.iter().all(|c| c.pass);
        r
    }

    fn t_measure(&mut self, input: &Path, r: &mut ToolsmithResult) -> Result<(), ReverseError> {
        let m = self.measure(input)?;
        r.checks.push(check(
            "measured",
            true,
            format!("{:.1} s, {:.0} cuts/min, {} colours, {} type events", m.duration_s, m.cuts_per_min, m.palette.len(), m.type_events.len()),
        ));
        if let Some(i) = self.measured.iter().position(|x| x.input == m.input) {
            self.measured[i] = m.clone();
        } else {
            self.measured.push(m.clone());
        }
        r.measured = Some(Box::new(m));
        Ok(())
    }

    fn t_shader(&mut self, name: &Name, wgsl: &str, params: &[f64], r: &mut ToolsmithResult) -> Result<(), ReverseError> {
        match cue_core::plugin::validate(wgsl) {
            Ok(_) => r.checks.push(check("naga", true, "parses and validates")),
            Err(d) => {
                let text: Vec<String> = d.iter().map(|d| format!("{}:{} {}", d.line, d.col, d.message)).collect();
                r.checks.push(check("naga", false, text.join("; ")));
                return Ok(());
            }
        }
        let rep = self.smoke.engine.validate_shader(wgsl);
        let text: Vec<String> = rep.diagnostics.iter().map(|d| format!("{}:{} {}", d.line, d.col, d.message)).collect();
        r.checks.push(check("dry-run-64", rep.ok, if rep.ok { format!("{:.1} ms, finite", rep.ms) } else { text.join("; ") }));
        if !rep.ok {
            return Ok(());
        }
        let file = self.paths.draft.join("plugins").join(format!("{}.wgsl", name.as_str()));
        std::fs::write(&file, wgsl).map_err(|e| ReverseError::Io(format!("{}: {e}", file.display())))?;
        r.artifact = Some(format!("@plugin:{}", name.as_str()));
        let b = self.proof_beat()?;
        let p = if params.is_empty() {
            String::new()
        } else {
            format!(" params=\"{}\"", params.iter().map(|v| format!("{v}")).collect::<Vec<_>>().join(" "))
        };
        let cam = format!("    camera \"{b}.cam\" rig=\"push\" amount=0.02 curve=\"glide\" drift=\"breath\"\n");
        let base = format!("beat \"{b}\" {{\n{cam}}}\n");
        let with = format!("beat \"{b}\" {{\n{cam}    fx \"{b}.forge\" kind=\"@plugin:{}\" amount=1{p} z=5\n}}\n", name.as_str());
        let (a, x, y) = match (self.render_body(&base, &b, 0.5), self.render_body(&with, &b, 0.5), self.render_body(&with, &b, 0.5)) {
            (Ok(a), Ok(x), Ok(y)) => (a, x, y),
            (a, x, _) => {
                let e = [a.err(), x.err()].into_iter().flatten().collect::<Vec<_>>().join("; ");
                r.checks.push(check("renders", false, e));
                return Ok(());
            }
        };
        r.checks.push(check("renders", true, format!("{} at 0.5 on the reference", b)));
        let d = mean_abs_diff(&a, &x);
        r.checks.push(check("changes-the-frame", d > 0.004, format!("mean |Δ| {:.2} %", d * 100.0)));
        r.checks.push(check("deterministic", x.as_raw() == y.as_raw(), "two renders, byte-compared"));
        r.frames.push(self.save(&a, &format!("{}-before", name.as_str()))?);
        r.frames.push(self.save(&x, name.as_str())?);
        Ok(())
    }

    fn t_web(
        &mut self,
        name: &Name,
        manifest: &str,
        html: &str,
        sample: &str,
        r: &mut ToolsmithResult,
    ) -> Result<(), ReverseError> {
        let parsed = cue_contracts::doc::component::parse_component(manifest);
        let component =
            parsed.doc.filter(|c| c.id == *name && c.web.is_some() && c.dials.len() <= 4).ok_or_else(|| {
                ReverseError::Spec("expected a web manifest with matching name and at most four dials".into())
            })?;
        let effects = self.paths.draft.join("effects");
        let final_dir = effects.join(name.as_str());
        std::fs::create_dir_all(&effects).map_err(io)?;
        let pending = effects.join(format!(".pending-{}-{}", name, std::process::id()));
        std::fs::create_dir_all(&pending).map_err(io)?;
        std::fs::write(
            pending.join(&component.web.ok_or_else(|| ReverseError::Spec("missing web entry".into()))?.entry),
            html,
        )
        .map_err(io)?;
        let proof = (|| {
            // A separate smoke engine keeps failed registrations out of the active draft.
            let mut proof = Smoke::open(
                &self.paths.clip,
                &self.paths.index_root,
                &self.paths.library,
                &pending,
                &self.paths.draft.join("resources"),
                2.,
            )
            .map_err(|e| ReverseError::Media(e.to_string()))?;
            proof.mount_web(manifest, &pending).map_err(ReverseError::Spec)?;
            r.checks.push(check("registry", true, "validated offline web component"));
            let ir = proof.compile(sample).map_err(ReverseError::Spec)?;
            let beat = ir
                .walk()
                .into_iter()
                .find(|n| matches!(&n.kind,cue_doc::ir::IrKind::Web{dir,..} if dir==&pending))
                .ok_or_else(|| ReverseError::Spec("the proof scene must place this web effect".into()))?
                .beat
                .to_string();
            let findings = proof.critique(sample).map_err(ReverseError::Spec)?;
            let fails: Vec<_> =
                findings.iter().filter(|f| f.severity == FindingSeverity::Fail).map(|f| f.reason.as_str()).collect();
            r.checks.push(check("critic-gate-1", fails.is_empty(), fails.join("; ")));
            for at in [0.35, 0.65] {
                let before = proof.engine.web_passes;
                let a = proof.render(&ir, &beat, at, self.height).map_err(ReverseError::Spec)?;
                let alpha = proof.engine.web_passes > before;
                proof.engine.clear_web_cache();
                let b = proof.render(&ir, &beat, at, self.height).map_err(ReverseError::Spec)?;
                r.checks.push(check("nonempty-alpha", alpha, format!("{beat} at {at}")));
                r.checks.push(check(
                    "deterministic",
                    a.as_raw() == b.as_raw(),
                    format!("{beat} at {at}, fresh browser"),
                ));
                r.frames.push(self.save(&a, &format!("{name}-{beat}-{at}"))?);
            }
            Ok::<_, ReverseError>(())
        })();
        let passed = proof.is_ok() && r.checks.iter().all(|c| c.pass);
        if passed {
            std::fs::create_dir_all(&final_dir).map_err(io)?;
            std::fs::write(final_dir.join("scene.html"), html).map_err(io)?;
            std::fs::write(final_dir.join("manifest.kdl"), manifest).map_err(io)?;
            self.smoke.mount_web(manifest, &final_dir).map_err(ReverseError::Spec)?;
            r.artifact = Some(name.to_string());
        }
        // Pending contains only the file this call created.
        std::fs::remove_file(pending.join("scene.html")).map_err(io)?;
        std::fs::remove_dir(&pending).map_err(io)?;
        proof
    }

    fn t_effect(&mut self, name: &Name, kdl: &str, sample: &str, r: &mut ToolsmithResult) -> Result<(), ReverseError> {
        let declared = kdl.trim_start().strip_prefix("component \"").and_then(|s| s.split_once('"')).map(|s| s.0);
        if declared != Some(name.as_str()) {
            r.checks.push(check("registry", false, format!("the manifest must open with component \"{}\"", name.as_str())));
            return Ok(());
        }
        if !kdl.contains("effect ") {
            r.checks.push(check("registry", false, "an effect manifest carries an `effect` block (category, use-when)"));
            return Ok(());
        }
        if let Err(e) = self.smoke.add_component(kdl) {
            r.checks.push(check("registry", false, e));
            return Ok(());
        }
        r.checks.push(check("registry", true, "validated by the component registry"));
        let file = self.paths.draft.join("components").join(format!("{}.kdl", name.as_str()));
        std::fs::write(&file, kdl).map_err(|e| ReverseError::Io(format!("{}: {e}", file.display())))?;
        r.artifact = Some(name.as_str().to_owned());
        let ir = match self.smoke.compile(sample) {
            Ok(ir) => ir,
            Err(e) => {
                r.checks.push(check("compiles", false, e));
                return Ok(());
            }
        };
        if !sample.contains(&format!("use=\"{}\"", name.as_str())) {
            r.checks.push(check("compiles", false, format!("the sample never uses {}", name.as_str())));
            return Ok(());
        }
        r.checks.push(check("compiles", true, format!("{} nodes", ir.nodes.len())));
        let findings = self.smoke.critique(sample).map_err(ReverseError::Spec)?;
        let fails: Vec<String> =
            findings.iter().filter(|f| f.severity == FindingSeverity::Fail).map(|f| format!("{}: {}", f.code, f.reason)).collect();
        r.checks.push(check(
            "critic-gate-1",
            fails.is_empty(),
            if fails.is_empty() { format!("{} findings, none failing", findings.len()) } else { fails.join("; ") },
        ));
        // render the beats the sample touches, mid and late
        let beats: Vec<String> = ir
            .beats
            .iter()
            .filter(|b| sample.contains(&format!("beat \"{}\"", b.id.as_str())))
            .map(|b| b.id.as_str().to_owned())
            .take(3)
            .collect();
        let mut rendered = true;
        for b in &beats {
            for into in [0.35, 0.75] {
                match self.smoke.render(&ir, b, into, self.height) {
                    Ok(img) => {
                        let tag = format!("{}-{b}-{:02}", name.as_str(), (into * 100.0) as u32);
                        r.frames.push(self.save(&img, &tag)?);
                    }
                    Err(e) => {
                        rendered = false;
                        r.checks.push(check("renders", false, e));
                    }
                }
            }
        }
        if rendered {
            r.checks.push(check("renders", !beats.is_empty(), format!("{} frames", r.frames.len())));
        }
        Ok(())
    }

    fn t_craft(&mut self, job: &CraftJob, r: &mut ToolsmithResult) -> Result<(), ReverseError> {
        let cx = CraftCtx {
            res_root: self.paths.draft.join("resources"),
            curves_dir: self.paths.draft.join("curves"),
            library: self.smoke.library(),
            tracks: Some(self.smoke.tracks()),
            db: None,
        };
        let res: CraftResult = match craft::run(job, &cx) {
            Ok(x) => x,
            Err(e) => {
                r.checks.push(check("craft", false, e.to_string()));
                return Ok(());
            }
        };
        if let Some(c) = &res.curve {
            r.checks.push(check(
                "curve-fit",
                true,
                if c.new { format!("new curve {} (rms {:.3})", c.name, c.error) } else { format!("library curve {} (rms {:.3})", c.name, c.error) },
            ));
            r.artifact = Some(format!("curve:{}", c.name));
        } else {
            r.checks.push(check("craft", !res.outputs.is_empty(), format!("{} outputs", res.outputs.len())));
            r.artifact = res.outputs.first().map(|o| o.reference.clone());
        }
        r.crafted = Some(res);
        Ok(())
    }

    fn reference_frame(&self, t: f64) -> Result<image::RgbaImage, ReverseError> {
        let me = |e: ff::MediaError| ReverseError::Media(e.to_string());
        let info = ff::probe(&self.paths.clip).map_err(me)?;
        let h = self.height;
        let w = ((f64::from(h) * f64::from(info.width) / f64::from(info.height.max(1))).round() as u32) & !1;
        let mut rd = ff::VideoReader::open(&self.paths.clip).map_err(me)?;
        let f = rd.frame_at(Ticks::from_secs_f64(t)).map_err(me)?;
        let px = ff::Fit::default().rgba(&f, w, h).map_err(me)?;
        image::RgbaImage::from_raw(w, h, px.data).ok_or_else(|| ReverseError::Media("short reference frame".into()))
    }

    fn t_compare(&mut self, scene: &str, frames: &[String], reference_s: &[f64], r: &mut ToolsmithResult) -> Result<(), ReverseError> {
        let ir = match self.smoke.compile(scene) {
            Ok(ir) => ir,
            Err(e) => {
                r.checks.push(check("compiles", false, e));
                return Ok(());
            }
        };
        r.checks.push(check("compiles", true, format!("{} beats", ir.beats.len())));
        for (i, f) in frames.iter().enumerate() {
            let (b, into) = f.split_once(':').unwrap_or((f, "0.5"));
            let into: f64 = into.parse().map_err(|_| ReverseError::Spec(format!("frame `{f}`: write <beat>:<0..1>")))?;
            match self.smoke.render(&ir, b, into, self.height) {
                Ok(img) => {
                    let p = self.save(&img, &format!("rebuild-{b}"))?;
                    r.frames.push(p);
                }
                Err(e) => {
                    r.checks.push(check("renders", false, e));
                    return Ok(());
                }
            }
            if let Some(t) = reference_s.get(i) {
                let img = self.reference_frame(*t)?;
                let p = self.save(&img, &format!("reference-{t:.2}"))?;
                r.frames.push(p);
            }
        }
        r.checks.push(check("renders", !frames.is_empty(), format!("{} frames, paired with the reference where asked", r.frames.len())));
        Ok(())
    }

    fn t_style(&mut self, body: &str, archetypes: &[String], components: &[Name], r: &mut ToolsmithResult) -> Result<(), ReverseError> {
        if self.measured.is_empty() {
            r.checks.push(check("measured-header", false, "measure a reference first: the header is measured, never written"));
            return Ok(());
        }
        let arch: Vec<style::Archetype> = match archetypes.iter().map(|a| style::archetype(a)).collect() {
            Ok(a) => a,
            Err(e) => {
                r.checks.push(check("archetypes", false, e.to_string()));
                return Ok(());
            }
        };
        let missing: Vec<&str> = components
            .iter()
            .map(Name::as_str)
            .filter(|c| {
                !self.paths.draft.join("components").join(format!("{c}.kdl")).exists()
                    && !self.paths.library.join("effects").join(format!("{c}.kdl")).exists()
                    && !self.paths.library.join("components").join(format!("{c}.kdl")).exists()
            })
            .collect();
        r.checks.push(check(
            "components",
            missing.is_empty(),
            if missing.is_empty() { format!("{} enabled", components.len()) } else { format!("not forged or in the library: {}", missing.join(", ")) },
        ));
        // bake the first reference's fitted grade into the template's LUT
        let mut grade = self.measured[0].grade.clone();
        grade.name = Name::parse(&format!("{}-grade", self.id.as_str())).map_err(|e| ReverseError::Spec(e.to_string()))?;
        let cx = CraftCtx {
            res_root: self.paths.draft.join("resources"),
            curves_dir: self.paths.draft.join("curves"),
            library: self.smoke.library(),
            tracks: None,
            db: None,
        };
        let lut = craft::run(&CraftJob::Lut(grade), &cx).map_err(|e| ReverseError::Spec(e.to_string()))?;
        let lut_rel = lut
            .outputs
            .first()
            .and_then(|o| Path::new(&o.path).strip_prefix(&self.paths.draft).ok().map(|p| p.to_string_lossy().replace('\\', "/")));
        let base = std::fs::read_to_string(self.paths.library.join("raw.style.cue"))
            .map_err(|e| ReverseError::Io(format!("raw.style.cue: {e}")))?;
        let src = match style::synthesise(&style::Draft {
            base: &base,
            id: &self.id,
            measured: &self.measured,
            lut: lut_rel.as_deref(),
            body,
            archetypes: &arch,
            components,
        }) {
            Ok(s) => s,
            Err(e) => {
                r.checks.push(check("lints", false, e.to_string()));
                return Ok(());
            }
        };
        r.checks.push(check("lints", true, "parses under the style schema and lints"));
        r.checks.push(check("measured-header", true, format!("palette, accent, grade and pacing from {} references", self.measured.len())));
        let file = self.paths.draft.join("style.cue");
        std::fs::write(&file, src).map_err(|e| ReverseError::Io(format!("{}: {e}", file.display())))?;
        r.artifact = Some(self.paths.draft.display().to_string());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_are_names() {
        assert_eq!(slug("Clip (3).MP4"), "clip-3-mp4");
        assert_eq!(slug("2024 recap"), "r-2024-recap");
        assert!(Name::parse(&slug("  Weird__Name!! ")).is_ok());
    }
}
