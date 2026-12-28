"""Recover camera rays and view-space Z from a pinned point-map prior.
No inference is performed by a query, a renderer, or a cache hit."""
from dataclasses import dataclass
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import tempfile

import cv2 as cv
import numpy as np
from scipy.optimize import least_squares

from common import VisionFailure
from inference import session,tensor


@dataclass
class Prior:
    points: np.ndarray
    normal: np.ndarray
    mask: np.ndarray
    scale: float
    focal: float
    shift: float
    residual: float


def estimate(points, mask, fixed=None, origin=None):
    """A learned point map has a global projective Z shift. Estimate one
    shift and common focal by robustly reprojection-fitting its own rays."""
    h,w = mask.shape
    c = np.array([w*.5,h*.5]) if origin is None else np.asarray(origin)
    y,x = np.nonzero((mask>.5) & np.isfinite(points).all(axis=-1))
    if len(x)<64:
        raise VisionFailure("intrinsics_unsupported","Insufficient finite rays to estimate intrinsics")
    k = max(1,len(x)//4096)
    x,y = x[::k],y[::k]
    observed = np.stack([x+.5-c[0],y+.5-c[1]],axis=-1)
    raw = points[y,x].astype(float)
    design = np.stack([raw[:,:2],-observed],axis=-1).reshape(-1,2)
    rhs = (observed*raw[:,2:]).ravel()
    initial = np.linalg.lstsq(design,rhs,rcond=None)[0]
    if fixed is not None:
        initial = np.array([np.linalg.lstsq(design[:,1:],rhs-fixed*design[:,0],rcond=None)[0][0]])

    def objective(p):
        focal = p[0] if fixed is None else fixed
        z = raw[:,2:]+p[-1]
        return ((raw[:,:2]*focal/np.maximum(.0001,z))-observed).ravel()

    solved = least_squares(objective,initial,loss="huber",f_scale=1.25,max_nfev=24)
    focal,shift = (float(solved.x[0]) if fixed is None else fixed),float(solved.x[-1])
    residual = float(np.median(np.abs(solved.fun)))
    if (not solved.success or not .18*min(w,h)<focal<12*max(w,h)
        or residual>.025*min(w,h)):
        raise VisionFailure("intrinsics_unsupported","Point map does not support a single perspective lens",
                            dict(focal=focal,shift=shift,medianError=residual))
    return focal,shift,residual


class Memo:
    """Immutable, checked per-presentation model output. Deliberately excludes
    prompts for a prompt-free model, as well as every editorial decision."""
    def __init__(self,job,method,settings):
        self.root = job.root/"measurements"
        self.root.mkdir(parents=True,exist_ok=True)
        source = {k:v for k,v in job.request["source"].items() if k!="path"}
        self.prefix = json.dumps([source,method,settings],sort_keys=True).encode()
        self.hits = 0

    def _file(self,pts):
        return self.root/(sha256(self.prefix+str(pts).encode()).hexdigest()+".npz")

    def read(self,pts):
        dest = self._file(pts)
        if not dest.is_file():
            return None
        data = dest.read_bytes()
        if sha256(data[32:]).digest()!=data[:32]:
            raise VisionFailure("evidence_stale","Changed raw model measurements",dict(pts=pts,digest=dest.stem))
        with np.load(io.BytesIO(data[32:]),allow_pickle=False) as f:
            self.hits += 1
            return {k:f[k] for k in f.files}

    def write(self,pts,arrays):
        payload = io.BytesIO()
        np.savez_compressed(payload,**arrays)
        dest = self._file(pts)
        with tempfile.NamedTemporaryFile(dir=self.root,delete=False,prefix=".raw-") as f:
            tmp = Path(f.name)
            view = payload.getbuffer()
            f.write(sha256(view).digest())
            f.write(view)
        try:
            os.replace(tmp,dest)
        finally:
            tmp.unlink(missing_ok=True)


class Learned:
    def __init__(self,job):
        self.source = job.source
        self.grid = self.source.grid(short=322)
        self.tokens = 560
        self.file = job.models["moge"]
        self.network = None
        self.memo = Memo(job,"moge",dict(
            model=sha256(Path(self.file).read_bytes()).hexdigest(),
            grid=self.grid,tokens=self.tokens,crop="none",version=1,format="RGB/255"))
        job.provenance.update(prior=dict(model="MoGe-2 ViT-S normal",tokens=self.tokens,
                                        image=self.grid,scale="learned prior only"))

    def get(self,frame):
        raw = self.memo.read(frame.pts)
        if raw is None:
            if self.network is None:
                self.network = session(self.file)
            image = self.source.image(frame,self.grid)
            inputs = {"image":tensor(image),"num_tokens":np.array(self.tokens,dtype=np.int64)}
            points,normal,mask,scale = self.network.run(["points","normal","mask","scale"],inputs)
            if not np.isfinite(scale[0]) or scale[0]<=0:
                raise VisionFailure("depth_invalid","Invalid learned scene-scale prior")
            raw = dict(points=points[0],normal=normal[0],mask=mask[0],scale=scale[0])
            self.memo.write(frame.pts,raw)
        return self.unpack(raw)

    @staticmethod
    def unpack(raw):
        focal,shift,error = estimate(raw["points"],raw["mask"])
        return Prior(**raw,focal=focal,shift=shift,residual=error)

    def read(self,i):
        raw = self.memo.read(self.source.pts[i])
        if raw is None:
            raise VisionFailure("evidence_missing","A prepared point map is missing",self.source.pts[i])
        return self.unpack(raw)


def camera_matrix(size,focal):
    w,h = size
    return np.array([[focal,0.,w*.5],[0.,focal,h*.5],[0.,0.,1.]])


def resize_intrinsics(k,src,dst):
    return np.diag([dst[0]/src[0],dst[1]/src[1],1.]) @ k


def depth_at(prior, intrinsics, source_size):
    """Re-evaluate each point map with the selected shot lens."""
    h,w = prior.mask.shape
    k = resize_intrinsics(intrinsics,source_size,(w,h))
    focal,shift,error = estimate(prior.points,prior.mask,k[0,0],k[:2,2])
    z = (prior.points[:,:,2]+shift)*prior.scale
    valid = (prior.mask>.5)&np.isfinite(z)&(z>1e-4)&np.isfinite(prior.normal).all(axis=2)
    return np.where(valid,z,0.).astype(np.float32),valid,dict(
        focal=float(focal),shift=shift,residual=error,unconstrainedFocal=prior.focal,
        unconstrainedShift=prior.shift,rawScale=float(prior.scale))
