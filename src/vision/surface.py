"""Optical surfaces in one camera basis. Unknown samples remain explicit."""
from dataclasses import dataclass

import cv2 as cv
import numpy as np

from camera import project,rays
from geometry import norm
from prior import resize_intrinsics
from transport import Transport


@dataclass
class Layer:
    i: int
    time: float
    raw: np.ndarray
    z: np.ndarray
    sigma: np.ndarray
    normal: np.ndarray
    gray: np.ndarray
    moving: np.ndarray
    matte: np.ndarray | None
    k: np.ndarray
    pose: np.ndarray | None
    face: dict | None


def layer(job,i,gray,raw,normal,report,K,pose,moving,matte,face,relative_uncertainty):
    """Propagate inverse-depth gain covariance, measured reprojection spread
    and held-out disagreement into standard deviation in the common gauge."""
    q0 = np.divide(1.,raw,out=np.zeros_like(raw),where=raw>0.)
    g,b = report["gain"],report["shift"]
    corrected = q0*g+b
    legal = (raw>0.) & (corrected>1e-5)
    z = np.divide(1.,corrected,out=np.zeros_like(raw),where=legal)
    cov = np.asarray(report["covariance"]).reshape(2,2)
    qg = q0*g
    propagated = np.maximum(0.,cov[0,0]*qg*qg+2.*cov[0,1]*qg+cov[1,1])
    held = report["correctedMedianError"]
    if held is not None:
        propagated += min(.20,float(held)*1.4826)**2
    # An unanchored frame never acquires temporal precision from the gain prior.
    observation_sigma = .025 if report["anchored"] else .15
    sigma = np.sqrt((z**2)**2*propagated+z**2*(observation_sigma**2+relative_uncertainty**2))
    size = raw.shape[1::-1]
    kin = resize_intrinsics(K,job.source.size,size)
    return Layer(i,job.source.seconds(i),raw,z,sigma.astype(np.float32),normal,gray,
                 moving,matte,kin,pose,face)


def reprojection(neighbor,center):
    """Reproject static support with a nearest positive camera-Z z-buffer.
    Neither a moving body nor an invalid point participates in this pass."""
    h,w = neighbor.z.shape
    y,x = np.nonzero((neighbor.z>0.) & ~neighbor.moving)
    result = np.zeros_like(center.z)
    if not len(x):
        return result
    xyz = rays(neighbor.k,np.column_stack([x+.5,y+.5]))*neighbor.z[y,x,None]
    relative = center.pose@np.linalg.inv(neighbor.pose)
    view = xyz@relative[:3,:3].T+relative[:3,3]
    points = np.floor(project(center.k,view)).astype(int)
    ok = ((points>=0)&(points<[w,h])).all(axis=1) & (view[:,2]>0.)
    u,v = points[ok].T
    depth = np.full((h,w),np.inf,np.float32)
    np.minimum.at(depth,(v,u),view[ok,2])
    supported = np.isfinite(depth)&(~center.moving)
    result[supported] = depth[supported]
    return result


def transported(neighbor,center):
    """Warp only a compatible measured surface. Never extrapolate through
    a revealed region, a failed round trip or a jump in side membership."""
    if neighbor.pose is not None and center.pose is not None:
        static = reprojection(neighbor,center)
        if not center.moving.any():
            return static
    else:
        static = None
    fields = Transport(neighbor.gray,center.gray)
    candidate, valid = fields.warp(neighbor.z)
    moving,_ = fields.warp(neighbor.moving.astype(np.float32))
    valid &= np.abs(moving-center.moving.astype(np.float32))<.1
    if neighbor.matte is not None and center.matte is not None:
        prior,_ = fields.warp(neighbor.matte)
        valid &= np.abs(prior-center.matte)<.12
    value = np.where(valid,candidate,0.)
    if static is not None:
        value = np.where(center.moving,value,static)
    # A fitted moving face has distinct geometry. Transport a consistent
    # correspondence by its own relative motion even while the camera moves.
    if center.face is not None and neighbor.face is not None:
        a = np.array(neighbor.face["T"]).reshape(4,4)
        b = np.array(center.face["T"]).reshape(4,4)
        relative = b@np.linalg.inv(a)
        center_uv = np.array(center.face["centerUV"])
        size = np.array(value.shape[1::-1])
        pixel = center_uv*size
        radius = center.face.get("radius",0.)*size[0]
        ids = (value>0.) & center.moving
        y,x = np.nonzero(ids)
        keep = (x-pixel[0])**2+(y-pixel[1])**2 < radius**2
        y,x = y[keep],x[keep]
        if len(x):
            disp = cv.resize(fields.backward,tuple(size))*(size/fields.size)
            dest = np.column_stack([x+.5,y+.5])
            source = dest+disp[y,x]
            xyz = rays(neighbor.k,source)*value[y,x,None]
            moved = xyz@relative[:3,:3].T+relative[:3,3]
            err = norm(project(center.k,moved)-dest)
            value[y,x] = np.where((moved[:,2]>0.)&(err<2.*min(size)/1080.),moved[:,2],value[y,x])
    return value


