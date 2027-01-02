"""Shared identity, exact presentation lookup, decode, orientation and evidence IO."""
from fractions import Fraction
from threading import Lock, Condition
import hashlib
import json
from pathlib import Path
import zlib

import av
import cv2 as cv
import numpy as np


class VisionFailure(Exception):
    def __init__(self, code, message, observed=None, repair=None):
        super().__init__(message)
        self.info = {"error": code, "message": message, "observed": observed, "repair": repair}


def serial(value):
    if isinstance(value, np.ndarray):
        return value.tolist()
    if isinstance(value, np.generic):
        return value.item()
    raise TypeError(f"Invalid wire type {type(value)}")


output = Lock()


def emit(**message):
    with output:
        print(json.dumps(message, default=serial, allow_nan=False), flush=True)


class Job:
    def __init__(self, args, source=None):
        self.request = args["request"]
        self.key = args["key"]
        self.temp = Path(args["temp"])
        self.models = {name: str(Path(args["modelDir"]) / m["name"]) for name, m in args["models"].items()}
        self.source = source or Source(self.request)
        self.source.validate(self.request)
        self.subject = None
        self.condition = Condition()
        self.done = False
        self.recent = {}
        self.writer = None
        self.subject_readers = 0
        self.pending = []
        self.samples = self.request["samples"]
        self.ref = self.source.index[self.request["ref"]]
        self.first = min(self.samples[0]["displayID"], self.ref)
        self.last = max(self.samples[-1]["displayID"], self.ref)
        self.count = self.last - self.first + 1
        self.wanted = {s["displayID"] for s in self.samples}
        self.result = {}
        self.provenance = {"frame": self.source.metadata,"device":"cpu",
                           "precision":"float32" if self.request["kind"]=="isolate_subject"
                                       else "float32 inference, float64 geometry"}

    def progress(self, stage, completed, total=None):
        if stage == "matte":
            with self.condition:
                self.condition.notify_all()
        emit(stage=stage, completed=completed, total=total if total is not None else self.count)

    def finish(self, method, *, confidence_source, **extra):
        for pending in self.pending:
            pending.result()
        samples = []
        spans = []
        for stamp in self.samples:
            i = stamp["displayID"]
            if i not in self.result:
                raise VisionFailure("evidence_missing", "No result for requested presentation", stamp)
            sample = {**stamp, **self.result[i]}
            samples.append(sample)
            if not sample["visible"]:
                sample["confidence"] = 0.
                continue
            # Only the provider knows what it measured. Never derive a score
            # from generic support fields or accept one from a request stamp.
            confidence = self.result[i].get("confidence")
            if (isinstance(confidence, bool) or
                    not isinstance(confidence, (float, int, np.floating, np.integer)) or
                    not 0. < confidence <= 1.):
                raise VisionFailure("evidence_invalid", "Visible sample lacks valid provider confidence",
                                    dict(method=method,displayID=i,pts=stamp["pts"]))
            if spans and spans[-1]["display"][1]==i:
                spans[-1]["display"][1] = i+1
                spans[-1]["pts"][1] = self.source.end_pts(i)
            else:
                spans.append(dict(display=[i,i+1],pts=[stamp["pts"],self.source.end_pts(i)]))
        self.provenance["validIntervals"] = spans
        self.provenance["confidenceSource"] = confidence_source
        data = dict(method=method, size=self.source.size, samples=samples,
                    provenance=self.provenance, **extra)
        (self.temp / "result.json").write_text(json.dumps(data, default=serial, allow_nan=False), "utf8")

    def write_plane(self, i, data, kind):
        is_depth = kind == "z"
        arr = np.ascontiguousarray(data, dtype="<f4" if is_depth else np.uint8)
        name = f"{i}-{kind}.z"
        plane = dict(path=f"{self.key}/{name}", width=arr.shape[1], height=arr.shape[0],
                     channels=1, dtype="f32" if is_depth else "u8", compression="zlib")

        def store():
            payload = zlib.compress(memoryview(arr), 1)
            (self.temp / name).write_bytes(payload)
            plane["digest"] = hashlib.sha256(payload).hexdigest()

        if self.writer:
            if len(self.pending) >= 4:
                self.pending.pop(0).result()
            self.pending.append(self.writer.submit(store))
        else:
            store()
        if self.subject_readers and not is_depth:
            # Retain at least the entire pending window. An older plane
            # cannot leave RAM until its compressed file is complete.
            with self.condition:
                self.recent[i] = arr
                if len(self.recent) > 12:
                    del self.recent[next(iter(self.recent))]
        return plane


