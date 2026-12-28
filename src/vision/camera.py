"""Conservative single-shot camera support from independent background tracks."""
from dataclasses import dataclass

import cv2 as cv
import numpy as np
from scipy import sparse
from scipy.optimize import least_squares

from common import VisionFailure
from geometry import norm,flow
from prior import resize_intrinsics


def rays(k,xy):
    return np.column_stack([xy,np.ones(len(xy))]) @ np.linalg.inv(k).T


def project(k,xyz):
    pixels = xyz @ k.T
    return pixels[:,:2]/np.where(np.abs(pixels[:,2:])>1e-8,pixels[:,2:],1e-8)


def cell_id(points,size):
    x,y = np.clip((points*3/size).astype(int),0,2).T
    return x+3*y


def coverage(points,size):
    return int(np.count_nonzero(np.bincount(cell_id(points,size),minlength=9)>=3))


def balanced(gray,mask):
    points = []
    h,w = gray.shape
    for y in range(3):
        for x in range(3):
            l,t = x*w//3,y*h//3
            r,b = (x+1)*w//3,(y+1)*h//3
            patch = gray[t:b,l:r]
            local = cv.goodFeaturesToTrack(patch,110,.005,6,blockSize=5,
                                            mask=np.uint8(mask[t:b,l:r]))
            if local is None:
                continue
            p = local.reshape(-1,2)
            ii,jj = np.rint(p).astype(int).T
            strength = cv.cornerMinEigenVal(patch,5)[jj,ii]
            points.extend(p[strength>1.5e-5]+np.array([l+.5,t+.5]))
    return np.asarray(points,dtype=float).reshape(-1,2)


def valid_at(mask,xy):
    points = np.clip(np.int32(xy),0,np.array(mask.shape[1::-1])-1)
    return mask[points[:,1],points[:,0]].astype(bool)


def sift(gray,mask):
    detector = cv.SIFT_create(nfeatures=2600,contrastThreshold=.02)
    keys,desc = detector.detectAndCompute(gray,np.uint8(mask)*255)
    if not keys:
        return np.empty((0,2)),None
    return np.float64([k.pt for k in keys])+.5,desc


def mutual(first,second):
    x,dx = first
    y,dy = second
    if min(len(x),len(y))<2:
        return np.empty((0,2)),np.empty((0,2))
    matcher = cv.BFMatcher(cv.NORM_L2)
    def candidates(a,b):
        return {p.queryIdx:p.trainIdx for p,q in matcher.knnMatch(a,b,k=2)
                if p.distance<.75*q.distance}
    a,b = candidates(dx,dy),candidates(dy,dx)
    ids = [i for i,j in a.items() if b.get(j)==i]
    return x[ids],y[[a[i] for i in ids]]


@dataclass
class Tracks:
    grid: np.ndarray
    base: np.ndarray
    values: dict
    valid: dict
    keyframes: list
    sift: dict


def measure(job, masks, needed):
    """Follow reference observations both ways. Later observations may only
    rejoin with direct image evidence. Never carry an unobserved prediction."""
    s,ref = job.source,job.ref
    grid = np.array(s.grid(short=720))
    convert = lambda f:s.image(f,tuple(grid),gray=True)
    _,reference = next(s.walk(ref,ref,convert))
    base = balanced(reference,masks[ref])
    valid = np.ones(len(base),bool)
    tracks = Tracks(grid,base,{ref:base},{ref:valid},[ref],{ref:sift(reference,masks[ref])})
    completed = 0
    for end,step in [(job.last,1),(job.first,-1)]:
        if end==ref:
            continue
        prior = reference
        alive = valid.copy()
        previous = base.copy()
        last_key = ref
        last_key_positions = base
        for i,gray in s.walk(ref+step,end,convert,block=20):
            completed += 1
            if i not in needed and abs(i-ref)%3!=0:
                continue
            job.progress("background",completed)
            out = previous.copy()
            active = np.flatnonzero(alive)
            flow_xy,good,_ = flow(prior,gray,previous[active],fb=.9)
            out[active[good]] = flow_xy[good]
            alive[active[~good]] = False
            prior = gray
            previous = out
            if i not in needed:
                continue
            mask = masks[i]
            alive &= valid_at(mask,out)
            displacement = float(np.median(norm((out-last_key_positions)[alive]))) if alive.any() else 0.
            new_key = displacement>=8. or abs(i-last_key)>=12 or i==end
            if new_key:
                tracks.keyframes.append(i)
                tracks.sift[i] = sift(gray,mask)
                last_key,last_key_positions = i,out
            # Validate direct reference correspondence where local appearance
            # still agrees. This caps drift on tripod shots and short motion.
            direct,ok,_ = flow(reference,gray,base,out,fb=.9)
            ok &= valid_at(mask,direct)
            compatible = norm(out-direct)<2.5
            ok &= compatible | ~alive
            out[ok] = direct[ok]
            alive |= ok
            tracks.values[i] = out.copy()
            tracks.valid[i] = alive.copy()
    tracks.keyframes.sort()
    return tracks


