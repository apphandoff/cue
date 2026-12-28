"""One positive inverse-depth correction per presentation, fitted jointly.

Independent anchors live in the reference gauge. Priors regularize correction
coefficients only. No residual penalizes motion of a photographed surface.
"""
from dataclasses import dataclass

import cv2 as cv
import numpy as np
from scipy import sparse
from scipy.sparse.linalg import spsolve

from camera import project, rays, transform
from common import VisionFailure
from geometry import norm
from prior import resize_intrinsics


def sample(image, xy, source_size, radius=1):
    """Robust sample of a positive field, in its own measured grid."""
    if not len(xy):
        return np.empty(0)
    size = np.array(image.shape[1::-1])
    centers = np.floor(xy*size/source_size).astype(np.int32)
    offsets = np.mgrid[-radius:radius+1,-radius:radius+1].reshape(2,-1).T
    p = np.clip(centers[:,None,:]+offsets[None,:,:],0,size-1)
    return np.median(image[p[:,:,1],p[:,:,0]],axis=1)


def inverse(z):
    return np.divide(1.,z,out=np.zeros_like(z,dtype=float),where=z>1e-8)


@dataclass
class Anchor:
    observed: float
    target: float
    sigma: float
    kind: str
    tile: int
    hold: bool = False


def add(rows, observed, target, sigma, kind, xy, size, held=None):
    cells = np.clip((xy*4/size).astype(int),0,3)
    tiles = cells[:,0]+4*cells[:,1]
    sigma = np.broadcast_to(sigma,observed.shape)
    held = np.zeros(len(observed),bool) if held is None else held
    for a,b,s,c,h in zip(observed,target,sigma,tiles,held):
        if not (a>0 and b>0 and s>0 and np.isfinite([a,b,s]).all()):
            continue
        rows.append(Anchor(a,b,max(.02,s),kind,int(c),bool(h)))


