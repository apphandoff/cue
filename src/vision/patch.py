"""Independent, bidirectional point and planar preparation."""
from itertools import chain
import json

import cv2 as cv
import numpy as np
from common import VisionFailure
from geometry import flow, norm, orientation, project, similarity, smooth

UNIT = np.float64([[0,0], [1,0], [1,1], [0,1]])


def fit_plane(x, y, threshold):
    """RANSAC refits its inliers internally. Check both directions once."""
    h, mask = cv.findHomography(x, y, cv.USAC_FAST, 2.*threshold,
                                maxIters=1200, confidence=.998)
    if h is None or mask is None or mask.sum()<12 or not np.isfinite(h).all():
        return None, None
    try:
        forward, back = project(h,x)-y, project(np.linalg.inv(h),y)-x
        e = np.sqrt(.5*np.sum(forward**2+back**2,axis=1))
    except np.linalg.LinAlgError:
        return None,None
    return (h,e) if np.isfinite(e).all() else (None,None)


def fit_point(x,y,pixel):
    m, inlier = cv.estimateAffinePartial2D(x,y,method=cv.RANSAC,ransacReprojThreshold=2*pixel,
                                          maxIters=500, confidence=.998)
    if m is None or inlier.sum()<6:
        return None,None
    ok = inlier.ravel().astype(bool)
    weights = np.ones(len(x))
    for _ in range(3):
        try:
            h = similarity(x[ok],y[ok],weights[ok])
        except ValueError:
            return None,None
        residual = norm(project(h,x)-y)
        weights = np.minimum(1.,1.5*pixel/np.maximum(.01,residual))
        ok = residual<=2*pixel
        if ok.sum()<6:
            return None,None
    return h,residual


def extract(gray, seed, quad, pixel):
    mask = np.zeros_like(gray)
    if seed is not None:
        cv.circle(mask,tuple(np.rint(seed-.5).astype(int)),round(32*pixel),255,-1)
    else:
        cv.fillConvexPoly(mask,np.rint(quad-.5).astype(np.int32),255)
        mask = cv.erode(mask, np.ones((5,5),np.uint8))
    x,y,w,h = cv.boundingRect(mask)
    if w<8 or h<8:
        return np.empty((0,2))
    crop = gray[y:y+h,x:x+w]
    limit = 48 if seed is not None else 320
    distance = max(2.,4*pixel)
    pts = cv.goodFeaturesToTrack(crop, maxCorners=limit,qualityLevel=.006,minDistance=distance,
                                 mask=mask[y:y+h,x:x+w], blockSize=5)
    if pts is None:
        return np.empty((0,2))
    # Reject compression blocks on low-texture walls and shirts. A relative
    # gradient threshold alone always finds a "strongest" corner, even in noise.
    p = np.rint(pts.reshape(-1,2)).astype(int)
    response = cv.cornerMinEigenVal(crop,5)[p[:,1],p[:,0]]
    return pts.reshape(-1,2)[response>1.5e-5]+np.array([x+.5,y+.5])


def observe_point(x,y,hold,pixel,seed,size,support):
    if (~hold).sum()<6:
        return None
    h,e = fit_point(x[~hold],y[~hold],pixel)
    if h is None:
        return None
    inlier = e <= 2*pixel
    domain = x[~hold][inlier]
    hull = cv.convexHull(np.float32(domain)).reshape(-1,2)
    spread = np.linalg.eigvalsh(np.cov(domain.T))**.5/pixel
    support.update(inliers=int(len(domain)),inlierRatio=float(inlier.mean()),medianError=np.median(e[inlier])/pixel,
                   hull=hull/size,spread=spread)
    if hold.any():
        support["heldOutError"] = np.median(norm(project(h,x[hold])-y[hold]))/pixel
    if (spread.min()<2 or cv.contourArea(hull)<35*pixel**2 or support["medianError"]>1.5
        or (hold.sum()>=3 and support["heldOutError"]>2.)):
        return None
    uv = project(h,seed)/size
    if np.any(uv<0) or np.any(uv>1):
        return None
    return dict(visible=True,confidence=support["inlierRatio"]/(1.+support["medianError"]),
                rawUV=uv,scale=norm(h[:2,0]),axes=orientation(h[:2,0]),
                _sigma=max(.12, support["medianError"])/pixel, support=support)


