"""Independent, bidirectional feature, planar and deformation preparation."""
import cv2 as cv
import numpy as np
from scipy.optimize import least_squares
from common import VisionFailure
from geometry import flow, norm, orientation, project, similarity, smooth

UNIT = np.float64([[0,0], [1,0], [1,1], [0,1]])


def fit_plane(x, y, threshold):
    """Normalized DLT in RANSAC, then symmetric transfer in native units."""
    h, mask = cv.findHomography(x, y, cv.RANSAC, 2.*threshold, maxIters=1200,confidence=.998)
    if h is None or mask.sum()<12:
        return None, None, None
    good = mask.ravel().astype(bool)
    cx = x[good].mean(0)
    cy = y[good].mean(0)
    k = max(1.,norm(x[good]-cx).mean())
    a = np.array([[1/k,0,-cx[0]/k],[0,1/k,-cx[1]/k],[0,0,1.]])
    b = np.array([[1/k,0,-cy[0]/k],[0,1/k,-cy[1]/k],[0,0,1.]])
    normalized = b @ h @ np.linalg.inv(a)
    source, target = project(a,x[good]), project(b,y[good])

    def errors(t, u, v):
        return np.stack([project(t,u)-v,project(np.linalg.inv(t),v)-u],axis=1)

    def objective(p):
        return errors(np.append(p,1.).reshape(3,3),source,target).ravel()*k

    try:
        result = least_squares(objective, (normalized/normalized[2,2]).ravel()[:8],
                               loss="huber", f_scale=threshold, max_nfev=12)
        h = np.linalg.inv(b) @ np.append(result.x,1.).reshape(3,3) @ a
        e = np.sqrt(np.sum(errors(h,x,y)**2,axis=(1,2))*.5)
        cov = np.linalg.pinv(result.jac.T@result.jac) * max(.001, float(np.median(e[good]))**2)
    except (np.linalg.LinAlgError,ValueError):
        return None,None,None
    return h,e,cov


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


def extract(gray, seed, quad, pixel, deform):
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
    limit = 48 if seed is not None else (800 if deform else 320)
    distance = max(2.,(3 if deform else 4)*pixel)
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


def register_plane(reference, current, features, guess, train, previous, pixel):
    """Rotate and foreshorten the *sampling footprint*, not just the LK seed.
    Otherwise even a good motion estimate loses valid points as a roof turns."""
    predicted = None
    if train.sum()>=12:
        predicted, inliers = cv.findHomography(features[train],guess[train],cv.RANSAC,2.5*pixel)
        if predicted is not None and inliers.sum()<12:
            predicted = None
    if predicted is None:
        predicted = previous
    l,t = np.maximum(0,np.floor(features.min(axis=0)-48)).astype(int)
    r,b = np.ceil(features.max(axis=0)+48).astype(int)
    r,b = min(r,current.shape[1]),min(b,current.shape[0])
    local = reference[t:b,l:r]
    # OpenCV warp samples integer pixel centers. Our continuous coordinates use .5.
    sample = np.array([[1.,0.,-.5],[0.,1.,-.5],[0.,0.,1.]]) @ predicted @ np.array(
        [[1.,0.,l+.5],[0.,1.,t+.5],[0.,0.,1.]])
    aligned = cv.warpPerspective(current,sample,(r-l,b-t),
                                 flags=cv.INTER_LINEAR | cv.WARP_INVERSE_MAP)
    mapped,valid,_ = flow(local,aligned,features-[l,t],fb=pixel,error=18.)
    residual = norm(mapped+[l,t]-features)
    valid &= residual < 4*pixel
    return project(predicted,mapped+[l,t]), valid, predicted


def observe_plane(x,y,hold,pixel,origin,size,support):
    if (~hold).sum()<12 or hold.sum()<2:
        return None
    h,e,cov = fit_plane(x[~hold],y[~hold],pixel)
    if h is None:
        return None
    inlier = e<=2.*pixel
    projected = project(np.linalg.inv(origin),x[~hold][inlier])
    quadrants = len(np.unique((projected[:,0]>.5)*1+(projected[:,1]>.5)*2))
    t = h@origin
    quad = project(t,UNIT)
    w = UNIT@t[2,:2]+t[2,2]
    support.update(inliers=int(inlier.sum()),inlierRatio=float(inlier.mean()),quadrants=quadrants,
                   medianError=np.median(e[inlier])/pixel if inlier.any() else None,
                   heldOutError=np.median(norm(project(h,x[hold])-y[hold]))/pixel,
                   projectedCorners=quad/size,covarianceBasis="normalized DLT")
    if (inlier.sum()<12 or quadrants<3 or support["medianError"]>2. or
        support["heldOutError"]>2. or np.min(w)*np.max(w)<=0 or
        not cv.isContourConvex(np.float32(quad)) or
        cv.contourArea(np.float32(quad),oriented=True)*cv.contourArea(
            np.float32(project(origin,UNIT)),oriented=True)<=0):
        return None
    matrix = np.diag([1./size[0],1./size[1],1.])@t
    return dict(visible=True,confidence=support["inlierRatio"]/(1.+support["heldOutError"]),
                H=(matrix/matrix[2,2]).ravel(),covariance=cov.ravel(),support=support)


