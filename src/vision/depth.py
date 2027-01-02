"""Reference-scaled relative optical depth from the FP32 Depth Anything V2 Small model."""
import hashlib

import cv2 as cv
import numpy as np
from common import VisionFailure
from inference import gpu_queue, session_for


def stabilize(previous, gray, current, alpha, xy, dt):
    """Warp prior inverse depth only across consistent motion and appearance.
    Local image expansion predicts increasing disparity, preserving approach."""
    last, disparity, mask = previous
    grid = gray.shape[::-1]
    a,b = (cv.resize(im, None, fx=.5, fy=.5, interpolation=cv.INTER_AREA) for im in (gray,last))
    flow = cv.calcOpticalFlowFarneback(a, b, None, .5, 2, 9, 2, 5, 1.1, 0)
    back = cv.calcOpticalFlowFarneback(b, a, None, .5, 2, 9, 2, 5, 1.1, 0)
    cycle = flow + cv.remap(back, xy[::2,::2]*.5 + flow, None, cv.INTER_LINEAR)
    coords = xy + cv.resize(flow*2, grid)

    def warp(img):
        return cv.remap(img, coords, None, cv.INTER_LINEAR)

    # A zoom s maps current pixels back to a patch of area 1/s^2.
    grad = cv.GaussianBlur(flow, (0, 0), 2)
    du = cv.Sobel(grad, cv.CV_32F, 1, 0, scale=1/8)
    dv = cv.Sobel(grad, cv.CV_32F, 0, 1, scale=1/8)
    area = cv.resize((1 + du[:,:,0]) * (1 + dv[:,:,1]) - du[:,:,1] * dv[:,:,0], grid)
    prediction = warp(disparity) / np.sqrt(np.maximum(.01, area))
    use = (cv.resize(cv.magnitude(*cv.split(cycle)), grid) < .5) & (cv.absdiff(warp(last), gray) < 18)
    if alpha is not None:
        use &= cv.absdiff(warp(mask), alpha) < .25
    use &= (area > .8) & (area < 1.25) & (np.abs(prediction-current) < .2 * current)
    weight = np.float32(np.exp(-dt / .08))
    return np.where(use, current + weight*(prediction-current), current)


class Background:
    """Fit scene drift to reobserved background and a moving scale witness."""
    def __init__(self, gray, ref, alpha):
        self.gray, self.ref, self.alpha = gray, ref, alpha
        self.gain, self.shift = 1., 0.
        self.edges = cv.morphologyEx(gray, cv.MORPH_GRADIENT, None) >= 10
        # Use coherent features on the upper silhouette, away from arms and
        # shoulders. Their change of angular size is a moving depth observation.
        mask = np.uint8(cv.erode(alpha, np.ones((5,5),np.uint8)) > .97)
        _,y,_,h = cv.boundingRect(mask)
        mask[y+round(.36*h):] = 0
        self.points = cv.goodFeaturesToTrack(gray,80,.01,4,mask=mask)

    def moving(self, gray, current, alpha):
        p = self.points
        if p is None or len(p)<8:
            return None
        q,ok,e = cv.calcOpticalFlowPyrLK(self.gray, gray, p, None, winSize=(11,11), maxLevel=3)
        back,ok2,e2 = cv.calcOpticalFlowPyrLK(gray, self.gray, q, None, winSize=(11,11), maxLevel=3)
        valid = (ok & ok2) > 0
        valid &= (e<15) & (e2<15) & (np.linalg.norm(p-back,axis=2)<1)
        valid &= cv.remap(alpha,q,None,cv.INTER_LINEAR) > .95
        p,q = p[valid],q[valid]
        if len(p)<8:
            return None
        H,inliers = cv.estimateAffinePartial2D(p,q,ransacReprojThreshold=2)
        if H is None or inliers.sum()<max(8,.45*len(p)):
            return None
        keep = inliers.ravel()>0
        p,q = p[keep],q[keep]
        if min(np.ptp(p,axis=0))<10:
            return None
        mag = np.float32(np.hypot(H[0,0],H[1,0]))
        def depth(a, pts):
            return cv.remap(a,pts[:,None,:],None,cv.INTER_LINEAR)
        observed = depth(current,q)
        expected = depth(self.ref,p)*mag
        return observed, expected

    def correct(self, gray, current, alpha, dt):
        # Same-pixel support is only useful while textured background patches
        # still match the reference. Never assume a handheld camera is fixed.
        clear = cv.dilate(cv.max(alpha,self.alpha), np.ones((7,7),np.uint8)) < .01
        difference = cv.blur(cv.absdiff(gray,self.gray), (5,5))
        matches = clear & (difference < 7)
        edges = self.edges & clear
        if np.count_nonzero(matches & edges) < max(32, .7*np.count_nonzero(edges)):
            return current

        # Robust affine fit in inverse depth. A single plane supports gain
        # alone. Discard saturated far predictions and downsample for fitting.
        fit = matches & (self.ref > .02) & (current > .02)
        x,y = current[fit][::4], self.ref[fit][::4]
        if x.size < 32:
            return current
        gain,shift = self.gain,self.shift
        varying = np.std(x) > .02
        for _ in range(2):
            w = 1 / np.maximum(.03, np.abs(x*gain+shift-y))
            mx,my = np.average(x, weights=w), np.average(y, weights=w)
            if varying:
                gain = np.sum(w*(x-mx)*(y-my))/np.sum(w*(x-mx)**2)
                shift = my-gain*mx
            else:
                gain = (my-shift)/mx
        tracked = self.moving(gray,current,alpha)
        if tracked is not None:
            observed,expected = tracked
            gain = np.median((expected-shift)/np.maximum(.01,observed))
        if not (.5 < gain < 2 and abs(shift) < .25):
            return current
        blend = np.float32(1-np.exp(-dt/.1))
        self.gain += blend*(gain-self.gain)
        self.shift += blend*(shift-self.shift)
        corrected = current*self.gain+self.shift
        # Same-surface residuals need local support. Feather out towards
        # disocclusions or moving edges rather than borrowing across a matte.
        # The matching patch is already 5x5. Taper its outer cell once,
        # without mixing the performer back into the verified static plane.
        support = cv.blur(matches.astype(np.float32), (3,3))
        return corrected + clear*support*(self.ref-corrected)


