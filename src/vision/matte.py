"""Recurrent FP32 human alpha on an upright working grid."""
import cv2 as cv
import numpy as np

from common import VisionFailure
from inference import gpu_queue, session_for


def fixed_model(path, grid, ratio):
    """Specialize the pinned FP32 RVM export for DirectML without rewriting weights.

    Its shape symbols are shared across unrelated recurrent scales, so symbolic
    dimension overrides alone would assign each state the full input size.
    """
    # Only the protobuf schema is needed for this self-contained model.
    # Importing the ONNX graph tools also initializes unrelated numeric
    # extensions, blocking the concurrent tracker on the import lock.
    from importlib.util import find_spec, module_from_spec
    from importlib.machinery import PathFinder
    from pathlib import Path

    schema = PathFinder.find_spec("onnx_ml_pb2", find_spec("onnx").submodule_search_locations)
    if schema is None:
        import onnx
    else:
        onnx = module_from_spec(schema)
        schema.loader.exec_module(onnx)
    model = onnx.ModelProto.FromString(Path(path).read_bytes())
    w, h = grid
    shapes = {"src": (1,3,h,w), "fgr": (1,3,h,w), "pha": (1,1,h,w)}
    # Resize floors the scaled dimensions; each stride-2 layer then rounds up.
    h,w = (np.float32([h,w]) * np.float32(ratio)).astype(int)
    for k,c in enumerate([16,20,40,64],1):
        h,w = (h+1)//2, (w+1)//2
        shapes[f"r{k}i"] = shapes[f"r{k}o"] = (1,c,h,w)
    graph = model.graph
    for port in [*graph.input, *graph.output]:
        if port.name == "downsample_ratio":
            graph.input.remove(port)
            graph.initializer.add(name=port.name, dims=[1], data_type=onnx.TensorProto.FLOAT,
                                  raw_data=np.asarray([ratio], dtype="<f4").tobytes())
        else:
            for dim,size in zip(port.type.tensor_type.shape.dim, shapes[port.name]):
                dim.dim_value = int(size)
    return model.SerializeToString()


def prepare(job):
    source = job.source
    grid = source.grid(longest=640)
    ratio = min(1., 352 / max(grid))
    path = job.models["rvm"]
    session = session_for(job, path, specialize=lambda:fixed_model(path, grid, ratio))
    gpu = session.get_providers()[0] == "DmlExecutionProvider"
    sizes = {port.name:port.shape for port in session.get_inputs()}
    job.provenance.update(grid=grid, downsampleRatio=ratio, seed=job.request.get("seed"))
    seed = job.request.get("seed")
    # Start at the pinned presentation. Reverse prediction needs its own history.
    completed = 0
    for end in [job.last] + ([job.first] if job.ref > job.first else []):
        state = [np.zeros(sizes[f"r{k}i"] if gpu else (1,1,1,1), np.float32) for k in range(1,5)]
        previous = None
        for i, frame in source.walk(job.ref, end, lambda f: source.image(f, grid)):
            inputs = {f"r{k}i": r for k,r in enumerate(state,1)}
            inputs["src"] = cv.dnn.blobFromImage(frame, 1/255)
            if not gpu:
                inputs["downsample_ratio"] = np.float32([ratio])
            out,*state = gpu_queue.submit(session.run, ["pha","r1o","r2o","r3o","r4o"], inputs).result()
            alpha = np.clip(out[0,0], 0, 1)
            if seed is not None:
                # RVM covers all people. Follow the selected connected silhouette
                # by overlap, keeping the entire soft fringe of that component.
                count, labels = cv.connectedComponents(np.uint8(alpha > .01))
                if previous is None:
                    x,y = np.minimum(np.array(seed)*grid, np.array(grid)-1).astype(int)
                    label = labels[y,x]
                    if not label:
                        raise VisionFailure("subject_lost", "Place the seed inside a visible person.", seed)
                else:
                    overlap = np.bincount(labels[previous], minlength=count)
                    overlap[0] = 0
                    label = overlap.argmax()
                if not label:
                    raise VisionFailure("subject_lost", "Selected person left the matte.", source.pts[i])
                alpha[labels != label] = 0
                previous = alpha >= .5
            if i in job.result:
                continue
            core = np.uint8(alpha >= .5)
            x,y,w,h = cv.boundingRect(core)
            if not w or not h:
                raise VisionFailure("subject_lost", "No visible person in the matte.", source.pts[i])
            if i in job.wanted:
                box = np.array([x,y,w,h]) * np.tile(np.array(source.size)/grid, 2)
                plane = job.write_plane(i, np.rint(alpha*255), "alpha")
                job.result[i] = dict(visible=True, planes=dict(matte=plane), core=box,
                                     confidence=cv.mean(alpha, mask=core)[0])
            completed += 1
            job.progress("matte",completed)
    job.finish("rvm", confidence_source="Mean alpha inside the half-opacity silhouette",
               limitations=["Connected people share one silhouette."])
