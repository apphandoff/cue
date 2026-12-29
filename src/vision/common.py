"""Shared identity, exact presentation lookup, decode, orientation and evidence IO."""
from fractions import Fraction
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


def emit(**message):
    print(json.dumps(message, default=serial, allow_nan=False), flush=True)


class Job:
    def __init__(self, args):
        self.request = args["request"]
        self.key = args["key"]
        self.temp = Path(args["temp"])
        self.root = Path(args["dir"])
        self.models = {name: str(Path(args["modelDir"]) / m["name"]) for name, m in args["models"].items()}
        self.model_hashes = {name: m["sha256"] for name,m in args["models"].items()}
        self.source = Source(self.request)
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
        emit(stage=stage, completed=completed, total=total if total is not None else self.count)

    def finish(self, method, **extra):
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
            if "confidence" not in sample:
                evidence = sample.get("support",{})
                if "visibility" in evidence:
                    sample["confidence"] = float(np.clip(np.min(evidence["visibility"]),0.,1.))
                elif "medianError" in evidence:
                    error = evidence.get("heldOutError",evidence["medianError"])
                    sample["confidence"] = float(1./(1.+(error/2.)**2))
            if spans and spans[-1]["display"][1]==i:
                spans[-1]["display"][1] = i+1
                spans[-1]["pts"][1] = self.source.end_pts(i)
            else:
                spans.append(dict(display=[i,i+1],pts=[stamp["pts"],self.source.end_pts(i)]))
        self.provenance["validIntervals"] = spans
        self.provenance["confidenceSource"] = {
            "isolate_subject":"native separation and temporal agreement",
            "track_person":"minimum visibility of the requested landmarks",
        }.get(self.request["kind"],"1 / (1 + (independent reprojection error at 1080 / 2)^2)")
        data = dict(method=method, size=self.source.size, samples=samples,
                    provenance=self.provenance, **extra)
        (self.temp / "result.json").write_text(json.dumps(data, default=serial, allow_nan=False), "utf8")

    def write_plane(self, slot, i, data, dtype="f16"):
        arr = np.ascontiguousarray(data, dtype={"f16": "<f2", "f32": "<f4", "u8": "u1"}[dtype])
        if not np.isfinite(arr).all():
            raise VisionFailure("plane_invalid", "Nonfinite evidence", {"slot": slot, "sample": i})
        name = f"{i}-{slot}.z"
        payload = zlib.compress(memoryview(arr), 3)
        (self.temp / name).write_bytes(payload)
        return dict(path=f"{self.key}/{name}", width=arr.shape[1], height=arr.shape[0],
                    channels=arr.shape[2] if arr.ndim == 3 else 1, dtype=dtype,
                    compression="zlib", digest=hashlib.sha256(payload).hexdigest())

    def read_plane(self, plane):
        file = (self.root / plane["path"]).resolve()
        if not file.is_relative_to(self.root.resolve()):
            raise VisionFailure("evidence_invalid", "Invalid plane path")
        data = file.read_bytes()
        if hashlib.sha256(data).hexdigest() != plane["digest"]:
            raise VisionFailure("evidence_stale", "Input evidence changed", plane["path"])
        dtype = {"f16": "<f2", "f32": "<f4", "u8": "u1"}[plane["dtype"]]
        arr = np.frombuffer(zlib.decompress(data), dtype=dtype)
        return arr.reshape(plane["height"], plane["width"], plane["channels"])


