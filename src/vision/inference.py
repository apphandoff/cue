"""FP32 ONNX sessions for the pinned vision models."""
import onnxruntime as ort
from onnxruntime.capi.onnxruntime_pybind11_state import Fail, EPFail, RuntimeException
from concurrent.futures import ThreadPoolExecutor

# The DirectML command recorder must not cross thread boundaries.
gpu_queue = ThreadPoolExecutor(1)


def session_for(job, path, dimensions=(), specialize=None):
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1 if job.request.get("directml") else 0
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    for name, size in dimensions:
        options.add_free_dimension_override_by_name(name, size)
    gpu = "DmlExecutionProvider"
    session = None
    if job.request.get("directml") and gpu in ort.get_available_providers():
        options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_EXTENDED
        options.enable_mem_pattern = False
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        settings = {"device_filter": "gpu", "performance_preference": "high_performance"}
        model = specialize() if specialize else path
        try:
            session = gpu_queue.submit(ort.InferenceSession, model, options,
                                       providers=[(gpu, settings)], enable_fallback=False).result()
        except (RuntimeError, ValueError, Fail, EPFail, RuntimeException) as error:
            job.provenance["providerFallback"] = str(error)
    if session is None or session.get_providers()[0] != gpu:
        if job.request.get("directml"):
            job.provenance.setdefault("providerFallback", "DirectML unavailable")
        options.intra_op_num_threads = 0
        session = ort.InferenceSession(path, options, providers=["CPUExecutionProvider"])
    session.disable_fallback()
    job.provenance.update(device=session.get_providers()[0], precision="float32")
    return session