def surface_patch(gray, size, predicted, bounds):
    """Resample only luma under the projected reference ROI. Coordinates
    stay on the original analysis grid even as the crop moves."""
    l,t,r,b = bounds
    # Preserve the area filter when integer downscaling 4K to the LK grid.
    scale = np.array(gray.shape[::-1]) / size
    offset = np.zeros(2)
    if np.all(scale==np.floor(scale)) and scale.max()>1:
        corners = project(predicted,np.array([[l,t],[r,t],[r,b],[l,b]]))
        left,top = np.maximum(0,np.floor(corners.min(0)-2)).astype(int)
        right,bottom = np.minimum(size,np.ceil(corners.max(0)+2)).astype(int)
        if right>left and bottom>top:
            sx,sy = scale.astype(int)
            gray = cv.resize(gray[top*sy:bottom*sy,left*sx:right*sx],
                             (right-left,bottom-top), interpolation=cv.INTER_AREA)
            offset = np.array([left,top])
            scale = np.ones(2)
    # OpenCV samples integer pixel centers. Cue's pixel centers are at .5.
    sample = np.array([[scale[0],0,-offset[0]-.5],[0,scale[1],-offset[1]-.5],[0,0,1.]]) @ predicted @ np.array(
        [[1.,0.,l+.5],[0.,1.,t+.5],[0.,0.,1.]])
    return cv.warpPerspective(gray,sample,(r-l,b-t),flags=cv.INTER_LINEAR | cv.WARP_INVERSE_MAP)


def register_plane(local, gray, size, bounds, features, predicted, pixel, levels):
    aligned = surface_patch(gray, size, predicted, bounds)
    offset = bounds[:2]
    mapped,valid,_ = flow(local,aligned,features-offset,fb=pixel,error=18.,levels=levels)
    valid &= norm(mapped+offset-features) < 4*pixel
    direct = project(predicted,mapped+offset)
    valid &= ((direct >= .5) & (direct <= size-.5)).all(axis=1)
    return direct,valid


def observe_plane(x,y,hold,pixel,origin,size,support):
    if (~hold).sum()<12 or hold.sum()<2:
        return None
    h,e = fit_plane(x[~hold],y[~hold],pixel)
    if h is None:
        return None
    inlier = e<=2.*pixel
    if inlier.sum()<12:
        return None
    projected = project(np.linalg.inv(origin),x[~hold][inlier])
    quadrants = len(np.unique((projected[:,0]>.5)*1+(projected[:,1]>.5)*2))
    t = h@origin
    w = UNIT@t[2,:2]+t[2,2]
    if not np.isfinite(w).all() or np.min(w)*np.max(w)<=0:
        return None
    quad = project(t,UNIT)
    support.update(inliers=int(inlier.sum()),inlierRatio=float(inlier.mean()),quadrants=quadrants,
                   medianError=np.median(e[inlier])/pixel if inlier.any() else None,
                   heldOutError=np.median(norm(project(h,x[hold])-y[hold]))/pixel,
                   projectedCorners=quad/size)
    if (quadrants<3 or support["medianError"]>2. or
        not (support["heldOutError"]<=2.) or
        not cv.isContourConvex(np.float32(quad)) or
        cv.contourArea(np.float32(quad),oriented=True)*cv.contourArea(
            np.float32(project(origin,UNIT)),oriented=True)<=0):
        return None
    matrix = np.diag([1./size[0],1./size[1],1.])@t
    return dict(visible=True,confidence=support["inlierRatio"]/(1.+support["heldOutError"]),
                H=(matrix/matrix[2,2]).ravel(),support=support)