def prepare(job):
    req, source = job.request, job.source
    grid = tuple(max(14, round(d/14)*14) for d in source.grid(longest=294))
    dims = zip(("batch_size", "width", "height"), (1, *grid))
    model = session_for(job, job.models["depth"], dims)
    subject = getattr(job, "subject", None)
    w,h = grid
    xy = np.indices((h,w), np.float32)[::-1].transpose(1,2,0)
    mean = np.float32([.485,.456,.406]) * 255
    scale_rgb = 1 / (np.float32([.229,.224,.225]) * 255)

    def submit(rgb):
        tensor = (rgb - mean) * scale_rgb
        inputs = {"pixel_values": np.ascontiguousarray(tensor.transpose(2,0,1)[None])}
        return gpu_queue.submit(model.run, ["predicted_depth"], inputs)

    def resolve(future):
        disparity = future.result()[0][0]
        if not np.isfinite(disparity).all() or not np.any(disparity>0):
            raise VisionFailure("depth_invalid", "No finite depth prediction")
        return disparity

    def convert(frame):
        return source.image(frame, grid)

    def mask(i):
        if subject:
            return cv.resize(subject.alpha(i),grid,interpolation=cv.INTER_AREA)

    # Pin the gauge to a single source PTS even for independently prepared ranges.
    start, end = job.samples[0]["displayID"], job.samples[-1]["displayID"]
    frames = source.walk(start, end, convert)
    if job.ref == start:
        _, reference = next(frames)
    else:
        _, reference = next(source.walk(job.ref, job.ref, convert))
    ref = resolve(submit(reference))
    ref_alpha = mask(job.ref)
    region = req.get("region", [.25, .25, .5, .5])
    if subject:
        bx,by,bw,bh = map(float,subject.result[job.ref]["core"])
        W,H = source.size
        region = [(bx+.35*bw)/W,(by+.4*bh)/H,.3*bw/W,.25*bh/H]
    x,y,rw,rh = region
    roi = np.s_[int(y*h):round((y+rh)*h), int(x*w):round((x+rw)*w)]
    patch = ref[roi]
    valid = patch>0
    if subject:
        valid &= cv.erode(ref_alpha,None)[roi] > .5
    support = patch[valid]
    if not support.size:
        raise VisionFailure("depth_reference", "Reference region lacks depth support", region)
    scale = float(np.median(support))
    basis = (req["source"]["digest"], source.stream, req["ref"], region, grid, job.provenance["device"])
    job.provenance.update(grid=grid, mode="relative",
                          basisID=hashlib.sha256(repr(basis).encode()).hexdigest(),
                          poseSupport="view", region=region, referencePTS=req["ref"],
                          scaleSource="reference region median disparity", referenceInverseDepth=scale,
                          temporal="bidirectional flow with local scale compensation", farLimit=100)
    if subject:
        job.provenance["anchor"] = "matched static background and robust optical scale from visible subject features"
        background = Background(cv.cvtColor(reference,cv.COLOR_RGB2GRAY),ref/scale,ref_alpha)
    def prediction(i):
        rgb = reference if i == start == job.ref else next(frames)[1]
        return rgb, None if i == job.ref else submit(rgb)

    previous = None
    upcoming = prediction(start)
    for i in range(start, end+1):
        rgb, pending = upcoming
        current = (ref if pending is None else resolve(pending)) / scale
        # Keep one GPU request ahead of flow, gauge fitting and compression.
        if i < end:
            upcoming = prediction(i+1)
        alpha = ref_alpha if i == job.ref else mask(i)
        gray = cv.cvtColor(rgb, cv.COLOR_RGB2GRAY)
        if i != job.ref:
            dt = source.seconds(i)-source.seconds(i-1) if previous else abs(source.seconds(i)-source.seconds(job.ref))
            if subject:
                current = background.correct(gray,current,alpha,dt)
            if previous:
                current = stabilize(previous, gray, current, alpha, xy, dt)
        previous = gray, current, alpha
        if i in job.wanted:
            # Model output is inverse relative depth. Zero is an unbounded far
            # surface, never a foreground occluder or a new normalization point.
            confidence = np.mean(current > .01)
            if not confidence:
                raise VisionFailure("depth_invalid", "No finite surface within the relative depth range", source.pts[i])
            z = 1 / np.maximum(current, np.float32(.01))
            job.result[i] = dict(visible=True, confidence=confidence,
                                 planes=dict(z=job.write_plane(i,z,"z")))
        job.progress("depth", i-start+1, end-start+1)
    job.finish("depth-anything-v2-small", confidence_source="Fraction of pixels closer than the far limit",
               limitations=["Relative view only. No metric calibration or measured world pose.",
                            "Far disparity saturates at Z=100 relative units."])