def prepare(job):
    req = job.request
    s = job.source
    is_point = req["kind"]=="track_point"
    deform = req.get("mode","plane")=="deform"
    if not is_point and req.get("mode","plane") not in ("plane","deform"):
        raise VisionFailure("surface_mode","Expected plane or deform")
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
    convert = lambda f: s.image(f,tuple(size),gray=True)
    _,reference = next(s.walk(job.ref,job.ref,convert))
    features = extract(reference,seed,quad,pixel,deform)
    minimum = 6 if is_point else (64 if deform else 15)
    if len(features)<minimum:
        raise VisionFailure("point_lost" if is_point else "surface_textureless",
            "Too few reliable reference corners",dict(corners=len(features),required=minimum),
            "Choose a textured patch or register a different reference frame.")
    # Withhold before RANSAC. RANSAC outliers are not an independent validation set.
    hold = np.arange(len(features))%5==4
    if is_point and (~hold).sum()<6:
        hold[:] = False
    material = project(np.linalg.inv(origin),features) if origin is not None else None
    job.provenance.update(grid=size, normalizedErrors="px at short side 1080",
        precision="uint8 luma, float32 LK, float64 geometry",
        referenceFeatures=len(features), holdOut="every fifth reference feature" if hold.any() else "none",
        inlierRatio="inliers / (correspondences - heldOut)",
        model="Shi-Tomasi, pyramidal LK and RANSAC " + ("similarity" if is_point else "homography"),
        flow={"method":"LK","window":21,"maxLevel":4,"roundTrip":pixel,"units":"analysis grid px"})
    completed = 0
    for end, step in [(job.last,1),(job.first,-1)]:
        if step<0 and job.ref==job.first:
            continue
        if deform:
            from deform import Grid
            grid = Grid(origin)
        prediction = np.eye(3)
        prev, prev_i = reference,job.ref
        positions = features.copy()
        alive = np.ones(len(features),bool)
        for i,gray in s.walk(job.ref,end,convert):
            if i==job.ref and step<0:
                continue
            support = {}
            if i!=job.ref:
                # Direct reference registration recovers visible texture from a
                # short accidental loss and bounds drift on long stationary shots.
                guess = positions.copy()
                moved, ok, fb = flow(prev,gray,positions[alive],fb=pixel,crop=True)
                active = np.flatnonzero(alive)[ok]
                guess[active] = moved[ok]
                if len(active):
                    guess[~alive] += np.median(moved[ok]-positions[active],axis=0)
                consecutive = np.zeros(len(features),bool)
                consecutive[active] = True
                if not is_point and not deform:
                    direct, valid, prediction = register_plane(
                        reference, gray, features, guess, consecutive & ~hold, prediction, pixel)
                else:
                    direct, valid, _ = flow(reference,gray,features,guess,fb=pixel,error=19.,crop=True)
                agreement = norm(direct-guess)<(4.*pixel)
                valid &= agreement | ~consecutive
                support.update(directMatches=int(valid.sum()),stepMatches=len(active))
                positions = guess
                positions[valid] = direct[valid]
                # For a deforming surface the original template changes with the
                # fabric. Retain cycle-checked incremental observations there.
                alive = valid | consecutive if deform else valid
                prev = gray
            x,y,held = features[alive],positions[alive],hold[alive]
            support.update(correspondences=len(x),heldOut=int(held.sum()))
            result = None
            if is_point:
                result = observe_point(x,y,held,pixel,seed,size,support)
            elif deform:
                if len(x)>=minimum:
                    mesh, meta = grid.solve(material[alive],y,held,s.seconds(i)-s.seconds(prev_i),pixel)
                    support.update(meta)
                    if mesh is not None:
                        mesh["vertices"] = mesh["vertices"]/size
                        result = dict(visible=True,mesh=mesh,support=support)
            else:
                result = observe_plane(x,y,held,pixel,origin,size,support)
                if result is not None:
                    prediction = np.diag([*size,1]) @ result["H"].reshape(3,3) @ np.linalg.inv(origin)
            if result is None:
                reason = "point_lost" if is_point else ("mesh_unsupported" if deform else "surface_lost")
                if i==job.ref:
                    raise VisionFailure(reason,"Insufficient independent reference support",support,
                                        "Select a textured region with support across both axes.")
                result = dict(visible=False,reason=reason,support=support)
            job.result[i] = result
            prev_i = i
            completed += 1
            job.progress("features",completed)
    if is_point:
        smooth(job.result, s, acceleration=1500., reference=job.ref)
    method = "similarity" if is_point else ("arap" if deform else "plane")
    error = "medianError" if is_point else "heldOutError"
    job.finish("opencv-lk-"+method,limitations=["2D source observation only"],
               confidence_source=f"inlierRatio / (1 + {error})")
