"""Native, color-guided boundary refinement and signed foreground residuals."""
import cv2 as cv
import numpy as np

from common import VisionFailure


def guided(rgb, initial, radius=8, floor=.00018):
    """Local RGB affine matte regression. Keep chroma even at equal luma."""
    x,y,z = cv.split(rgb.astype(np.float32)/255)
    def mean(a):
        return cv.boxFilter(a,-1,(radius*2+1,radius*2+1))
    mx,my,mz,mp = [mean(v) for v in (x,y,z,initial)]
    xx,yy,zz = mean(x*x)-mx*mx+floor,mean(y*y)-my*my+floor,mean(z*z)-mz*mz+floor
    xy,xz,yz = mean(x*y)-mx*my,mean(x*z)-mx*mz,mean(y*z)-my*mz
    # Cofactors of the symmetric positive-definite covariance matrix.
    a,b,c = yy*zz-yz*yz, xz*yz-xy*zz, xy*yz-xz*yy
    d,e,f = xx*zz-xz*xz, xy*xz-xx*yz, xx*yy-xy*xy
    det = np.maximum(floor**3, xx*a+xy*b+xz*c)
    xp,yp,zp = mean(x*initial)-mx*mp,mean(y*initial)-my*mp,mean(z*initial)-mz*mp
    u,v,w = (a*xp+b*yp+c*zp)/det, (b*xp+d*yp+e*zp)/det, (c*xp+e*yp+f*zp)/det
    return np.clip(mean(u)*x+mean(v)*y+mean(w)*z+mean(mp-u*mx-v*my-w*mz),0.,1.)


def contour(alpha, radius):
    foreground = np.uint8(alpha>.92)
    background = np.uint8(alpha<.08)
    kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE,(2*radius+1,)*2)
    return cv.erode(foreground,kernel),cv.erode(background,kernel)


def native(alpha, frame, s, transform=None, widen=0):
    """Refine edge tiles at native resolution, preserving exact interiors.
    Inference and regression both have full halos. Cosine windows overlap to
    avoid introducing a tile line in the propagated boundary."""
    w,h = s.size
    factor = max(1.,w/alpha.shape[1])
    fg,bg = contour(alpha,6+min(16,int(widen)))
    unk = 1-fg-bg
    result = cv.resize(alpha,(w,h),interpolation=cv.INTER_LINEAR)
    result = np.clip(result,0.,1.)
    if not unk.any():
        return result
    rgb = s.image(frame)
    mask = cv.resize(fg.astype(np.float32)+.5*unk,(w,h),interpolation=cv.INTER_NEAREST)
    target = mask==.5
    result[~target] = mask[~target]
    side, halo = (1024,64) if transform else (384,40)
    overlap = 32
    inner = side-2*halo
    step = inner-overlap
    acc = np.zeros_like(result)
    denominator = np.zeros_like(result)
    # Work in rectangles padded by reflection only at the outside of the source.
    ramp = .5-.5*np.cos(np.pi*(np.arange(overlap,dtype=np.float32)+.5)/overlap)
    window = np.ones(inner,np.float32)
    window[:overlap],window[-overlap:] = ramp,ramp[::-1]
    weights = np.outer(window,window)
    for y in range(0,h,step):
        for x in range(0,w,step):
            h0,w0 = min(inner,h-y),min(inner,w-x)
            area = np.s_[y:y+h0,x:x+w0]
            if not target[area].any():
                continue
            l,t = x-halo,y-halo
            b,r = t+side,l+side
            def tile(data):
                crop = data[max(0,t):b,max(0,l):r]
                return cv.copyMakeBorder(crop,max(0,-t),max(0,b-h),
                                         max(0,-l),max(0,r-w),cv.BORDER_REFLECT_101)
            if transform:
                refined = transform.run(tile(rgb),tile(mask))
            else:
                prior = tile(result)
                cue = guided(tile(rgb),prior,radius=round(7*factor))
                # Use robust regression to snap sustained semantic gradients
                # while retaining subpixel wisps already present in RVM.
                strength = np.clip(np.abs(cue-prior)*2+.34,.34,.88)
                refined = prior+strength*(cue-prior)
            wt = weights[:h0,:w0]
            acc[area] += refined[halo:halo+h0,halo:halo+w0]*wt
            denominator[area] += wt
    result[target] = acc[target]/denominator[target]
    result[result<.005]=0.
    result[result>.995]=1.
    return result


def nearest_guides(alpha, x, y, foreground, radius):
    """Gather same-side interior candidates along and beside the boundary
    normal. The nearest connected seed sets the preferred direction."""
    side = alpha>=.995 if foreground else alpha<=.005
    # Tiny interior islands are usually quantized edge samples, not reliable
    # color guides. Erode one native pixel before the nearest-side lookup.
    side = cv.erode(side.astype(np.uint8),np.ones((3,3),np.uint8))>0
    if not side.any():
        return np.repeat(x[:,None],3,axis=1),np.repeat(y[:,None],3,axis=1),np.zeros(len(x),bool)
    # The labelled chamfer transform indexes seed pixels in raster order.
    distance,labels = cv.distanceTransformWithLabels(np.uint8(~side),cv.DIST_L2,5,
                                                       labelType=cv.DIST_LABEL_PIXEL)
    idx = np.flatnonzero(side)
    closest = idx[labels[y,x]-1]
    h,w = alpha.shape
    yy,xx = np.divmod(closest,w)
    length = np.maximum(1.,distance[y,x])
    valid = length<=radius
    # Offset inward so gradients within the band never count as an interior.
    dx,dy = (xx-x)/length,(yy-y)/length
    xx,yy = xx[:,None],yy[:,None]
    offset = np.array([-2.,0.,2.],np.float32)
    gx = np.clip(np.rint(xx+1.5*dx[:,None]-dy[:,None]*offset).astype(int),0,w-1)
    gy = np.clip(np.rint(yy+1.5*dy[:,None]+dx[:,None]*offset).astype(int),0,h-1)
    keep = side[gy,gx]
    return np.where(keep,gx,xx),np.where(keep,gy,yy),valid