def rotation_fit(k,x,y,pixel):
    """Wahba fit to calibrated rays with robust angular residuals."""
    p,q = rays(k,x),rays(k,y)
    p /= norm(p)[:,None]
    q /= norm(q)[:,None]
    weights = np.ones(len(x))
    for _ in range(5):
        u,_,v = np.linalg.svd((q*weights[:,None]).T@p)
        r = u@np.diag([1.,1.,np.linalg.det(u@v)])@v
        error = norm(project(k,p@r.T)-y)/pixel
        weights = 1/(1+(error/2.)**2)
    return r,error


def transform(r,t=None):
    out = np.eye(4)
    out[:3,:3] = r
    if t is not None:
        out[:3,3] = t.ravel()
    return out


def triangulate(k,r,t,x,y):
    points = cv.triangulatePoints(k@np.eye(3,4), k@np.column_stack([r,t]), x.T.copy(), y.T.copy()).T
    xyz = points[:,:3]/np.where(np.abs(points[:,3:])>1e-8,points[:,3:],1e-8)
    other = xyz@r.T+t.ravel()
    first = rays(k,x)
    second = rays(k,y)@r
    angle = np.rad2deg(np.arccos(np.clip(np.sum(first*second,axis=1)/norm(first)/norm(second),-1.,1.)))
    error = np.maximum(norm(project(k,xyz)-x),norm(project(k,other)-y))
    return xyz,error,angle,(xyz[:,2]>0)&(other[:,2]>0)


def bootstrap(k,x,y,size):
    pixel = min(size)/1080.
    if len(x)<40:
        return None
    E,mask = cv.findEssentialMat(x,y,k,method=cv.RANSAC,prob=.999,threshold=1.5*pixel)
    if E is None or mask.sum()<40:
        return None
    _,r,t,refined = cv.recoverPose(E[:3],x,y,k,mask=mask.copy())
    xyz,err,angle,front = triangulate(k,r,t,x,y)
    ok = front & (err<=2*pixel) & (angle>1.) & (refined.ravel()>0)
    if ok.sum()<40 or np.median(angle[ok])<=1.5 or coverage(x[ok],size)<4:
        return None
    return transform(r,t),xyz,ok,dict(parallax=np.median(angle[ok]),
        medianError=np.median(err[ok])/pixel, inliers=int(ok.sum()),cells=coverage(x[ok],size))


def pnp(k,xyz,xy,pixel):
    if len(xyz)<12:
        return None
    success,rvec,t,inliers = cv.solvePnPRansac(xyz,xy,k,None,flags=cv.SOLVEPNP_EPNP,
        iterationsCount=300,reprojectionError=2.*pixel,confidence=.999)
    if not success or len(inliers)<12:
        return None
    ids = inliers.ravel()
    rvec,t = cv.solvePnPRefineLM(xyz[ids],xy[ids],k,None,rvec,t)
    T = transform(cv.Rodrigues(rvec)[0],t)
    view = xyz@T[:3,:3].T+T[:3,3]
    error = norm(project(k,view)-xy)/pixel
    if np.median(error[ids])>1.5 or np.any(view[ids,2]<=0):
        return None
    return T,ids,error