def prepare(job):
    # When a shot needs both pin tracking and delivery, pass the selected
    # source pictures to the renderer from this decode. Never rotate, scale
    # or convert the cached YUV. Crop coordinates are in the coded raster.
    plan = job.request.get("transport")
    s = job.source
    if not plan or job.request["kind"]!="track_surface" or s.metadata["format"]!="yuv420p":
        return track(job)
    x,y,w,h = plan["crop"]
    ids = plan["ids"]
    slots = {i:n for n,i in enumerate(ids)}
    if (min(x,y)<0 or min(w,h)<=0 or (x|y|w|h)&1 or x+w>s.coded[0] or y+h>s.coded[1]
            or not ids or len(slots)!=len(ids) or not slots.keys()<=job.wanted):
        return track(job)
    stride = w*h*3//2
    payload = job.temp / "frames.yuv"
    with payload.open("wb") as out:
        def save(frame):
            i = s.index[frame.pts]
            if i not in slots or frame.format.name!="yuv420p":
                return
            offset = slots.pop(i)*stride
            if offset!=out.tell():
                out.seek(offset)
            for channel,k in enumerate((1,2,2)):
                plane = s._plane(frame,channel)[y//k:(y+h)//k,x//k:(x+w)//k]
                out.write(np.ascontiguousarray(plane))
        track(job,save)
    if not slots and payload.stat().st_size==stride*len(ids):
        (job.temp / "frames.json").write_text(json.dumps(dict(ids=ids,crop=plan["crop"])),"utf8")
    else:
        payload.unlink()


def track(job,save=None):
    req = job.request
    s = job.source
    is_point = req["kind"]=="track_point"
    size = np.array(s.grid())
    pixel = min(size)/1080.
    seed = np.array(req["seed"])*size if is_point else None
    quad = None if is_point else np.array(req["corners"])*size
    origin = None
    if not is_point:
        if not cv.isContourConvex(np.float32(quad)) or cv.contourArea(np.float32(quad))<256*pixel**2:
            raise VisionFailure("surface_invalid","Choose a nondegenerate cyclic convex quad")
        origin = cv.getPerspectiveTransform(np.float32(UNIT),np.float32(quad))
        w = UNIT@origin[2,:2]+origin[2,2]
        if w.min()*w.max()<=0:
            raise VisionFailure("surface_invalid","Reference crosses a projective horizon")
    # Keep a view of the decoded luma. A full analysis frame is needed
    # only at the reference or to recover after a large inter-frame motion.
    def convert(f):
        if save:
            save(f)
        if is_point or f.format.components[0].bits!=8:
            return s.image(f,tuple(size),gray=True)
        return np.rot90(s._plane(f,0),s.rotation)

    def full(gray):
        if gray.shape[::-1] == tuple(size):
            return np.ascontiguousarray(gray)
        return cv.resize(gray,tuple(size),interpolation=cv.INTER_AREA)

    forward = s.walk(job.ref,job.last,convert)
    _,first = next(forward)
    reference = full(first)
    features = extract(reference,seed,quad,pixel)
    minimum = 6 if is_point else 15
    if len(features)<minimum:
        raise VisionFailure("point_lost" if is_point else "surface_textureless",
            "Too few reliable reference corners",dict(corners=len(features),required=minimum),
            "Choose a textured patch or register a different reference frame.")
    # Withhold before RANSAC. RANSAC outliers are not an independent validation set.
    hold = np.arange(len(features))%5==4
    if is_point and (~hold).sum()<6:
        hold[:] = False
    job.provenance.update(grid=size, normalizedErrors="px at short side 1080",
        precision="uint8 luma, float32 LK, float64 geometry",
        referenceFeatures=len(features), holdOut="every fifth reference feature" if hold.any() else "none",
        inlierRatio="inliers / (correspondences - heldOut)",
        model="Shi-Tomasi, pyramidal LK and RANSAC " + ("similarity" if is_point else "homography"),
        flow={"method":"LK","window":21,"maxLevel":4,"roundTrip":pixel,"units":"analysis grid px"})
    if not is_point:
        l,t = np.maximum(0,np.floor(features.min(axis=0)-48)).astype(int)
        r,b = np.minimum(size,np.ceil(features.max(axis=0)+48)).astype(int)
        bounds = (l,t,r,b)
        local = reference[t:b,l:r]
        job.provenance["flow"].update(alignedLevels=0)
    completed = 0
    for end, step in [(job.last,1),(job.first,-1)]:
        if step<0 and job.ref==job.first:
            continue
        prediction = np.eye(3)
        prev = first
        positions = features.copy()
        alive = np.ones(len(features),bool)
        frames = chain([(job.ref,first)],forward) if step>0 else s.walk(job.ref,end,convert)
        for i,gray in frames:
            if i==job.ref and step<0:
                continue
            support = {}
            result = None
            if not is_point and i!=job.ref:
                # Work directly from reference features every frame. With a
                # stable lock, only sub-window residual motion remains.
                direct, valid = register_plane(local,gray,size,bounds,features,prediction,pixel,0)
                if valid.sum()>=.7*len(features):
                    support.update(correspondences=int(valid.sum()),heldOut=int(hold[valid].sum()))
                    result = observe_plane(features[valid],direct[valid],hold[valid],pixel,origin,size,support)
                    if result and support["heldOutError"]<.55 and support["inlierRatio"]>.9:
                        support["method"] = "aligned"
                        positions[valid], alive = direct[valid], valid
                    else:
                        result = None
            if i!=job.ref and result is None:
                # Large motion or low support. Predict from the previous
                # frame, then re-register the original patch to bound drift.
                guess = positions.copy()
                moved, ok, _ = flow(full(prev),full(gray),positions[alive],fb=pixel,crop=True)
                active = np.flatnonzero(alive)[ok]
                guess[active] = moved[ok]
                if len(active):
                    guess[~alive] += np.median(moved[ok]-positions[active],axis=0)
                consecutive = np.zeros(len(features),bool)
                consecutive[active] = True
                if not is_point:
                    train = consecutive & ~hold
                    if train.sum()>=12:
                        h, inliers = cv.findHomography(features[train],guess[train],cv.RANSAC,2.5*pixel)
                        if h is not None and inliers.sum()>=12:
                            prediction = h
                    direct, valid = register_plane(local,gray,size,bounds,features,prediction,pixel,4)
                    support = {"method":"recovery"}
                else:
                    direct, valid, _ = flow(reference,gray,features,guess,fb=pixel,error=19.,crop=True)
                agreement = norm(direct-guess)<(4.*pixel)
                valid &= agreement | ~consecutive
                support.update(directMatches=int(valid.sum()),stepMatches=len(active))
                positions = guess
                positions[valid] = direct[valid]
                alive = valid
            prev = gray
            if result is None:
                x,y,held = features[alive],positions[alive],hold[alive]
                support.update(correspondences=len(x),heldOut=int(held.sum()))
                if is_point:
                    result = observe_point(x,y,held,pixel,seed,size,support)
                else:
                    result = observe_plane(x,y,held,pixel,origin,size,support)
            if result is not None and not is_point:
                prediction = np.diag([*size,1]) @ result["H"].reshape(3,3) @ np.linalg.inv(origin)
            if result is None:
                reason = "point_lost" if is_point else "surface_lost"
                if i==job.ref:
                    raise VisionFailure(reason,"Insufficient independent reference support",support,
                                        "Select a textured region with support across both axes.")
                result = dict(visible=False,reason=reason,support=support)
            job.result[i] = result
            completed += 1
            job.progress("features",completed)
    if is_point:
        smooth(job.result, s, acceleration=1500., reference=job.ref)
    method = "similarity" if is_point else "plane"
    error = "medianError" if is_point else "heldOutError"
    job.finish("opencv-lk-"+method,limitations=["2D source observation only"],
               confidence_source=f"inlierRatio / (1 + {error})")