def separate(color, a, foreground, background, wf, wb):
    """Regularized 2×2 color solve with an exact reconstruction projection.
    Returns a*(F-I). The opposite residual reconstructs b*B without division."""
    b = 1.-a
    det = a*a*wb + b*b*wf + wf*wb
    mismatch = color - a*foreground - b*background
    f = foreground + a*wb/det*mismatch
    g = background + b*wf/det*mismatch
    remainder = (color-a*f-b*g)/(a*a+b*b)
    f += a*remainder
    g += b*remainder
    return a*(f-color),f,g


def refine_alpha(image,a,fg,bg,supported,wf,wb):
    """Use guide separation to reject color-inconsistent fractional coverage.
    At nearly equal foreground and background colors the image cannot identify
    alpha. Preserve the measured matte there and expose the uncertainty."""
    d = fg-bg
    contrast = np.sum(d*d,axis=-1,keepdims=True)
    projected = np.clip(np.sum((image-bg)*d,axis=-1,keepdims=True)/np.maximum(.0001,contrast),0.,1.)
    residual = np.linalg.norm(image-(bg+projected*d),axis=-1,keepdims=True)
    support = np.minimum(1., np.sqrt(wf*wb)/.045)
    confidence = np.clip((contrast-.004)/.025,0.,1.) * np.exp(-(residual/.085)**2)
    weight = np.minimum(.86,confidence*support)*supported[:,None]
    mismatch = np.abs(a-projected)
    weight *= np.where(mismatch>.82, .12, 1.)
    corrected = a + weight*(projected-a)
    return np.where(corrected<.004,0.,np.where(corrected>.996,1.,corrected))


def packet(job, frame, i, matte, confidence):
    s = job.source
    h,w = matte.shape
    rgba = np.zeros((h,w,4),np.float16)
    rgba[:,:,3] = matte.astype(np.float16)
    y,x = np.nonzero((matte>0)&(matte<1))
    quality = np.uint8(np.clip(cv.resize(confidence,(w,h)),0.,1.)*255+.5)
    details = dict(edgePixels=len(x),uncertain=0,maxError=0.,maxStoredColorError=0.)
    if len(x):
        image = s.linear_at(frame,x,y)
        radius = max(20.,52.*min(w,h)/1080.)
        def gather(foreground):
            gx,gy,valid = nearest_guides(matte,x,y,foreground,radius)
            samples = s.linear_at(frame,gx,gy)
            value = np.median(samples,axis=1)
            spread = np.median(np.linalg.norm(samples-value[:,None,:],axis=-1),axis=1,keepdims=True)
            return value,valid,np.maximum(.012,.12/(1+30*spread))*np.where(valid[:,None],1.,.2)
        f0,fok,wf = gather(True)
        b0,bok,wb = gather(False)
        # Solve using the very alpha that will be stored in the packet.
        a = rgba[y,x,3:4].astype(np.float32)
        if "vitmatte" not in job.models:
            corrected = refine_alpha(image,a,f0,b0,fok&bok,wf,wb)
            rgba[y,x,3:4] = corrected.astype(np.float16)
            a = rgba[y,x,3:4].astype(np.float32)
        b = 1.-a
        residual,f,g = separate(image,a,f0,b0,wf,wb)
        plausible = np.max(np.abs(image-a*f0-b*b0),axis=1)<.36
        valid = fok & bok & plausible
        rgba[y,x,:3] = residual
        quality[y[~valid],x[~valid]] = np.minimum(quality[y[~valid],x[~valid]],32)
        stored = rgba[y,x,:3].astype(np.float32)
        contribution = image*a+stored
        background = image*b-stored
        details.update(uncertain=int((~valid).sum()),maxError=np.max(np.abs(contribution+background-image)),
                       maxStoredColorError=np.max(np.abs(contribution-a*f)),minResidual=stored.min(),
                       maxResidual=stored.max(),coveragePercent=float(np.mean(matte)*100))
        if (~valid).any():
            low = [int(np.min(x[~valid])),int(np.min(y[~valid]))]
            high = [int(np.max(x[~valid])+1),int(np.max(y[~valid])+1)]
            details["uncertainBounds"] = [low[0]/w,low[1]/h,high[0]/w,high[1]/h]
        if details["maxError"]>2e-6:
            raise VisionFailure("edge_reconstruction","Premultiplied edge colors failed to recombine",details)
    planes = dict(matte=job.write_plane("matte",i,rgba),confidence=job.write_plane("confidence",i,quality,"u8"))
    return planes,details