class Source:
    """Analysis indexed by nondiscarded PTS. Decode all decoder prerequisites,
    including samples before a window. Never pair by frame number alone."""
    def __init__(self, req):
        source = req["source"]
        self.path = source["path"]
        self.stream = source["stream"]
        self.tb = Fraction(*source["timeBase"])
        self.rotation = int(source["rotation"] // 90) % 4
        self.coded = (source["width"], source["height"])
        self.size = self.coded[::-1] if self.rotation % 2 else self.coded
        self.color = source.get("color", {})
        with av.open(self.path) as container:
            s = next((v for v in container.streams.video if v.index == self.stream), None)
            if not s or s.time_base != self.tb or (s.width, s.height) != self.coded:
                raise VisionFailure("source_changed", "Stream geometry or time base changed")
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
            for p in req["samples"]:
                if self.index.get(p["pts"]) != p["displayID"]:
                    raise VisionFailure("presentation_mismatch", "Requested display ID disagrees with source PTS", p)
            if req["ref"] not in self.index:
                raise VisionFailure("reference_missing", "Reference is not a presented PTS", req["ref"])
            self.metadata = {"codec": s.codec_context.name, "format": s.format.name, "coded": self.coded,
                             "upright": self.size, "rotation": source["rotation"], "color": self.color,
                             "displayCount": len(pts), "pixelCenters": "half", "lensMap": "as-captured"}

    def seconds(self, i):
        return float(self.pts[i] * self.tb)

    def end_pts(self,i):
        if i+1 < len(self.pts):
            return self.pts[i+1]
        if self.end is None:
            raise VisionFailure("timing_ambiguous","Source last presentation has no measured duration",self.pts[i])
        return self.end

    def _decode(self, start, end):
        with av.open(self.path) as container:
            s = next(v for v in container.streams.video if v.index == self.stream)
            s.thread_count = 2
            if start:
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
        if start <= end:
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
        """Resize for inference only. Source-space color recovery uses linear_at."""
        grid = grid or self.size
        w, h = grid[::-1] if self.rotation % 2 else grid
        if gray:
            plane = self._plane(frame, 0)
            if plane.dtype != np.uint8:
                plane = (plane >> (frame.format.components[0].bits - 8)).astype(np.uint8)
            array = cv.resize(plane, (w,h), interpolation=cv.INTER_AREA) if (w,h) != self.coded else plane
        else:
            array = frame.reformat(width=w, height=h, format="rgb24",
                                   src_colorspace=frame.colorspace, threads=2).to_ndarray()
        return np.ascontiguousarray(np.rot90(array, self.rotation))

    @staticmethod
    def _plane(frame, idx):
        p = frame.planes[idx]
        bits = frame.format.components[idx].bits
        dtype = np.dtype("<u2" if bits > 8 else "u1")
        return np.frombuffer(p, dtype).reshape(p.height, p.line_size//dtype.itemsize)[:, :p.width]

    def linear_at(self, frame, x, y):
        """Sample native integer pixel centers in linear Rec.709. Interpolate the
        actual subsampled planes at their recorded chroma siting before EOTF."""
        if frame.format.name not in ("yuv420p", "yuv422p", "yuv420p10le", "yuv422p10le", "yuv444p", "yuv444p10le"):
            raise VisionFailure("color_unsupported", "Unsupported analysis format", frame.format.name)
        transfer = self.color.get("transfer", {1:"bt709",13:"iec61966-2-1"}.get(frame.color_trc))
        if transfer not in ("bt709","iec61966-2-1","srgb"):
            raise VisionFailure("transfer_unknown", "Supply the source transfer interpretation", transfer)
        matrix = self.color.get("matrix", {1:"bt709",9:"bt2020nc"}.get(frame.colorspace))
        primaries = self.color.get("primaries", {1:"bt709",9:"bt2020"}.get(frame.color_primaries))
        if matrix not in ("bt709","bt2020nc") or primaries not in ("bt709","bt2020"):
            raise VisionFailure("color_unsupported", "Unsupported source matrix or primaries", self.color)
        cw, ch = self.coded
        if self.rotation == 1:
            x, y = cw-1-y, x
        elif self.rotation == 2:
            x, y = cw-1-x, ch-1-y
        elif self.rotation == 3:
            x, y = y, ch-1-x
        bits = frame.format.components[0].bits
        step = 1 << (bits-8)
        full = self.color.get("range", "pc" if frame.color_range == 2 else "tv") in ("pc", "full")
        yv = self._plane(frame, 0)[y, x].astype(np.float32)
        yv = yv / ((1 << bits)-1) if full else (yv-16*step)/(219*step)
        chroma = self.color.get("chroma","left")
        if chroma not in ("left","center","topleft"):
            raise VisionFailure("color_unsupported","Unsupported chroma siting",chroma)

        def sample_chroma(k):
            p = self._plane(frame, k)
            ratio_x, ratio_y = p.shape[1]/cw, p.shape[0]/ch
            u = (x+.5)*ratio_x-.5 if chroma=="center" else x*ratio_x
            v = y*ratio_y if chroma=="topleft" else (y+.5)*ratio_y-.5
            u = np.clip(u, 0, p.shape[1]-1).astype(np.float32)
            v = np.clip(v, 0, p.shape[0]-1).astype(np.float32)
            l, t = u.astype(np.int32), v.astype(np.int32)
            r, b = np.minimum(l+1,p.shape[1]-1), np.minimum(t+1,p.shape[0]-1)
            u -= l
            v -= t
            code = (p[t,l]*(1-u)+p[t,r]*u)*(1-v)+(p[b,l]*(1-u)+p[b,r]*u)*v
            return (code - 128*step) / (((1 << bits)-1) if full else 224*step)

        cb, cr = sample_chroma(1), sample_chroma(2)
        kr, kb = (.2126,.0722) if matrix == "bt709" else (.2627,.0593)
        red, blue = yv+2*(1-kr)*cr, yv+2*(1-kb)*cb
        rgb = np.stack([red, (yv-kr*red-kb*blue)/(1-kr-kb), blue], -1)
        if transfer == "bt709":
            rgb = np.where(rgb < .081,rgb/4.5,((np.maximum(0,rgb)+.099)/1.099)**(1/.45))
        else:
            rgb = np.where(rgb < .04045,rgb/12.92,((np.maximum(0,rgb)+.055)/1.055)**2.4)
        if primaries == "bt2020":
            rgb = rgb @ np.float32([[1.660491,-.587641,-.072850],[-.124550,1.132900,-.008349],
                                    [-.018151,-.100579,1.118730]]).T
        return rgb