def gauge_region(z,mask,seed=None):
    h,w = z.shape
    selected = np.zeros_like(z,dtype=bool)
    if mask is not None:
        fg = cv.resize(mask,(w,h),interpolation=cv.INTER_AREA)>.9
        fg = cv.erode(np.uint8(fg),np.ones((7,7),np.uint8))
        l,t,width,height = cv.boundingRect(fg)
        selected[t+round(.2*height):t+round(.49*height),
                 l+round(.25*width):l+round(.75*width)] = True
        selected &= fg>0
        method = "upper subject interior"
    elif seed is not None:
        cx,cy = np.int32(np.array(seed)*[w,h])
        selected[max(0,cy-7):cy+8,max(0,cx-7):cx+8] = True
        method = "declared source patch"
    else:
        selected[h//4:3*h//4,w//4:3*w//4] = True
        method = "central valid half"
    selected &= (z>0)&np.isfinite(z)
    if selected.sum()<25:
        raise VisionFailure("gauge_unsupported","Reference surface has too few supported depth samples")
    y,x = np.nonzero(selected)
    box = [x.min()/w,y.min()/h,(x.max()+1)/w,(y.max()+1)/h]
    d0 = float(np.median(z[selected]))
    return d0,dict(median=d0,count=int(selected.sum()),region=box,source=method)


def register_structure(solution,tracks,reference):
    if solution.structure is None:
        return None
    pts = tracks.base[solution.indices]
    measured = sample(reference,pts,tracks.grid)
    ratio = measured/solution.structure[:,2]
    usable = (ratio>0.)&np.isfinite(ratio)
    if usable.sum()<12:
        raise VisionFailure("gauge_unsupported","No common surface links the sparse and dense solutions")
    ratio = ratio[usable]
    median = np.median(ratio)
    mad = np.median(np.abs(ratio-median))
    inlier = np.abs(ratio-median)<=max(.01*median,3.*mad)
    coefficient = np.median(ratio[inlier])
    solution.structure *= coefficient
    for matrix in solution.poses.values():
        matrix[:3,3] *= coefficient
    return dict(factor=coefficient,inliers=int(inlier.sum()),relativeMAD=mad/median)


def background(rows,i,k,tracks,solution,reference,current):
    """Static constraints only, in the frame's actual camera. Under translation
    the target is 1/z(T_i X), never the untransformed reference Z."""
    if i not in solution.poses:
        return
    size = tracks.grid
    pixel = min(size)/1080.
    matrix = solution.poses[i]
    ids = np.flatnonzero(tracks.valid[i])
    p = tracks.base[ids]
    obs = tracks.values[i][ids]
    depth = sample(reference,p,size)
    world = rays(k,p)*depth[:,None]
    view = world@matrix[:3,:3].T+matrix[:3,3]
    reprojection = norm(project(k,view)-obs)/pixel
    target = inverse(view[:,2])
    observed = inverse(sample(current,obs,size))
    legal = (depth>0.) & (reprojection<2.) & (target>0.) & (observed>0.)
    # Exclude disocclusions and competing surfaces before fitting the correction.
    legal &= np.abs(np.log(np.maximum(1e-6,target)/np.maximum(1e-6,observed)))<.45
    error = np.maximum(.025,target*.035)+.006*reprojection
    add(rows,observed[legal],target[legal],error[legal],"background",obs[legal],size,ids[legal]%5==4)
    if solution.structure is None:
        return
    X = solution.structure
    view = X@matrix[:3,:3].T+matrix[:3,3]
    p = tracks.values[i][solution.indices]
    reprojection = norm(project(k,view)-p)/pixel
    ok = (reprojection<2.) & (view[:,2]>0.) & tracks.valid[i][solution.indices]
    observed = inverse(sample(current,p,size))
    target = inverse(view[:,2])
    ok &= (target>0)&(observed>0)&(np.abs(observed-target)<.55*np.maximum(target,.1))
    uncertainty = np.maximum(.03,.055*target)+.01*reprojection
    add(rows,observed[ok],target[ok],uncertainty[ok],"triangulated",p[ok],size)


class RigidFace:
    """A single correlated 3D template for the shot, never a metric ruler."""
    def __init__(self,face,z,k,size):
        self.k,self.size = k,size
        xy = face[:,:2]*size
        measured = sample(z,xy,size)
        self.reliable = (measured>0)
        if self.reliable.sum()<8:
            self.X = None
            return
        center = np.median(measured[self.reliable])
        self.reliable &= np.abs(measured-center)<.15*center
        # Use relative landmark depth only to disambiguate nearly planar
        # facial anatomy. Gauge and viewing distance come from measured Z.
        relative = (face[:,2]-np.median(face[:,2]))*size[0]*center/k[0,0]
        mixed = .68*measured+.32*(center+relative)
        self.X = rays(k,xy)*mixed[:,None]
        if self.reliable.sum()<8 or np.linalg.matrix_rank(self.X[self.reliable]-self.X[self.reliable].mean(0))<3:
            self.X = None

    def measure(self,face,z,rows):
        if self.X is None or face is None:
            return None
        size,k = self.size,self.k
        xy = face[:,:2]*size
        ids = np.flatnonzero(self.reliable)
        pixel = min(size)/1080.
        ok,r,t,mask = cv.solvePnPRansac(self.X[ids],xy[ids],k,None,iterationsCount=250,
                                        reprojectionError=3.*pixel,confidence=.999,flags=cv.SOLVEPNP_EPNP)
        if not ok or len(mask)<6:
            return None
        kept = ids[mask.ravel()]
        r,t = cv.solvePnPRefineLM(self.X[kept],xy[kept],k,None,r,t)
        rotation = cv.Rodrigues(r)[0]
        view = self.X@rotation.T+t.ravel()
        errors = norm(project(k,view)-xy)/pixel
        kept = ids[(errors[ids]<=3.)&(view[ids,2]>0)]
        if len(kept)<6 or np.median(errors[kept])>2.:
            return None
        if np.min(np.ptp(xy[kept],axis=0))/pixel<5.:
            return None
        observed = inverse(sample(z,xy[kept],size))
        target = inverse(view[kept,2])
        sigma = (.036+.012*errors[kept])*target
        add(rows,observed,target,sigma,"rigidFace",xy[kept],size,kept%5==4)
        return dict(count=len(kept),reprojection=float(np.median(errors[kept])),
                    medianZ=np.median(view[kept,2]),T=transform(rotation,t).ravel(),centerUV=np.median(face[:,:2],0))


def pins(rows,z,items,units):
    for pin in items:
        point = np.array(pin["uv"],float)
        q = inverse(sample(z,point[None,:],np.ones(2),radius=2))[0]
        if not q>0:
            raise VisionFailure("constraint_unsupported","Depth constraint lacks source support",pin)
        target = pin["z"]/units
        sigma = pin["sigma"]/units
        for anchor in rows:
            if anchor.kind=="pin" and abs(q-anchor.observed)<.005 and abs(1./target-anchor.target)>3*(sigma/target**2+anchor.sigma):
                raise VisionFailure("constraint_conflict","Two incompatible measurements address the same surface",pin)
        rows.append(Anchor(q,1./target,max(.02,sigma/target**2),"pin",len(rows)))


def fit(rows,times,ref,locked=None):
    """Huber IRLS in sparse Gauss–Newton normal equations. Inspect rank
    before adding the gain, shift and temporal coefficient priors."""
    n = len(rows)
    locked = dict(locked or {})
    if not any(e.kind=="pin" for e in rows[ref]):
        locked[ref] = (0.,0.)
    values = np.zeros((n,2))
    rank = np.zeros(n)
    blocks = []
    for j,entries in enumerate(rows):
        observed = [q for q in entries if not q.hold]
        u = np.array([a.observed for a in observed])
        v = np.array([a.target for a in observed])
        sigma = np.array([max(.02,a.sigma) for a in observed])
        correlated = {}
        for a in observed:
            group = (a.kind,a.tile if a.kind!="rigidFace" else 0)
            correlated[group] = correlated.get(group,0)+1
        for k,a in enumerate(observed):
            count = correlated[(a.kind,a.tile if a.kind!="rigidFace" else 0)]
            cap = 6 if a.kind=="rigidFace" else 12
            sigma[k] *= np.sqrt(max(1.,count/cap))
        if len(u)>=2:
            s = np.linalg.svd(np.column_stack([u,np.ones(len(u))])/sigma[:,None],compute_uv=False)
            rank[j] = s[1]/s[0] if s[0]>0 else 0.
        blocks.append((u,v,sigma))
    for j,p in locked.items():
        values[j] = p
    free = np.ones((n,2),bool)
    free[:,1] = rank>=.02
    for j in locked:
        free[j] = False
    # One free gain per weak frame. If no independent data support a shift,
    # keep it fixed rather than filling a numerically singular solution.
    chosen = np.flatnonzero(free.ravel())
    regularity = sparse.diags(np.tile([1/.15,1/.08],n),format="csr")
    if n>1:
        gap = np.sqrt(np.maximum(.001,np.diff(times)*30.))
        differ = sparse.diags([-np.ones(n-1),np.ones(n-1)],[0,1],shape=(n-1,n))
        temporal = sparse.diags(np.repeat(1./gap,2))*sparse.kron(differ,sparse.diags([1/.04,1/.02]))
        regularity = sparse.vstack([regularity,temporal],format="csr")
    for _ in range(14):
        info, rhs, covariance = [],[],[]
        for j,(u,v,sigma) in enumerate(blocks):
            gain = np.exp(values[j,0])
            prediction = gain*u+values[j,1]
            error = (prediction-v)/sigma
            weight = np.minimum(1.,1.5/np.maximum(.0001,np.abs(error)))
            jac = np.column_stack([gain*u,np.ones(len(u))])/sigma[:,None]
            local = jac.T @ (jac*weight[:,None])
            info.append(local)
            rhs.append(jac.T @ (weight*error))
            covariance.append(np.linalg.pinv(local+np.diag([1/.15**2,1/.08**2])))
        if not len(chosen):
            break
        prior = regularity.T@regularity
        normal = (sparse.block_diag(info)+prior).tocsr()
        gradient = np.concatenate(rhs)+prior@values.ravel()
        delta = spsolve(normal[chosen][:,chosen],-gradient[chosen])
        if not np.isfinite(delta).all():
            raise VisionFailure("gauge_unsupported","Rank-deficient inverse depth correction")
        values.ravel()[chosen] += delta
        if np.max(np.abs(delta))<1e-7:
            break
    report = []
    for j,entries in enumerate(rows):
        gain = np.exp(values[j,0])
        bias = values[j,1]
        if not np.isfinite(gain) or gain<.2 or gain>5.:
            raise VisionFailure("basis_conflict","Scale correction exceeds supported range",dict(frame=j,gain=gain))
        err = np.array([abs(gain*q.observed+bias-q.target) for q in entries])
        for e,q in zip(err,entries):
            if q.kind=="pin" and e>3*q.sigma:
                raise VisionFailure("constraint_conflict","Measured pin disagrees with the common shot basis",
                                    dict(frame=j,residual=e,tolerance=3*q.sigma))
        held = [v for v,q in zip(err,entries) if q.hold]
        before = [abs(q.observed-q.target) for q in entries if q.hold]
        counts = {kind:sum(a.kind==kind for a in entries) for kind in ("background","triangulated","rigidFace","pin")}
        variance = covariance[j] if j not in locked else np.zeros((2,2))
        if not free[j,1]:
            variance[1,:] = 0.
            variance[:,1] = 0.
        report.append(dict(gain=gain,shift=bias,jacobianRatio=rank[j],fixedShift=bool(not free[j,1]),
                           rows=counts,heldOut=len(held),rawMedianError=np.median(before) if held else None,
                           correctedMedianError=np.median(held) if held else None,
                           covariance=variance.ravel(),anchored=bool(entries or j in locked)))
    return report