def bundle(k,points,observations,poses,ref,bootstrap_i,pixel):
    """Sparse robust bundle. Fix the reference and one scalar baseline gauge.
    Optimize camera-space projection, never penalize object depth over time."""
    cams = [i for i in poses if i!=ref]
    n = len(points)
    initial = [points.ravel()]
    visibility,xy = {},{}
    for i,T in poses.items():
        vis,loc = observations[i]
        xyz = points@T[:3,:3].T+T[:3,3]
        good = vis & (xyz[:,2]>0)&(norm(project(k,xyz)-loc)<3*pixel)
        visibility[i] = np.flatnonzero(good)
        xy[i] = loc[good]
        if i!=ref:
            initial.append(np.r_[cv.Rodrigues(T[:3,:3])[0].ravel(),T[:3,3]])
    initial = np.concatenate(initial)
    size = 2*sum(len(ids) for ids in visibility.values())+1
    structure = sparse.lil_matrix((size,len(initial)),dtype=np.int8)
    row = 0
    for i,ids in visibility.items():
        m = len(ids)*2
        for axis in range(3):
            structure[np.arange(row,row+m),np.repeat(ids*3+axis,2)] = 1
        if i!=ref:
            off = n*3+cams.index(i)*6
            structure[row:row+m,off:off+6] = 1
        row += m
    baseline = n*3+cams.index(bootstrap_i)*6+3
    structure[-1,baseline:baseline+3] = 1

    def unpack(x):
        values = {ref:np.eye(4)}
        for i,p in zip(cams,x[n*3:].reshape(-1,6)):
            values[i] = transform(cv.Rodrigues(p[:3])[0],p[3:])
        return x[:n*3].reshape(-1,3),values

    def residual(x):
        X,values = unpack(x)
        error = []
        for i,ids in visibility.items():
            T = values[i]
            xyz = X[ids]@T[:3,:3].T+T[:3,3]
            error.append(((project(k,xyz)-xy[i])/pixel).ravel())
        error.append(np.array([(norm(x[baseline:baseline+3])-1.)*1000]))
        return np.concatenate(error)

    refined = least_squares(residual,initial,jac_sparsity=structure.tocsr(),max_nfev=14,
                            loss="huber",f_scale=1.5,x_scale="jac",tr_solver="lsmr")
    if not np.isfinite(refined.x).all():
        raise VisionFailure("pose_unsupported","Bundle adjustment produced nonfinite structure")
    return (*unpack(refined.x),dict(before=np.median(np.abs(residual(initial))),
                                    after=np.median(np.abs(refined.fun)),iterations=refined.nfev))


@dataclass
class Solution:
    poses: dict
    support: dict
    method: str
    indices: np.ndarray | None = None
    structure: np.ndarray | None = None
    basis: dict | None = None


def heldout(k,T,x,y,pixel):
    """Independent tracks with no participation in calibration or adjustment."""
    if len(x)<4:
        return None
    r,t = T[:3,:3],T[:3,3]
    if norm(t)<1e-5:
        err = norm(project(k,rays(k,x)@r.T)-y)/pixel
        ok = err<3.
    else:
        _,err,_,front = triangulate(k,r,t,x,y)
        err /= pixel
        ok = front & (err<3.)
    if ok.sum()<4:
        return None
    return dict(count=int(ok.sum()),offered=len(x),median=float(np.median(err[ok])),
                p90=float(np.percentile(err[ok],90)))


