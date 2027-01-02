"""Shared geometry in continuous image coordinates. Only the OpenCV boundary
uses integer-centred pixels. Observation noise is always expressed in pixels."""
import cv2 as cv
import numpy as np


def norm(x):
    return np.linalg.norm(x, axis=-1)


def project(matrix, xy):
    p = xy @ matrix[:2, :2].T + matrix[:2, 2]
    return p / (xy @ matrix[2, :2] + matrix[2, 2])[..., None]


def similarity(x, y, weights=None):
    """Weighted least-squares orientation-preserving similarity."""
    weights = np.ones(len(x)) if weights is None else np.asarray(weights)
    w = weights / weights.sum()
    cx, cy = w @ x, w @ y
    u, v = x-cx, y-cy
    den = float(w @ (u*u).sum(axis=1))
    if den < 1e-8:
        raise ValueError("No extent")
    a = float(w @ (u*v).sum(axis=1)) / den
    b = float(w @ (u[:, 0]*v[:, 1]-u[:, 1]*v[:, 0])) / den
    m = np.array([[a, -b], [b, a]])
    t = cy - m @ cx
    return np.array([[a, -b, t[0]], [b, a, t[1]], [0.,0.,1.]])


def orientation(v):
    x, y = v / norm(v)
    return np.array([x,-y,y,x])


def flow(first, second, points, initial=None, fb=1., error=24., crop=False, levels=4):
    """Round-trip checked pyramidal LK. Returns accepted points, support and
    residual separately, so rejected correspondences can never enter RANSAC."""
    if not len(points):
        return points.copy(), np.zeros(0,bool), np.zeros(0)
    h, w = first.shape
    offset = np.zeros(2)
    if crop:
        domain = np.vstack([points, initial]) if initial is not None else points
        x, y = np.maximum(0, np.floor(domain.min(0)-128)).astype(int)
        r, b = np.minimum([w,h], np.ceil(domain.max(0)+128)).astype(int)
        if r-x > 32 and b-y > 32:
            offset = np.array([x,y])
            first, second = first[y:b,x:r], second[y:b,x:r]
    p = np.ascontiguousarray(points-offset-.5, np.float32)
    q = np.ascontiguousarray(initial-offset-.5, np.float32) if initial is not None else None
    options = dict(winSize=(21,21), maxLevel=levels,
                   criteria=(cv.TERM_CRITERIA_EPS | cv.TERM_CRITERIA_COUNT, 30, .01))
    q, status, err = cv.calcOpticalFlowPyrLK(first, second, p, q,
        flags=cv.OPTFLOW_USE_INITIAL_FLOW if initial is not None else 0, **options)
    back, good, _ = cv.calcOpticalFlowPyrLK(second, first, q, p.copy(),
        flags=cv.OPTFLOW_USE_INITIAL_FLOW if initial is not None else 0, **options)
    residual = norm(back-p)
    output = q+offset+.5
    ok = (status.ravel()>0) & (good.ravel()>0) & (err.ravel() < error) & (residual <= fb)
    ok &= ((output >= .5) & (output <= [w-.5,h-.5])).all(axis=1)
    return output, ok, residual


def smooth(samples, source, acceleration=3500., reference=None):
    """Constant velocity filtering followed by RTS smoothing on *observed*
    contiguous runs only. No interpolation into missing samples or across cuts."""
    size = np.array(source.size, float)
    measure = np.eye(4)[:2]
    noise = acceleration * min(size)/1080
    indices = sorted(i for i,q in samples.items() if q["visible"])
    runs = np.split(indices, np.where(np.diff(indices)!=1)[0]+1)
    for run in runs:
        if not len(run):
            continue
        saved = []
        state = np.r_[samples[run[0]]["rawUV"]*size,0.,0.]
        cov = np.diag([1e5,1e5,noise**2,noise**2])
        last = run[0]
        for i in run:
            dt = source.seconds(i)-source.seconds(last)
            last = i
            transition = np.eye(4)
            transition[:2,2:] = np.eye(2)*dt
            power = np.vstack([np.eye(2)*.5*dt**2, np.eye(2)*dt])
            predicted = transition@state
            prior = transition@cov@transition.T + (power@power.T)*noise**2
            pix = np.asarray(samples[i]["rawUV"])*size
            variance = np.eye(2)*max(.0001, samples[i].pop("_sigma")**2)
            if i == reference:
                variance *= 1e-5
            gain = np.linalg.solve(prior[:2,:2]+variance,prior[:2]).T
            state = predicted + gain@(pix-predicted[:2])
            update = np.eye(4) - gain@measure
            cov = update@prior@update.T + gain@variance@gain.T
            saved.append((state, cov, transition, predicted, prior))
        for j in range(len(run)-1, -1, -1):
            i = run[j]
            at, posterior, _, _, _ = saved[j]
            if j < len(run)-1:
                _, _, transition, predicted, prior = saved[j+1]
                gain = np.linalg.solve(prior,transition@posterior).T
                state = at + gain@(state-predicted)
                cov = posterior + gain@(cov-prior)@gain.T
            samples[i].update(uv=samples[i]["rawUV"] if i==reference else state[:2]/size,
                velocity=state[2:]/size,covariance=(cov[:2,:2]/np.outer(size,size)).ravel())
