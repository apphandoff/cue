//! The two embeddings every resource carries (04 §4): text from its one-liner and tags
//! (bge-small class, 384-d), and image from its pixels (SigLIP class, 768-d). A text query is
//! embedded both ways, so "lonely figure looking at something vast" finds the right painting
//! through its pixels even when its one-liner never says "lonely".
//!
//! Models come from `models.lock.toml` (stage `res`), are downloaded and verified on first use
//! by the shared model store, and run on the CPU: they are small, and CPU inference keeps
//! embeddings bit-stable across machines. Offline with no models yet → `EmbeddingsDeferred`;
//! the DB keeps working lexically and the vectors are filled in later (`ResDb::embed_pending`).

use std::borrow::Cow;
use std::path::PathBuf;
use std::sync::Mutex;

use cue_contracts::traits::{IndexError, ResourceError};
use cue_index::models::{ModelError, ModelStore};
use cue_index::onnx::{self, Ep};
use image::RgbaImage;
use ort::session::{Session, SessionInputValue};
use tokenizers::{PaddingParams, PaddingStrategy, Tokenizer, TruncationParams};

/// Text embedding width (bge-small).
pub const TEXT_DIM: usize = 384;
/// Image embedding width (SigLIP base); SigLIP's text tower shares this space.
pub const IMAGE_DIM: usize = 768;

/// The model ids this module loads, in `models.lock.toml`.
pub const MODELS: [&str; 5] =
    ["res-text-bge-small", "res-text-bge-tokenizer", "res-siglip-vision", "res-siglip-text", "res-siglip-tokenizer"];

/// bge v1.5's retrieval instruction for short queries (passages are embedded bare).
const BGE_QUERY: &str = "Represent this sentence for searching relevant passages: ";
/// SigLIP's text tower is trained on text padded to 64 tokens with `</s>` (id 1).
const SIGLIP_LEN: usize = 64;
const SIGLIP_PAD: u32 = 1;
const SIGLIP_SIZE: u32 = 224;

struct TextModel {
    session: Session,
    tok: Tokenizer,
    inputs: Vec<String>,
}

struct Siglip {
    vision: Session,
    text: Session,
    tok: Tokenizer,
}

/// Lazily loaded embedding models.
pub struct Embedder {
    store: ModelStore,
    bge: Mutex<Option<TextModel>>,
    siglip: Mutex<Option<Siglip>>,
}

impl std::fmt::Debug for Embedder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Embedder").field("models", &self.store.root()).finish_non_exhaustive()
    }
}

fn model_err(e: ModelError) -> ResourceError {
    match e {
        ModelError::Offline(_) => ResourceError::EmbeddingsDeferred,
        other => ResourceError::Storage(other.to_string()),
    }
}

fn inf(e: impl std::fmt::Display) -> ResourceError {
    ResourceError::Storage(format!("embedding: {e}"))
}

fn idx(e: IndexError) -> ResourceError {
    ResourceError::Storage(format!("embedding: {e}"))
}

/// L2-normalise in place (cosine distance then equals 1 − dot).
pub fn normalize(v: &mut [f32]) {
    let n = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if n > 0.0 {
        for x in v.iter_mut() {
            *x /= n;
        }
    }
}