def stabilize(center,neighbors):
    """Fit a robust trend in log Z at actual timestamps. Only observed,
    agreeing neighbors contribute. A source change is never a static prior."""
    z = center.z
    observations = [z]
    times = [0.]
    for adjacent in neighbors:
        if abs(adjacent.i-center.i)>2:
            continue
        measured = transported(adjacent,center)
        agree = (measured>0.) & (z>0.) & (np.abs(measured-z)<.08*z)
        observations.append(np.where(agree,measured,0.))
        times.append(adjacent.time-center.time)
    if len(observations)==1:
        return z,center.sigma
    values = np.stack(observations)
    valid = values>0.
    log = np.log(np.where(valid,values,1.))
    dt = np.array(times,dtype=np.float32)[:,None,None]
    weights = valid.astype(np.float32)
    weights[0] *= 2.
    for _ in range(2):
        t = np.sum(dt*weights,axis=0)
        t2 = np.sum(dt**2*weights,axis=0)
        total = np.sum(weights,axis=0)
        y = np.sum(log*weights,axis=0)
        ty = np.sum(dt*log*weights,axis=0)
        denom = total*t2-t*t
        slope = np.divide(total*ty-t*y,denom,out=np.zeros_like(t),where=denom>1e-9)
        intercept = np.divide(y-slope*t,total,out=log[0].copy(),where=total>0)
        residual = log-intercept-slope*dt
        weights *= np.minimum(1.,.024/np.maximum(.001,np.abs(residual)))
    spread = np.sqrt(np.sum(weights*residual**2,axis=0)/np.maximum(1.,total))
    stabilized = np.where(z>0.,np.exp(intercept),0.)
    sigma = np.hypot(center.sigma,spread*stabilized)
    return stabilized,sigma


def bilateral(z,guide,labels):
    """5×5 joint bilateral on inverse depth with hard discontinuity stops."""
    valid = z>0.
    q = np.divide(1.,z,out=np.zeros_like(z),where=valid)
    gray = guide.astype(np.float32)/255
    h,w = z.shape
    pad = lambda a:np.pad(a,2,mode="edge")
    padded = tuple(map(pad,(z,q,gray,labels)))
    acc = np.zeros_like(q)
    weights = np.zeros_like(q)
    for y in range(5):
        for x in range(5):
            v,r,l,m = [a[y:y+h,x:x+w] for a in padded]
            same = valid & (v>0.) & (np.abs(v-z)<=.06*z) & (m==labels)
            weight = np.exp(-((x-2)**2+(y-2)**2)/8.-(gray-l)**2/(2.*.08**2))*same
            acc += r*weight
            weights += weight
    return np.divide(weights,acc,out=np.zeros_like(z),where=acc>0.)


def extend(data,source,domain,radius):
    """Nearest interior extension within a supported mixed-band neighborhood.
    An opaque foreground never supplies captured background behind itself."""
    value = np.zeros_like(data)
    if not source.any():
        return value
    dist,indices = cv.distanceTransformWithLabels(np.uint8(~source),cv.DIST_L2,5,labelType=cv.DIST_LABEL_PIXEL)
    fill = domain & (dist<=radius)
    value[fill] = data[source][indices[fill]-1]
    return value


def resolve(job,center,neighbors,units):
    z,sigma = stabilize(center,neighbors)
    klass = center.moving
    if center.matte is not None:
        klass = center.matte>=.5
    z = bilateral(z,center.gray,klass)
    grid = job.source.grid(short=540)
    resize = lambda a:cv.resize(a,grid,interpolation=cv.INTER_LINEAR)
    nearest = lambda a:cv.resize(a,grid,interpolation=cv.INTER_NEAREST)
    raw = nearest(center.raw)
    valid = nearest((z>0.).astype(np.uint8))>0
    # Reject interpolation through a step using the nearest side. Within
    # locally smooth support interpolate inverse depth rather than optical Z.
    closest = nearest(z)
    q = resize(np.divide(1.,z,out=np.zeros_like(z),where=z>0.))
    smooth = np.divide(1.,q,out=np.zeros_like(q),where=q>0.)
    corrected = np.where(np.abs(smooth-closest)<.04*closest,smooth,closest)
    noise = np.maximum(resize(sigma),nearest(sigma))
    normals = resize(center.normal)
    length = norm(normals)
    normals = normals/np.maximum(1e-5,length[:,:,None])
    normal_valid = (length>.7)&valid
    planes = {}
    if center.matte is not None:
        alpha = resize(center.matte)
        fg = (alpha>.96)&valid
        bg = (alpha<.04)&valid
        fg = cv.erode(np.uint8(fg),np.ones((3,3),np.uint8))>0
        bg = cv.erode(np.uint8(bg),np.ones((3,3),np.uint8))>0
        foreground = extend(corrected,fg,(alpha>.005)&valid,8.)
        background = extend(corrected,bg,(alpha<.995)&valid,8.)
        chosen = np.where(alpha>=.5,foreground,background)
        supported = chosen>0.
        corrected = np.where(supported,chosen,corrected)
        planes["foregroundZ"] = job.write_plane("foregroundZ",center.i,foreground*units,"f32")
        planes["backgroundZ"] = job.write_plane("backgroundZ",center.i,background*units,"f32")
    difference = cv.dilate(corrected,None)-cv.erode(corrected,None)
    edge = (difference>.06*corrected)&valid
    if center.matte is not None:
        edge |= (alpha>.005)&(alpha<.995)
    normal_valid &= ~edge
    rgba = np.dstack([normals,normal_valid.astype(np.float32)])
    coverage = np.uint8(valid)*255
    planes.update(
        z=job.write_plane("z",center.i,corrected*units,"f32"),
        sigma=job.write_plane("sigma",center.i,noise*units),
        raw=job.write_plane("raw",center.i,raw*units,"f32"),
        boundary=job.write_plane("boundary",center.i,np.uint8(edge)*255,"u8"),
        normal=job.write_plane("normal",center.i,rgba),
        validity=job.write_plane("validity",center.i,coverage,"u8"))
    stats = dict(validFraction=float(valid.mean()),edgeFraction=float(edge.mean()),
                 medianSigma=float(np.median(noise[valid])*units) if valid.any() else None,
                 grid=grid,temporal=[job.source.pts[q.i] for q in neighbors])
    return planes,stats