def solve(job,tracks,K,frames,declared_lens):
    req = job.request
    motion = req.get("motion","auto")
    if motion not in ("auto","world","fixed","view"):
        raise VisionFailure("motion_invalid","Unsupported camera motion request",motion)
    ref = job.ref
    size = tracks.grid
    pixel = min(size)/1080.
    k = resize_intrinsics(K,job.source.size,size)
    hold = np.arange(len(tracks.base))%5==4
    base = tracks.base
    support = {ref:dict(features=len(base),cells=coverage(base,size))}
    predictions,translating = {},[]
    fixed = len(frames)>1
    conflict = False
    for i in frames:
        if i==ref:
            continue
        valid = tracks.valid[i]
        fit = valid & ~hold
        x,y = base[fit],tracks.values[i][fit]
        observation = dict(features=int(fit.sum()),cells=coverage(x,size))
        support[i] = observation
        if len(x)<12 or observation["cells"]<4:
            fixed = False
            continue
        displacements = norm(x-y)/pixel
        d = np.median(displacements)
        observation.update(medianDisplacement=d,stationaryFraction=np.mean(displacements<=1.))
        if d>1. or np.mean(displacements<=1.)<.65:
            fixed = False
        conflict |= d>1.5 and np.mean(displacements>1.)>.65
        r,errors = rotation_fit(k,x,y,pixel)
        rotation = np.median(errors)
        observation["rotationError"] = rotation
        if rotation<=1.5 and (errors<=1.5).mean()>.6:
            predictions[i] = transform(r)
        if d>=12. and i in tracks.keyframes and len(x)>=40:
            translating.append((float(d),i))
        if i in tracks.sift:
            a,b = mutual(tracks.sift[ref],tracks.sift[i])
            observation["mutualSIFT"] = len(a)
            if len(a)>=15:
                observation["siftMedian"] = np.median(norm(a-b))/pixel
    if motion=="fixed" and conflict:
        raise VisionFailure("fixed_conflict","The recorded background moves against the declared fixed camera",
            [dict(pts=job.source.pts[i],median=q.get("medianDisplacement")) for i,q in support.items()
             if q.get("medianDisplacement",0.)>1.5][:6],"Request auto motion or a view-relative solution.")
    if motion=="view":
        return Solution({},support,"view")
    if motion=="fixed" or fixed:
        poses = {i:np.eye(4) for i in frames}
        for i in frames:
            observed = hold & tracks.valid[i]
            support[i]["heldOut"] = heldout(k,poses[i],base[observed],tracks.values[i][observed],pixel)
        return Solution(poses,support,"declared-fixed" if motion=="fixed" else "fixed")
    # Solve the strongest baseline first. Fitting an essential matrix to a
    # nearly stationary view would manufacture an arbitrary translation.
    for displacement,i in sorted(translating,reverse=True)[:8]:
        valid = tracks.valid[i]&~hold
        ids = np.flatnonzero(valid)
        result = bootstrap(k,base[ids],tracks.values[i][ids],size)
        if result is None:
            continue
        T,X,good,stats = result
        ids = ids[good]
        X = X[good]
        if len(ids)>480:
            choose = np.linspace(0,len(ids)-1,480,dtype=int)
            X,ids = X[choose],ids[choose]
        if np.std(X[:,2])/np.mean(X[:,2])<.025:
            continue
        poses = {ref:np.eye(4),i:T}
        keys = [j for j in tracks.keyframes if j not in poses]
        if len(keys)>10:
            keys = [keys[q] for q in np.linspace(0,len(keys)-1,10,dtype=int)]
        for j in keys:
            ok = tracks.valid[j][ids]
            estimate = pnp(k,X[ok],tracks.values[j][ids[ok]],pixel)
            if estimate is not None:
                poses[j] = estimate[0]
        observations = {j:(tracks.valid[j][ids],tracks.values[j][ids]) for j in poses}
        X,poses,quality = bundle(k,X,observations,poses,ref,i,pixel)
        support[i].update(bootstrap=stats,bundle=quality)
        accepted = {ref:np.eye(4)}
        for j in frames:
            if j==ref:
                continue
            ok = tracks.valid[j][ids]
            x,y = X[ok],tracks.values[j][ids[ok]]
            if j not in poses:
                estimate = pnp(k,x,y,pixel)
                if estimate is None:
                    continue
                poses[j] = estimate[0]
            Tj = poses[j]
            view = x@Tj[:3,:3].T+Tj[:3,3]
            error = (project(k,view)-y)/pixel
            reliable = (norm(error)<2.) & (view[:,2]>0.)
            if reliable.sum()<12 or coverage(y[reliable],size)<4:
                continue
            observed = hold & tracks.valid[j]
            withheld = heldout(k,Tj,base[observed],tracks.values[j][observed],pixel)
            if withheld is None or withheld["median"]>1.5:
                continue
            high = reliable & (y[:,1]<size[1]/3)
            low = reliable & (y[:,1]>size[1]*2/3)
            trend = None
            if high.sum()>=6 and low.sum()>=6:
                trend = norm(np.median(error[high],axis=0)-np.median(error[low],axis=0))
                if trend>1.5:
                    support[j]["rowResidual"] = trend
                    continue
            accepted[j] = Tj
            support[j].update(pnpInliers=int(reliable.sum()),medianReprojection=np.median(norm(error[reliable])),
                              heldOut=withheld,rowResidual=trend)
        if i in accepted:
            return Solution(accepted,support,"translation",indices=ids,structure=X,
                            basis=dict(bootstrapPTS=job.source.pts[i],**quality))
    # A plane alone is underconstrained. Require a lens measurement independent
    # of the image correspondences for a pure-rotation world interpretation.
    if predictions and declared_lens:
        accepted = {ref:np.eye(4)}
        for i,T in predictions.items():
            observed = hold & tracks.valid[i]
            hold_out = heldout(k,T,base[observed],tracks.values[i][observed],pixel)
            if hold_out and hold_out["median"]<=1.5:
                support[i]["heldOut"] = hold_out
                accepted[i] = T
        if len(accepted)>1:
            return Solution(accepted,support,"rotation")
    return Solution({},support,"view")
