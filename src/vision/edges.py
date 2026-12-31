"""Native, color-guided boundary refinement and signed foreground residuals."""
import cv2 as cv
import numpy as np

from common import VisionFailure


# Use the same image noise floor as the native guided matte. The variance
# of a difference of two independent samples is twice the sample variance.
COLOR_FLOOR = .00018


def ownership(rgb, rgba):
    """Find conflicting sides on one connected, unresolved image surface.

    Use the very same RGB lattice as the provider. Only a fully interior
    neighborhood votes. The two-cell band on each side is the support of
    native()'s color regression, regardless of final output resolution.
    """
    grid = rgb.shape[1::-1]
    # Nonnegative binary16 values have the same ordering as their bits.
    a = cv.extractChannel(rgba.view("u2"), 3)
    bits = lambda v: int(np.float16(v).view("u2"))
    core = cv.boundingRect(cv.compare(a, bits(.5), cv.CMP_GE))
    result = dict(core=core if core[2] else None, runs=[])

    def endpoint(level, side):
        mask = cv.compare(a, bits(level), side)
        return cv.resize(mask, grid, interpolation=cv.INTER_AREA)

    opaque = endpoint(.92, cv.CMP_GT)
    clear = endpoint(.08, cv.CMP_LT)
    front = cv.erode(opaque, None) == 255
    back = cv.erode(clear, None) == 255
    r, g, b = cv.split(cv.morphologyEx(rgb, cv.MORPH_GRADIENT, None))
    coherent = cv.max(cv.max(r, g), b) <= round(255*np.sqrt(2*COLOR_FLOOR))
    # A long route through the person's opaque interior does not witness
    # the local transition. Nor can isolated edge pixels certify a side.
    def interior(side):
        return cv.erode(np.uint8(side), None, iterations=2) != 0
    deep = interior(front)
    n, labels = cv.connectedComponents(np.uint8(coherent & ~deep), connectivity=4)

    def witnessed(side):
        return np.bincount(labels[side], minlength=n) >= 3*3

    conflict = witnessed(front & ~deep) & witnessed(back & ~interior(back))
    conflict[0] = False
    if not conflict.any():
        return result
    disputed = conflict[labels]
    # A fully clear pocket has no color residual. Include the whole pocket
    # connected to the disputed transition, never every hole in a matte or
    # all of the exterior. The source contour already bounds open regions.
    count, ids = cv.connectedComponents(np.uint8(clear > 127), connectivity=4)
    pockets = np.zeros(count, bool)
    pockets[ids[disputed & back]] = True
    pockets[0] = False
    pockets[ids[[0, -1], :]] = False
    pockets[ids[:, [0, -1]]] = False
    disputed |= pockets[ids]

    # Exact disjoint native row runs in xywh. Opaque texels cannot leak.
    mask = cv.resize(np.uint8(disputed), a.shape[::-1], interpolation=cv.INTER_NEAREST_EXACT)
    mask[a == bits(1)] = 0
    y, x = np.nonzero(np.diff(np.pad(mask, ((0, 0), (1, 1))), axis=1))
    result["runs"] = np.column_stack((x[::2], y[::2], x[1::2]-x[::2], np.ones(len(x)//2, int))).tolist()
    return result


def guided(rgb, initial, radius=8, floor=COLOR_FLOOR):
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


def native(alpha, frame, s, widen=0):
    """Use native color to refine only the model's mixed samples.

    A trimap halo supplies context. It is not permission to put background
    texture in the foreground, or to punch holes in a fully opaque face.
    Both box-filter passes read the same prior across tile boundaries.
    """
    w,h = s.size
    factor = max(1.,w/alpha.shape[1])
    fg,bg = contour(alpha,6+min(16,int(widen)))
    unk = 1-fg-bg
    result = cv.resize(alpha,(w,h),interpolation=cv.INTER_LINEAR)
    result = np.clip(result,0.,1.)
    mask = cv.resize(fg.astype(np.float32)+.5*unk,(w,h),interpolation=cv.INTER_NEAREST)
    result[mask==0] = 0.
    result[mask==1] = 1.
    mixed = (result>=.005) & (result<=.995)
    if mixed.any():
        rgb = s.image(frame)
        prior = result.copy()
        # Two prediction-grid samples on each side of a transition. A
        # guided filter has two means, so its support extends twice as far.
        radius = round(2*factor)
        halo,side = 2*radius,320
        for y in range(0,h,side):
            for x in range(0,w,side):
                keep = mixed[y:y+side,x:x+side]
                if not keep.any():
                    continue
                t,l = max(0,y-halo),max(0,x-halo)
                region = np.s_[t:y+side+halo,l:x+side+halo]
                cue = guided(rgb[region],prior[region],radius)
                inside = cue[y-t:y-t+keep.shape[0],x-l:x-l+keep.shape[1]]
                result[y:y+side,x:x+side][keep] = inside[keep]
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


def local_plate(s,frame,x,y,matte):
    """Test spatial support independently of the candidate foreground color.

    A hair tip can be a long way from any clean foreground. To use the
    background alone, require a patch of consistent measured clean pixels,
    rather than extrapolating an isolated nearest color across texture.
    """
    gx,gy,near = nearest_guides(matte,x,y,False,max(24,68*min(s.size)/1080.))
    offset = np.arange(-15,16,5)
    dx,dy = np.meshgrid(offset,offset)
    valid = np.zeros(len(x),bool)
    color = np.zeros((len(x),3),np.float32)
    for start in range(0,len(x),4096):
        sl = slice(start,start+4096)
        u = np.clip(gx[sl,1:2]+dx.ravel(),0,matte.shape[1]-1)
        v = np.clip(gy[sl,1:2]+dy.ravel(),0,matte.shape[0]-1)
        clean = matte[v,u]<=.005
        samples = s.linear_at(frame,u,v)
        # At a corner a larger patch may span two different surfaces. Use a
        # smaller neighborhood only if it too has independent clean support.
        for radius in (15,10):
            region = clean & (np.maximum(np.abs(dx),np.abs(dy)).ravel()<=radius)
            ordered = np.sort(np.where(region[:,:,None],samples,np.inf),axis=1)
            guide = ordered[np.arange(len(u)),region.sum(axis=1)//2]
            consistent = (np.linalg.norm(samples-guide[:,None,:],axis=2)<.055) & region
            support = consistent.sum(axis=1)
            use = ~valid[sl] & near[sl] & (support>=8) & (support>=.8*region.sum(axis=1))
            color[sl][use] = (samples[use]*consistent[use,:,None]).sum(axis=1)/support[use,None]
            valid[sl] |= use
    return valid,color


def packet(job, frame, i, matte, confidence, rgb):
    s = job.source
    h,w = matte.shape
    if ((w,h)!=s.size or not np.isfinite(matte).all() or not np.isfinite(confidence).all()
            or matte.min()<0. or matte.max()>1. or not (matte>.5).any()):
        raise VisionFailure("matte_gap","No valid native subject matte at this presentation",i)
    rgba = np.zeros((h,w,4),np.float16)
    rgba[:,:,3] = matte.astype(np.float16)
    # The sum of the two stored premultiplied colors must equal the original
    # linear source exactly. Store one signed correction for both sides.
    validity = np.full((h,w),255,np.uint8)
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
        corrected = refine_alpha(image,a,f0,b0,fok&bok,wf,wb)
        rgba[y,x,3:4] = corrected.astype(np.float16)
        a = rgba[y,x,3:4].astype(np.float32)
        b = 1.-a
        residual,f,g = separate(image,a,f0,b0,wf,wb)
        plausible = np.max(np.abs(image-a*f0-b*b0),axis=1)<.36
        valid = (bok | (a[:,0]<.08)) & (fok | (b[:,0]<.08)) & plausible
        weak = np.flatnonzero(~valid)
        if weak.size:
            ok,bg = local_plate(s,frame,x[weak],y[weak],matte)
            ids = weak[ok]
            bg = bg[ok]
            # With a known clean plate, B is measured and only F remains
            # unknown. Enforce the smallest alpha consistent with F in [0,1].
            observed = image[ids]
            lower = np.maximum((bg-observed)/np.maximum(bg,.001),
                               (observed-bg)/np.maximum(1.-bg,.001)).max(axis=1)
            corrected = np.clip(np.maximum(a[ids,0],lower),0.,1.)
            rgba[y[ids],x[ids],3] = corrected
            a[ids,0] = rgba[y[ids],x[ids],3]
            b[ids] = 1.-a[ids]
            f[ids] = (observed-b[ids]*bg)/np.maximum(a[ids],1e-6)
            valid[ids] = True
            details["plateGuided"] = len(ids)
        visible = (a[:,0]>0.) & (a[:,0]<1.)
        # Project to the nearest physically possible pair. A noisy guide
        # must never introduce negative premultiplied light at a cutout.
        low,high = np.minimum(image,0.),np.maximum(image,1.)
        fg = np.clip(a*f, np.maximum(a*low,image-b*high), np.minimum(a*high,image-b*low))
        residual = fg-a*image
        residual[~visible] = 0.
        rgba[y,x,:3] = residual
        quality[y[visible & ~valid],x[visible & ~valid]] = np.minimum(quality[y[visible & ~valid],x[visible & ~valid]],32)
        unsupported = visible & (~valid | (quality[y,x]<16))
        validity[y[unsupported],x[unsupported]] = 0
        stored = rgba[y,x,:3].astype(np.float32)
        contribution = image*a+stored
        background = image*b-stored
        details.update(uncertain=int((~valid).sum()),maxError=np.max(np.abs(contribution+background-image)),
                       maxStoredColorError=np.max(np.abs(contribution-fg)),minResidual=stored.min(),
                       maxResidual=stored.max(),coveragePercent=float(np.mean(matte)*100))
        if (~valid).any():
            low = [int(np.min(x[~valid])),int(np.min(y[~valid]))]
            high = [int(np.max(x[~valid])+1),int(np.max(y[~valid])+1)]
            details["uncertainBounds"] = [low[0]/w,low[1]/h,high[0]/w,high[1]/h]
        if details["maxError"]>2e-6:
            raise VisionFailure("edge_reconstruction","Premultiplied edge colors failed to recombine",details)
    validity[rgba[:,:,3]==1.] = 128
    quality_info = dict(encoding="linear-opposite-residual-v1",
                        ownership=ownership(rgb,rgba),
                        unsupported=int(np.count_nonzero(validity==0)),
                        opaque=int(np.count_nonzero(validity==128)))
    if quality_info["unsupported"]:
        # Conservative native rectangles let the planner reject unsupported
        # insertions before allocating a GPU or opening an output file.
        count,_,stats,_ = cv.connectedComponentsWithStats(np.uint8(validity==0),8)
        quality_info["gaps"] = stats[1:,:4].tolist()
    details["separation"] = quality_info
    details["confidence"] = float(quality.mean()/255.)
    planes = dict(matte=job.write_plane("matte",i,rgba),confidence=job.write_plane("confidence",i,quality,"u8"),
                  validity=job.write_plane("validity",i,validity,"u8"))
    return planes,details
