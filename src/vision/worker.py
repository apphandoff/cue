"""Private subprocess. Receives a single manifest on stdin, emits NDJSON progress."""
import json
import sys
import cv2 as cv
from common import Job, VisionFailure, emit


def run():
    cv.setNumThreads(2)
    cv.setRNGSeed(16491)
    job = Job(json.load(sys.stdin))
    kind = job.request["kind"]
    if kind in ("track_point","track_surface"):
        from patch import prepare
    elif kind in ("solve_camera","reconstruct"):
        from depth import prepare
    elif kind == "isolate_subject":
        from matte import prepare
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
