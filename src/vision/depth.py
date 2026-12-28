"""Prepare one lens, shot gauge and set of source-indexed optical surfaces."""
from contextlib import ExitStack
from collections import OrderedDict
from hashlib import sha256
import json

import cv2 as cv
import numpy as np

import camera
import gauge
import surface
from common import VisionFailure
from prior import Learned,camera_matrix,depth_at,resize_intrinsics


def calibration(job):
    req = job.request
    c = req.get("calibration",{})
    k = req.get("K",c.get("K"))
    if k is not None:
        k = np.asarray(k,dtype=float).reshape(3,3)
    elif "focal" in req:
        k = camera_matrix(job.source.size,req["focal"])
    if req.get("mode","relative") not in ("relative","metric"):
        raise VisionFailure("basis_invalid","Only relative and calibrated metric scenes are supported")
    metric = req.get("mode")=="metric"
    if metric and not c:
        raise VisionFailure("calibration_required","Independent camera and scale evidence required")
    return k,(c["metresPerUnit"] if metric else 1.),(c["relativeSigma"] if metric else 0.)


class Measurements:
    """Reusable compressed model evidence and bounded two-neighbor context."""
    def __init__(self,job):
        self.job = job
        self.s = job.source
        self.model = Learned(job) if "moge" in job.models else None
        self.focal = {}
        self.motion = {}
        self.faces = {}
        self.subject = job.request.get("subject")
        self.support = {}
        if self.subject:
            if self.subject["kind"]!="isolate_subject" or self.subject["size"]!=list(self.s.size):
                raise VisionFailure("basis_conflict","Subject must be in the same oriented source basis")
            self.support = {q["displayID"]:q for q in self.subject["samples"] if q["visible"]}
        self.gray_dir = job.temp/"context"
        self.gray_dir.mkdir()
        self.grid = self.s.grid(short=720)

    def mask(self,i,size):
        if not self.subject:
            return None
        current = self.support.get(i)
        if current is None or current["pts"]!=self.s.pts[i] or not current["planes"].get("matte"):
            raise VisionFailure("matte_missing","Requested dense scene lacks the subject sample",self.s.pts[i])
        plane = self.job.read_plane(current["planes"]["matte"])
        return cv.resize(plane[:,:,3].astype(np.float32),tuple(size),interpolation=cv.INTER_AREA)

    def observe(self,frames):
        """Decode sequentially. Keep no full-resolution frame once its model
        and guide measurements have been written. All coordinates are upright."""
        if self.model:
            from person import Detectors,RIGID
        with ExitStack() as stack:
            detector = Detectors(self.job.models,stack) if self.model else None
            count = 0
            for i,frame in self.s.walk(frames[0],frames[-1]):
                if i not in frames:
                    continue
                count += 1
                self.job.progress("camera-priors",count,len(frames))
                if self.model:
                    obs = self.model.get(frame)
                    self.focal[i] = obs.focal*self.s.size[0]/self.model.grid[0]
                size = self.model.grid if self.model else self.s.grid(short=322)
                gray = self.s.image(frame,size,gray=True)
                np.save(self.gray_dir/f"{i}.npy",gray,allow_pickle=False)
                matte = self.mask(i,self.grid)
                moving = np.zeros(self.grid[::-1],np.uint8) if matte is None else np.uint8(matte>.01)
                if detector:
                    rgb = self.s.image(frame,self.grid)
                    persons = detector.detect(rgb,"pose")
                    candidates = []
                    for person in persons:
                        valid = (person.visibility>.5) & (person.pts[:,0]>=0)&(person.pts[:,0]<self.grid[0])
                        valid &= (person.pts[:,1]>=0)&(person.pts[:,1]<self.grid[1])
                        if valid.sum()<6:
                            continue
                        # Exclude dynamic detections conservatively. The hull is
                        # support exclusion only and can never become an alpha.
                        hull = cv.convexHull(np.int32(person.pts[valid]))
                        region = np.zeros_like(moving)
                        cv.fillConvexPoly(region,hull,1)
                        span = int(np.clip(.35*person.span,5,120))
                        region = cv.dilate(region,np.ones((2*span+1,)*2,np.uint8))
                        moving |= region
                        if matte is not None:
                            nose = person.pts[0]
                            if gauge.sample(matte,nose[None,:],self.grid)[0]<.5:
                                continue
                        face,_,_ = detector.face(rgb,person)
                        if face is not None:
                            points = face.pts[RIGID]/self.grid
                            candidates.append(np.column_stack([points,face.hint_z[RIGID]/self.grid[0]]))
                    if len(candidates)==1:
                        self.faces[i] = candidates[0]
                # Store packed masks. Tracking needs only read access per frame.
                self.motion[i] = np.packbits(moving,axis=1)
        if self.model:
            self.model.network = None

    def moving(self,i,grid):
        m = np.unpackbits(self.motion[i],axis=1,count=self.grid[0])
        return cv.resize(m,tuple(grid),interpolation=cv.INTER_NEAREST)>0

    def guide(self,i):
        return np.load(self.gray_dir/f"{i}.npy",allow_pickle=False)

    def read(self,i,k):
        prior = self.model.read(i)
        z,_,stats = depth_at(prior,k,self.s.size)
        return z,prior.normal,stats

    def cleanup(self):
        for file in self.gray_dir.glob("*.npy"):
            file.unlink()
        self.gray_dir.rmdir()


