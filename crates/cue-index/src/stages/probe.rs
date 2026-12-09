//! Stage 1 (02 §2): probe, the half-resolution intra proxy, and the audio at 48 kHz stereo (the
//! mix) and 16 kHz mono (ASR, alignment, prosody).

use async_trait::async_trait;
use cue_contracts::index::StageId;
use cue_contracts::media::MediaInfo;
use cue_contracts::traits::{IndexError, IndexStage, ProgressSink, StageContext};
use cue_media::ff;

use super::{check, store};
use crate::dsp::{decimate, downmix};
use crate::store::{Store, f32_bytes, write_atomic};

pub const PROXY: &str = "proxy.mp4";
pub const AUDIO48: &str = "audio48k.f32";
pub const AUDIO16: &str = "audio16k.f32";

/// The proxy height: half the source (02 stage 1), even.
#[must_use]
pub fn proxy_height(info: &MediaInfo) -> u32 {
    (info.height / 2 / 2 * 2).max(2)
}

#[derive(Debug, Default)]
pub struct ProbeProxy;

#[async_trait]
impl IndexStage for ProbeProxy {
    fn id(&self) -> StageId {
        StageId::ProbeProxy
    }

    fn models(&self) -> &[&'static str] {
        &[]
    }

    fn is_done(&self, ctx: &StageContext) -> bool {
        Store::open(&ctx.index_dir).is_ok_and(|s| s.is_done(StageId::ProbeProxy))
    }

    async fn run(&self, ctx: &StageContext, progress: &dyn ProgressSink) -> Result<(), IndexError> {
        let media = |e: ff::MediaError| IndexError::Media(e.to_string());
        let mut st = store(ctx)?;
        let info = ff::probe(&ctx.media_path).map_err(media)?;
        progress.progress(StageId::ProbeProxy, 5.0);
        let proxy = st.file(PROXY);
        let tmp = st.file("proxy.part.mp4");
        ff::make_proxy(&ctx.media_path, &tmp, proxy_height(&info)).map_err(media)?;
        std::fs::rename(&tmp, &proxy).map_err(|e| IndexError::Storage(e.to_string()))?;
        check(progress)?;
        progress.progress(StageId::ProbeProxy, 70.0);
        let stereo = ff::read_audio(&ctx.media_path).map_err(media)?;
        write_atomic(&st.file(AUDIO48), &f32_bytes(&stereo.s))?;
        let mono16 = decimate(&downmix(&stereo.s), 3);
        write_atomic(&st.file(AUDIO16), &f32_bytes(&mono16))?;
        let pinfo = ff::probe(&proxy).map_err(media)?;
        progress.progress(StageId::ProbeProxy, 95.0);
        st.commit_stage(StageId::ProbeProxy, |tx| {
            let j = |v: &MediaInfo| serde_json::to_string(v).map_err(|e| IndexError::Storage(e.to_string()));
            Store::set_meta(tx, "media_info", &j(&info)?)?;
            Store::set_meta(tx, "proxy_info", &j(&pinfo)?)?;
            Store::set_meta(tx, "media_hash", ctx.media_hash.as_str())?;
            Store::set_meta(tx, "audio_seconds", &format!("{:.6}", mono16.len() as f64 / 16_000.0))
        })
    }
}

/// The 16 kHz mono audio stage 1 wrote.
pub fn audio16(st: &Store) -> Result<Vec<f32>, IndexError> {
    let b = std::fs::read(st.file(AUDIO16)).map_err(|e| IndexError::Storage(e.to_string()))?;
    Ok(crate::store::bytes_f32(&b))
}

/// The source media info stage 1 recorded.
pub fn media_info(st: &Store) -> Result<MediaInfo, IndexError> {
    st.meta_json("media_info")?.ok_or_else(|| IndexError::Storage("stage 1 has not run".into()))
}
