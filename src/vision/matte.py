"""Recurrent FP32 human alpha on an upright working grid."""
import cv2 as cv
import numpy as np
import onnxruntime as ort

from common import VisionFailure


def prepare(job):
    source = job.source
    grid = source.grid(longest=640)
    ratio = min(1., 352 / max(grid))
    options = ort.SessionOptions()
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    session = ort.InferenceSession(job.models["rvm"], options, providers=["CPUExecutionProvider"])
    job.provenance.update(grid=grid, downsampleRatio=ratio, seed=job.request.get("seed"))
    seed = job.request.get("seed")
    # Start at the pinned presentation. Reverse prediction needs its own history.
    completed = 0
    for end in [job.last] + ([job.first] if job.ref > job.first else []):
        state = [np.zeros((1,1,1,1), np.float32) for _ in range(4)]
        previous = None
        for i, frame in source.walk(job.ref, end, lambda f: source.image(f, grid)):
            inputs = {f"r{k+1}i": r for k,r in enumerate(state)}
            inputs.update(src=np.ascontiguousarray(frame.transpose(2,0,1)[None], np.float32)/255,
                          downsample_ratio=np.float32([ratio]))
            alpha, *state = session.run(["pha","r1o","r2o","r3o","r4o"], inputs)
            alpha = np.clip(alpha[0,0], 0, 1)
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