/// SigLIP's text canonicalisation: lower case, punctuation removed, whitespace collapsed.
fn siglip_canon(s: &str) -> String {
    let cleaned: String =
        s.chars().map(|c| if c.is_ascii_punctuation() { ' ' } else { c.to_ascii_lowercase() }).collect();
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn pooled(outs: &ort::session::SessionOutputs<'_>, width: usize) -> Result<Vec<f32>, ResourceError> {
    let names: Vec<String> = outs.keys().map(ToOwned::to_owned).collect();
    let name = ["pooler_output", "image_embeds", "text_embeds"]
        .iter()
        .find(|n| names.iter().any(|x| x == *n))
        .ok_or_else(|| inf(format!("no pooled output among {names:?}")))?;
    let (shape, data) = onnx::out_f32(outs, name).map_err(idx)?;
    if shape.last() != Some(&width) || data.len() < width {
        return Err(inf(format!("{name} has shape {shape:?}, expected [1, {width}]")));
    }
    let mut v = data[..width].to_vec();
    normalize(&mut v);
    Ok(v)
}

impl Embedder {
    #[must_use]
    pub fn new(store: ModelStore) -> Embedder {
        Embedder { store, bge: Mutex::new(None), siglip: Mutex::new(None) }
    }

    /// The default store under `~/.cue/models` with the built-in lock.
    pub fn default_store() -> Result<Embedder, ResourceError> {
        let store = cue_index::job::model_store(cue_index::models::default_root()).map_err(idx)?;
        Ok(Embedder::new(store))
    }

    /// Are all embedding models on disk and verified (no download needed)?
    #[must_use]
    pub fn ready(&self) -> bool {
        MODELS.iter().all(|m| self.store.verified(m).unwrap_or(false))
    }

    fn file(&self, id: &str) -> Result<PathBuf, ResourceError> {
        self.store.ensure(id, &mut |_, _| {}).map_err(model_err)
    }

    fn tokenizer(&self, id: &str) -> Result<Tokenizer, ResourceError> {
        Tokenizer::from_file(self.file(id)?).map_err(inf)
    }

    fn with_bge<T>(&self, f: impl FnOnce(&mut TextModel) -> Result<T, ResourceError>) -> Result<T, ResourceError> {
        let mut g = self.bge.lock().map_err(|_| inf("bge lock poisoned"))?;
        if g.is_none() {
            let (session, _) = onnx::session(&self.file("res-text-bge-small")?, Ep::Cpu).map_err(idx)?;
            let mut tok = self.tokenizer("res-text-bge-tokenizer")?;
            tok.with_truncation(Some(TruncationParams { max_length: 512, ..TruncationParams::default() }))
                .map_err(inf)?;
            tok.with_padding(None);
            let inputs = session.inputs().iter().map(|i| i.name().to_owned()).collect();
            *g = Some(TextModel { session, tok, inputs });
        }
        let m = g.as_mut().ok_or_else(|| inf("bge did not load"))?;
        f(m)
    }

    fn with_siglip<T>(&self, f: impl FnOnce(&mut Siglip) -> Result<T, ResourceError>) -> Result<T, ResourceError> {
        let mut g = self.siglip.lock().map_err(|_| inf("siglip lock poisoned"))?;
        if g.is_none() {
            let (vision, _) = onnx::session(&self.file("res-siglip-vision")?, Ep::Cpu).map_err(idx)?;
            let (text, _) = onnx::session(&self.file("res-siglip-text")?, Ep::Cpu).map_err(idx)?;
            let mut tok = self.tokenizer("res-siglip-tokenizer")?;
            tok.with_truncation(Some(TruncationParams { max_length: SIGLIP_LEN, ..TruncationParams::default() }))
                .map_err(inf)?;
            tok.with_padding(Some(PaddingParams {
                strategy: PaddingStrategy::Fixed(SIGLIP_LEN),
                pad_id: SIGLIP_PAD,
                pad_token: "</s>".into(),
                ..PaddingParams::default()
            }));
            *g = Some(Siglip { vision, text, tok });
        }
        let m = g.as_mut().ok_or_else(|| inf("siglip did not load"))?;
        f(m)
    }

    /// The bge embedding of a passage (`query = false`) or a search query.
    pub fn text(&self, s: &str, query: bool) -> Result<Vec<f32>, ResourceError> {
        let input = if query { format!("{BGE_QUERY}{s}") } else { s.to_owned() };
        self.with_bge(|m| {
            let enc = m.tok.encode(input.as_str(), true).map_err(inf)?;
            let n = enc.get_ids().len();
            let col = |v: &[u32]| v.iter().map(|x| i64::from(*x)).collect::<Vec<i64>>();
            let mut feed: Vec<(Cow<'static, str>, SessionInputValue<'static>)> = Vec::new();
            for name in &m.inputs {
                let data = match name.as_str() {
                    "input_ids" => col(enc.get_ids()),
                    "attention_mask" => col(enc.get_attention_mask()),
                    "token_type_ids" => col(enc.get_type_ids()),
                    other => return Err(inf(format!("bge: unexpected input {other}"))),
                };
                feed.push((Cow::Owned(name.clone()), onnx::tensor_i64(&[1, n], data).map_err(idx)?.into()));
            }
            let outs = m.session.run(feed).map_err(inf)?;
            let (shape, data) = onnx::out_f32(&outs, "last_hidden_state").map_err(idx)?;
            if shape.last() != Some(&TEXT_DIM) || data.len() < TEXT_DIM {
                return Err(inf(format!("bge output shape {shape:?}")));
            }
            // bge pools with the [CLS] token
            let mut v = data[..TEXT_DIM].to_vec();
            normalize(&mut v);
            Ok(v)
        })
    }

    /// The SigLIP text-tower embedding (comparable with image embeddings).
    pub fn siglip_text(&self, s: &str) -> Result<Vec<f32>, ResourceError> {
        let canon = siglip_canon(s);
        self.with_siglip(|m| {
            let enc = m.tok.encode(canon.as_str(), true).map_err(inf)?;
            let ids: Vec<i64> = enc.get_ids().iter().map(|x| i64::from(*x)).collect();
            let t = onnx::tensor_i64(&[1, ids.len()], ids).map_err(idx)?;
            let outs = m.text.run(ort::inputs!["input_ids" => t]).map_err(inf)?;
            pooled(&outs, IMAGE_DIM)
        })
    }

    /// The SigLIP image embedding of RGBA pixels (alpha composited over white, as a cutout
    /// reads on a page).
    pub fn image(&self, rgba: &RgbaImage) -> Result<Vec<f32>, ResourceError> {
        let px = siglip_pixels(rgba);
        self.with_siglip(|m| {
            let s = SIGLIP_SIZE as usize;
            let t = onnx::tensor_f32(&[1, 3, s, s], px).map_err(idx)?;
            let outs = m.vision.run(ort::inputs!["pixel_values" => t]).map_err(inf)?;
            pooled(&outs, IMAGE_DIM)
        })
    }
}

/// SigLIP preprocessing: bicubic resize to 224², rescale to 0..1, normalise with mean = std =
/// 0.5, channels first.
#[must_use]
pub fn siglip_pixels(rgba: &RgbaImage) -> Vec<f32> {
    let small = image::imageops::resize(rgba, SIGLIP_SIZE, SIGLIP_SIZE, image::imageops::FilterType::CatmullRom);
    let n = (SIGLIP_SIZE * SIGLIP_SIZE) as usize;
    let mut out = vec![0.0f32; 3 * n];
    for (i, p) in small.pixels().enumerate() {
        let a = f32::from(p[3]) / 255.0;
        for c in 0..3 {
            let v = (f32::from(p[c]) / 255.0) * a + (1.0 - a);
            out[c * n + i] = (v - 0.5) / 0.5;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn canonical_text_and_pixels() {
        assert_eq!(siglip_canon("A Lone, figure!  on   the Cliff."), "a lone figure on the cliff");
        let img = RgbaImage::from_pixel(10, 20, image::Rgba([255, 0, 0, 255]));
        let px = siglip_pixels(&img);
        assert_eq!(px.len(), 3 * 224 * 224);
        assert!((px[0] - 1.0).abs() < 1e-6 && (px[224 * 224] + 1.0).abs() < 1e-6);
        let clear = RgbaImage::from_pixel(4, 4, image::Rgba([0, 0, 0, 0]));
        assert!(siglip_pixels(&clear).iter().all(|v| (v - 1.0).abs() < 1e-6), "transparent reads as white");
        let mut v = vec![3.0, 4.0];
        normalize(&mut v);
        assert!((v[0] - 0.6).abs() < 1e-6);
    }
}