class StaticSupport:
    def __init__(self,observations):
        self.observations = observations
    def __getitem__(self,i):
        return ~self.observations.moving(i,self.observations.grid)


def previous_support(job,frames):
    previous = job.request.get("previous")
    if not previous:
        return None,{}
    basis = previous["provenance"].get("identity")
    if basis!=job.provenance["identity"] or not previous.get("basisID"):
        raise VisionFailure("basis_conflict","The previous result used a different shot basis")
    shared = {s["displayID"]:s for s in previous["samples"] if s["visible"] and s["displayID"] in frames}
    if not shared:
        raise VisionFailure("basis_conflict","Extending a basis requires overlapping observations")
    return previous,shared


def prepare(job):
    req = job.request
    s = job.source
    k,units,unit_sigma = calibration(job)
    declared = k is not None
    mode = req.get("mode","relative")
    if req.get("constraints") and req["kind"]!="reconstruct":
        raise VisionFailure("constraint_invalid","A calibrated constraint requires a dense reconstruction")
    pins = {}
    for constraint in req.get("constraints",[]):
        if constraint["pts"] not in s.index:
            raise VisionFailure("constraint_invalid","Constraint does not name a source presentation",constraint)
        i = s.index[constraint["pts"]]
        if i not in job.wanted:
            raise VisionFailure("constraint_invalid","Constraint falls outside the requested support",constraint)
        pins.setdefault(i,[]).append(constraint)
    frames = sorted(job.wanted|{job.ref})
    where = {i:n for n,i in enumerate(frames)}
    identity = {k:v for k,v in req.items() if k not in ("samples","previous","source","subject")}
    identity["asset"] = {k:v for k,v in req["source"].items() if k!="path"}
    identity["subject"] = req.get("subject",{}).get("digest")
    job.provenance["identity"] = sha256(json.dumps(identity,sort_keys=True).encode()).hexdigest()
    previous,shared = previous_support(job,frames)
    obs = Measurements(job)
    obs.observe(frames)
    if previous:
        k = np.array(next(iter(shared.values()))["K"]).reshape(3,3)
    if k is None:
        if not obs.focal:
            raise VisionFailure("intrinsics_unsupported","Lens data or a point-map prior are required")
        focal = np.median(list(obs.focal.values()))
        k = camera_matrix(s.size,float(focal))
    lens_error = 0.
    if obs.focal and not declared:
        values = np.array(list(obs.focal.values()))
        lens_error = float(np.median(np.abs(values-k[0,0]))/k[0,0])
        if lens_error>.15:
            raise VisionFailure("lens_unstable","A constant field of view is not supported",
                                dict(relativeMAD=lens_error),"Supply a calibrated lens or split at the zoom.")
    tracks = camera.measure(job,StaticSupport(obs),frames)
    solution = camera.solve(job,tracks,k,frames,declared)
    if req.get("motion")=="world" and not all(i in solution.poses for i in frames):
        gaps = [i for i in frames if i not in solution.poses]
        raise VisionFailure("pose_unsupported","Requested world placement lacks measured poses",
             dict(first=s.pts[gaps[0]],last=s.pts[gaps[-1]],count=len(gaps),support=solution.support[gaps[0]]),
             "Choose a supported view-relative effect, or supply independent camera pose evidence.")
    scope = "world" if len(solution.poses)==len(frames) else "view"
    basis_id = previous["basisID"] if previous else job.key
    job.provenance.update(camera=dict(intrinsics=k.ravel(),focalSource="declared" if declared else "learned prior",
                              focalMAD=lens_error,pose=solution.method,bundle=solution.basis),
                          distortion="unmodelled, as captured",basisID=basis_id)
    limitations = ["Relative gauge only"] if mode!="metric" else []
    if scope!="world":
        limitations.append("World position unsupported where T is absent")
    if mode=="metric":
        job.provenance["calibration"] = req["calibration"]
    scale_source = "external calibration" if mode=="metric" else "reference prior"
    if obs.model is None:
        # A pure camera solve has a conventional unit baseline. It cannot
        # assign camera optical depths to arbitrary photographed pixels.
        scale_source = "unit camera baseline"
        limitations.append("No dense captured depth")
    if obs.model is not None:
        ref_z,_,ref_stats = obs.read(job.ref,k)
        ref_mask = obs.mask(job.ref,obs.model.grid)
        d0,region = gauge.gauge_region(ref_z,ref_mask,req.get("seed"))
        reference = ref_z/d0
        joint = gauge.register_structure(solution,tracks,reference)
        job.provenance.update(reference=region,registration=joint)
        if previous:
            old = previous["provenance"]["reference"]["median"]
            if abs(d0/old-1.)>.005:
                raise VisionFailure("basis_conflict","The reference gauge changed under extension")
    for i in frames:
        pose = solution.poses.get(i)
        entry = dict(visible=True,K=k.ravel(),poseSupport=solution.method if pose is not None else "view",
                     support=solution.support[i])
        if pose is not None:
            transform = pose.copy()
            transform[:3,3] *= units
            entry["T"] = transform.ravel()
        if i in shared:
            before = shared[i]
            if (("T" in before)!=("T" in entry) or
                "T" in entry and np.max(np.abs(np.array(before["T"])-entry["T"]))>.03):
                raise VisionFailure("basis_conflict","Shared camera support changed under extension",s.pts[i])
        job.result[i] = entry
    if req["kind"]=="reconstruct":
        camera_k = resize_intrinsics(k,s.size,tracks.grid)
        rows = []
        face_template = None
        if job.ref in obs.faces:
            face_template = gauge.RigidFace(obs.faces[job.ref],reference,k,s.size)
        locks = {}
        for n,i in enumerate(frames):
            job.progress("scale-support",n+1,len(frames))
            raw,_,fit_stats = obs.read(i,k)
            z = raw/d0
            measurements = []
            gauge.background(measurements,i,camera_k,tracks,solution,reference,z)
            face = None
            if face_template is not None:
                face = face_template.measure(obs.faces.get(i),z,measurements)
                if face:
                    points = obs.faces[i][:,:2]
                    face["radius"] = .45*np.ptp(points[:,0])
            gauge.pins(measurements,z,pins.get(i,[]),units)
            rows.append(measurements)
            if i in shared:
                shared_fit = shared[i]["fit"]
                locks[n] = (np.log(shared_fit["gain"]),shared_fit["shift"])
            job.result[i]["fit"] = dict(prior=fit_stats,face=face)
        reports = gauge.fit(rows,np.array([s.seconds(i) for i in frames]),where[job.ref],locks)
        layers = OrderedDict()

        def read(i):
            if i not in layers:
                report = reports[where[i]]
                raw,normal,_ = obs.read(i,k)
                face = job.result[i]["fit"]["face"]
                layers[i] = surface.layer(job,i,obs.guide(i),raw/d0,normal,report,k,
                    solution.poses.get(i),obs.moving(i,obs.model.grid),obs.mask(i,obs.model.grid),
                    face,np.hypot(lens_error,unit_sigma))
            layers.move_to_end(i)
            return layers[i]

        for n,i in enumerate(frames):
            job.progress("optical-surface",n+1,len(frames))
            if i not in job.wanted:
                continue
            if i in shared:
                job.result[i] = shared[i]
                continue
            report = reports[n]
            job.result[i]["fit"].update(report)
            center = read(i)
            neighbors = [read(j) for j in range(i-2,i+3) if j in where and i!=j]
            planes,stats = surface.resolve(job,center,neighbors,units)
            if stats["validFraction"]<.02:
                job.result[i] = dict(visible=False,reason="depth_invalid",support=stats)
            else:
                job.result[i]["planes"] = planes
                job.result[i]["fit"].update(stats)
            while len(layers)>5:
                layers.popitem(last=False)
        job.provenance["correction"] = "Huber sparse IRLS, log inverse-depth gain and additive shift"
    obs.cleanup()
    job.finish(req["provider"]+"-"+solution.method,basisID=basis_id,scope=scope,
               units="m" if mode=="metric" else "u",scaleSource=scale_source,limitations=limitations)
