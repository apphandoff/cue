//! ONNX Runtime sessions (00: one runtime for every local model): DirectML on Windows, the CPU
//! provider as the transparent fallback (`CUE_ORT_EP=cpu` forces it, 02 §2: no GPU, ~4× the
//! time). Sessions load lazily per stage and drop when the stage ends (01 §13 ONNX class).

use std::path::Path;
use std::sync::OnceLock;

use cue_contracts::traits::IndexError;
use ort::environment::Environment;
use ort::session::Session;
use ort::session::builder::GraphOptimizationLevel;
use ort::value::Tensor;

/// Set once DirectML reports the device removed or hung (DXGI_ERROR_DEVICE_REMOVED/HUNG/RESET):
/// every later session in this process goes to the CPU instead of failing on a dead device.
static DEVICE_LOST: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) fn inf(e: impl std::fmt::Display) -> IndexError {
    let msg = e.to_string();
    if ["887A0005", "887A0006", "887A0007"].iter().any(|c| msg.contains(c)) {
        DEVICE_LOST.store(true, std::sync::atomic::Ordering::Relaxed);
    }
    IndexError::Inference(msg)
}

/// Where a session runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ep {
    /// DirectML on the high-performance adapter when available, else the CPU.
    Gpu,
    /// The CPU provider (small autoregressive models: per-token latency beats upload cost).
    Cpu,
}

/// Whether GPU sessions use DirectML.
#[must_use]
pub fn gpu() -> bool {
    cfg!(windows)
        && std::env::var("CUE_ORT_EP").map_or(true, |v| v != "cpu")
        && !DEVICE_LOST.load(std::sync::atomic::Ordering::Relaxed)
}

fn env() -> Result<&'static Environment, IndexError> {
    static ENV: OnceLock<Result<Environment, String>> = OnceLock::new();
    ENV.get_or_init(|| ort::init().with_name("cue-index").with_telemetry(false).build().map_err(|e| e.to_string()))
        .as_ref()
        .map_err(|e| IndexError::Inference(format!("onnx runtime: {e}")))
}

fn cpu_threads() -> usize {
    std::thread::available_parallelism().map_or(4, std::num::NonZero::get)
}

/// Load a model on `ep`. A GPU session that cannot be created (no DirectML device, not enough
/// video memory for the weights) falls back to the CPU, reported in the second value.
pub fn session(path: &Path, ep: Ep) -> Result<(Session, bool), IndexError> {
    let named = |e: ort::Error| IndexError::Inference(format!("{}: {e}", path.display()));
    if ep == Ep::Gpu && gpu() {
        let built = (|| -> Result<Session, ort::Error> {
            Session::builder(env().map_err(|e| ort::Error::new(e.to_string()))?)?
                .with_optimization_level(GraphOptimizationLevel::Level3)?
                .with_memory_pattern(false)?
                .with_parallel_execution(false)?
                .with_execution_providers([ort::ep::DirectML::default()
                    .with_performance_preference(ort::ep::directml::PerformancePreference::HighPerformance)
                    .build()
                    .error_on_failure()])?
                .commit_from_file(path)
        })();
        match built {
            Ok(s) => return Ok((s, true)),
            Err(e) => eprintln!("cue-index: DirectML session for {} failed ({e}); using the CPU", path.display()),
        }
    }
    let s = Session::builder(env()?)
        .map_err(named)?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|e| named(e.into()))?
        .with_intra_threads(cpu_threads())
        .map_err(|e| named(e.into()))?
        .commit_from_file(path)
        .map_err(named)?;
    Ok((s, false))
}

/// An f32 tensor from a shape and data.
pub fn tensor_f32(shape: &[usize], data: Vec<f32>) -> Result<Tensor<f32>, IndexError> {
    Tensor::from_array((shape.iter().map(|d| *d as i64).collect::<Vec<i64>>(), data)).map_err(inf)
}

/// An i64 tensor from a shape and data.
pub fn tensor_i64(shape: &[usize], data: Vec<i64>) -> Result<Tensor<i64>, IndexError> {
    Tensor::from_array((shape.iter().map(|d| *d as i64).collect::<Vec<i64>>(), data)).map_err(inf)
}

/// A bool tensor.
pub fn tensor_bool(shape: &[usize], data: Vec<bool>) -> Result<Tensor<bool>, IndexError> {
    Tensor::from_array((shape.iter().map(|d| *d as i64).collect::<Vec<i64>>(), data)).map_err(inf)
}

/// Extract an f32 output as (shape, data).
pub fn out_f32(outs: &ort::session::SessionOutputs<'_>, name: &str) -> Result<(Vec<usize>, Vec<f32>), IndexError> {
    let v = outs.get(name).ok_or_else(|| IndexError::Inference(format!("no output {name}")))?;
    let (shape, data) = v.try_extract_tensor::<f32>().map_err(inf)?;
    Ok((shape.iter().map(|d| (*d).max(0) as usize).collect(), data.to_vec()))
}
