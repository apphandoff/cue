//! The eight index stages (02 §2), each an [`IndexStage`](cue_contracts::traits::IndexStage).

use cue_contracts::index::StageId;
use cue_contracts::traits::{IndexError, ProgressSink, StageContext};

use crate::models::{ModelError, ModelStore};
use crate::store::Store;

pub mod align;
pub mod asr;
pub mod beats;
pub mod eyes;
pub mod person;
pub mod probe;
pub mod prosody;
pub mod shots;

/// Map a model failure to the stage outcome: offline defers, anything else fails.
pub(crate) fn model_err(e: ModelError) -> IndexError {
    match e {
        ModelError::Offline(id) => IndexError::Deferred(id),
        other => IndexError::Inference(other.to_string()),
    }
}

/// Open the media's store.
pub(crate) fn store(ctx: &StageContext) -> Result<Store, IndexError> {
    Store::open(&ctx.index_dir)
}

/// Fetch every model a stage needs, reporting download progress as the first 10 % of the stage.
pub(crate) fn fetch(
    models: &ModelStore,
    ids: &[&str],
    stage: StageId,
    progress: &dyn ProgressSink,
) -> Result<(), IndexError> {
    let total: u64 = ids.iter().filter_map(|id| models.model(id).ok()).map(|m| m.bytes).sum::<u64>().max(1);
    let mut before = 0u64;
    for id in ids {
        let mut cb = |done: u64, _all: u64| progress.progress(stage, 10.0 * (before + done) as f64 / total as f64);
        models.ensure(id, &mut cb).map_err(model_err)?;
        before += models.model(id).map_or(0, |m| m.bytes);
        if !progress.keep_going() {
            return Err(IndexError::Cancelled);
        }
    }
    Ok(())
}

/// Bail out between batches when the job was cancelled.
pub(crate) fn check(progress: &dyn ProgressSink) -> Result<(), IndexError> {
    if progress.keep_going() { Ok(()) } else { Err(IndexError::Cancelled) }
}
