"""Private subprocess. One self-contained batch per line, NDJSON progress."""
from concurrent.futures import ThreadPoolExecutor
from copy import copy
from pathlib import Path
from queue import Queue, Full
import json
import sys
import zlib

import cv2 as cv
import numpy as np
from common import Job, Source, VisionFailure, emit


def prepare_job(job):
    cv.setRNGSeed(16491)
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


class Subject:
    """Read the latest covering matte, including a concurrently running RVM job."""
    def __init__(self, keys, jobs, folder):
        self.folder = folder
        self.result, self.producers = {}, {}
        for key in keys:
            if key in jobs:
                job = jobs[key]
                job.subject_readers += 1
                for i in job.wanted:
                    self.producers[i] = job
            else:
                data = json.loads((folder/key/"manifest.json").read_bytes())
                for sample in data["samples"]:
                    i = sample["displayID"]
                    self.result[i] = sample
                    self.producers.pop(i, None)

    def alpha(self, i):
        job = self.producers.get(i)
        if job:
            with job.condition:
                job.condition.wait_for(lambda: i in job.result or job.done)
                self.result[i] = job.result.get(i)
                recent = job.recent.get(i)
            if recent is not None:
                return recent.astype(np.float32)/255
        sample = self.result.get(i)
        if not sample or not sample.get("visible"):
            raise VisionFailure("matte_gap", "No subject matte at depth presentation", i)
        plane = sample["planes"]["matte"]
        file = job.temp / Path(plane["path"]).name if job else self.folder / plane["path"]
        raw = np.frombuffer(zlib.decompress(file.read_bytes()), np.uint8)
        return raw.reshape(plane["height"], plane["width"]).astype(np.float32)/255


def process(job):
    try:
        prepare_job(job)
    finally:
        with job.condition:
            job.done = True
            job.condition.notify_all()


def dispatch(batch, source):
    # Only broadcast identical forward walks. Reference-side reverse passes
    # retain their own bounded seek buffers and recurrent state.
    groups = {}
    for job in batch:
        if job.first == job.ref == job.samples[0]["displayID"]:
            groups.setdefault((job.ref, job.last), []).append(job)
    # Overlap a plane's local registration and window writes with decode
    # even when it is the only consumer of a 4K source.
    for group in groups.values():
        if len(group) > 1 or group[0].request.get("transport"):
            for job in group:
                job.source.inbox = Queue(5)

    def send(jobs, item):
        for job in jobs:
            while not job.done:
                try:
                    job.source.inbox.put(item, timeout=.1)
                    break
                except Full:
                    continue

    def broadcast(start, end, group):
        try:
            for _, frame in source._decode(start, end):
                if all(j.done for j in group):
                    break
                send(group, frame)
        except Exception as exc:
            send(group, exc)

    with ThreadPoolExecutor(len(batch)+len(groups)) as pool:
        work = [pool.submit(process, j) for j in batch]
        for (start, end), group in groups.items():
            if group[0].source.inbox is not None:
                work.append(pool.submit(broadcast, start, end, group))
        for result in work:
            result.result()


def run(payload):
    if len(payload["jobs"]) > 1:
        # Parallelize across consumers instead of scheduling nested pools
        # for every small image operation.
        cv.setNumThreads(1)
    # A bounded cohort keeps model memory independent of the number of edits.
    with ThreadPoolExecutor(2) as writer:
        args = payload["jobs"]
        producers = {}
        for offset in range(0, len(args), 4):
            jobs, sources = {}, {}
            for entry in args[offset:offset+4]:
                req = entry["request"]
                source = req["source"]
                key = (source["digest"], source["stream"])
                if key not in sources:
                    clock = payload.get("clocks", {}).get(f"{key[0]}/{key[1]}")
                    sources[key] = Source(req,clock)
                job = Job(dict(entry,modelDir=payload["modelDir"]), copy(sources[key]))
                job.writer = writer
                if entry["subjects"]:
                    job.subject = Subject(entry["subjects"], producers, Path(payload["dir"]))
                jobs[job.key] = job
                if req["kind"] == "isolate_subject":
                    producers[job.key] = job
            for key, source in sources.items():
                group = [j for j in jobs.values() if (j.request["source"]["digest"],j.source.stream)==key]
                dispatch(group, source)
                for job in group:
                    job.recent.clear()


if __name__ == "__main__":
    try:
        threads = cv.getNumThreads()
        for line in sys.stdin:
            run(json.loads(line))
            cv.setNumThreads(threads)
            emit(done=True)
    except VisionFailure as exc:
        emit(**exc.info)
        sys.exit(3)
    except ImportError as exc:
        emit(error="vision_runtime_missing",message="Unable to load a required vision runtime",observed=str(exc))
        sys.exit(3)