class Source:
    """Analysis indexed by nondiscarded PTS. Decode all decoder prerequisites,
    including samples before a window. Never pair by frame number alone."""
    def __init__(self, req, clock=None):
        source = req["source"]
        self.path = source["path"]
        self.stream = source["stream"]
        self.tb = Fraction(*source["timeBase"])
        self.rotation = int(source["rotation"] // 90) % 4
        self.coded = (source["width"], source["height"])
        self.size = self.coded[::-1] if self.rotation % 2 else self.coded
        self.color = source.get("color", {})
        container = av.open(self.path)
        try:
            s = next((v for v in container.streams.video if v.index == self.stream), None)
            if not s or s.time_base != self.tb or (s.width, s.height) != self.coded:
                raise VisionFailure("source_changed", "Stream geometry or time base changed")
            # Editor requests already have a digest-bound presentation
            # index. Only standalone vision callers need a demux pass.
            if clock:
                self.pts, self.end = clock["pts"], clock["end"]
            else:
                durations = {}
                pts = []
                for packet in container.demux(s):
                    if packet.pts is not None and not packet.is_discard:
                        pts.append(packet.pts)
                        durations[packet.pts] = packet.duration
                self.pts = sorted(pts)
                if not self.pts:
                    raise VisionFailure("source_empty", "No displayed source presentations")
                last = self.pts[-1]
                duration = durations[last]
                self.end = last+duration if duration and duration>0 else None
                if not self.end and s.duration and s.start_time is not None and s.start_time+s.duration>last:
                    self.end = s.start_time+s.duration
            self.index = {t: i for i, t in enumerate(self.pts)}
            if len(self.pts) != len(self.index):
                raise VisionFailure("timing_ambiguous", "Repeated PTS require explicit decoder presentation order")
            self.metadata = {"codec": s.codec_context.name, "format": s.format.name, "coded": self.coded,
                             "upright": self.size, "rotation": source["rotation"], "color": self.color,
                             "displayCount": len(self.pts), "pixelCenters": "half", "lensMap": "as-captured"}

            # Shallow source copies for concurrent consumers share one pop.
            # The first walk can rewind this stream instead of probing again.
            self._indexed = [container]
            self.rewind = not clock
        except Exception:
            container.close()
            raise

    def validate(self, req):
        self.reformat = av.video.reformatter.VideoReformatter()
        self.inbox = None
        for p in req["samples"]:
            if self.index.get(p["pts"]) != p["displayID"]:
                raise VisionFailure("presentation_mismatch", "Requested display ID disagrees with source PTS", p)
        if req["ref"] not in self.index:
            raise VisionFailure("reference_missing", "Reference is not a presented PTS", req["ref"])

    def seconds(self, i):
        return float(self.pts[i] * self.tb)

    def end_pts(self,i):
        if i+1 < len(self.pts):
            return self.pts[i+1]
        if self.end is None:
            raise VisionFailure("timing_ambiguous","Source last presentation has no measured duration",self.pts[i])
        return self.end

    def _decode(self, start, end):
        try:
            opened = self._indexed.pop()
        except IndexError:
            opened = None
        with opened or av.open(self.path) as container:
            s = next(v for v in container.streams.video if v.index == self.stream)
            s.thread_type = "AUTO"
            if start or (opened is not None and self.rewind):
                container.seek(self.pts[start], stream=s, backward=True)
            i = start
            for frame in container.decode(s):
                if frame.pts is None or frame.pts not in self.index or frame.pts < self.pts[start]:
                    continue
                if frame.pts != self.pts[i] or frame.time_base != self.tb:
                    raise VisionFailure("decode_gap", "Decoded frame differs from required PTS",
                                        {"expected": self.pts[i], "actual": frame.pts})
                if frame.rotation % 360 != 90*self.rotation or (frame.width, frame.height) != self.coded:
                    raise VisionFailure("geometry_changed", "Source orientation or dimensions changed")
                yield i, frame
                i += 1
                if i > end:
                    return
            raise VisionFailure("decode_gap", "Source ended before requested presentation", self.pts[i])

    def walk(self, start, end, convert=None, block=24):
        """Inclusive display-ID interval in either direction. Bound reverse buffers."""
        convert = convert or (lambda frame: frame)
        if self.inbox is not None:
            for i in range(start,end+1):
                frame = self.inbox.get()
                if isinstance(frame, Exception):
                    raise frame
                if frame.pts != self.pts[i]:
                    raise VisionFailure("decode_gap", "Unexpected shared presentation", frame.pts)
                yield i, convert(frame)
        elif start <= end:
            for i, frame in self._decode(start, end):
                yield i, convert(frame)
        else:
            for high in range(start, end-1, -block):
                group = [(i, convert(f)) for i, f in self._decode(max(end, high-block+1), high)]
                yield from reversed(group)
                group.clear()

    def grid(self, short=1080, longest=None):
        w, h = self.size
        k = min(1, short / min(w, h)) if longest is None else min(1, longest / max(w, h))
        return (round(w*k), round(h*k))

    def image(self, frame, grid=None, gray=False):
        grid = grid or self.size
        w, h = grid[::-1] if self.rotation % 2 else grid
        if gray:
            plane = self._plane(frame, 0)
            if plane.dtype != np.uint8:
                plane = (plane >> (frame.format.components[0].bits - 8)).astype(np.uint8)
            array = cv.resize(plane, (w,h), interpolation=cv.INTER_AREA) if (w,h) != self.coded else plane
        else:
            array = self.reformat.reformat(frame, width=w, height=h, format="rgb24",
                                   src_colorspace=frame.colorspace).to_ndarray()
        return np.ascontiguousarray(np.rot90(array, self.rotation))

    @staticmethod
    def _plane(frame, idx):
        p = frame.planes[idx]
        bits = frame.format.components[idx].bits
        dtype = np.dtype("<u2" if bits > 8 else "u1")
        return np.frombuffer(p, dtype).reshape(p.height, p.line_size//dtype.itemsize)[:, :p.width]
