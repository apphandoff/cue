"""Private subprocess. Receives a single manifest on stdin, emits NDJSON progress."""
import json
import sys
import cv2 as cv
from common import Job, VisionFailure, emit


def run():
    cv.setRNGSeed(16491)
    job = Job(json.load(sys.stdin))
    kind = job.request["kind"]
    if kind in ("track_point","track_surface"):
        from patch import prepare
    elif kind == "isolate_subject":
        from matte import prepare
    elif kind == "reconstruct":
        from depth import prepare
    elif kind == "track_person":
        from person import prepare
    else:
        raise VisionFailure("vision_unsupported", "Unsupported vision request", kind)
    prepare(job)


if __name__ == "__main__":
    try:
        run()
    except VisionFailure as exc:
        emit(**exc.info)
        sys.exit(3)
    except ImportError as exc:
        emit(error="vision_runtime_missing",message="Unable to load a required vision runtime",observed=str(exc))
        sys.exit(3)
