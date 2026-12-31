"""python tests/core-edge.py _test/runs/core-witness-<run> (after --png)."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import zlib

import cv2 as cv
import numpy as np

cv.setNumThreads(2)
root = Path(sys.argv[1])
control = json.loads((root / 'control.json').read_text())
first, end = control['first'], control['end']
srgb = np.arange(256, dtype=np.float32)/255
linear = np.where(srgb <= .04045, srgb/12.92, ((srgb+.055)/1.055)**2.4)
y, x = np.mgrid[:1920, :1080].astype('f')
luma = np.float32([.2126, .7152, .0722])


def packet(desc):
    data = (root/'desk/vision'/desc['path']).read_bytes()
    assert hashlib.sha256(data).hexdigest() == desc['digest']
    bits = np.frombuffer(zlib.decompress(data), '<f2' if desc['dtype']=='f16' else 'u1')
    return bits.reshape(1920, 1080, desc['channels'])


def subject(label):
    project = json.loads((root/f'requests/{label}-head.reply.json').read_text())['result']
    digest = project['bindings']['speaker'][-1]
    blob = project['artifacts'][digest]['blob']
    manifest = json.loads((root/'desk/blobs'/f'{blob}.json').read_text())
    assert manifest['digest']==digest
    return manifest


def recovered_pixels():
    before,after = subject('desk'),subject('temporal')
    for key in ['source','ref','size','timeBase','method']:
        assert before[key]==after[key]
    assert after['provenance']['temporalEdges']['parent']==before['digest']
    assert after['provenance']['temporalEdges']['key']==before['key']
    changes = {}
    for old,new in zip(before['samples'],after['samples'],strict=True):
        for key in ['pts','displayID','visible','reason']:
            assert old.get(key)==new.get(key)
        if not old['visible'] or old['planes']==new['planes']:
            continue
        # Preserve the immutable parent and every unknown that lacks the
        # two independent reconstruction witnesses. Audit changes to the
        # originally accepted boundary separately from genuine recoveries.
        m,n = [packet(v['planes']['matte']) for v in [old,new]]
        a,b = [packet(v['planes']['validity'])[:,:,0] for v in [old,new]]
        changed = (a==0) & (b!=0)
        assert (b[changed]==255).all() and not ((b==0)&(a!=0)).any()
        assert np.array_equal(m[b==0],n[b==0])
        revised = (m.view('u8')[:,:,0]!=n.view('u8')[:,:,0]) & (a!=0)
        inner = cv.erode(np.uint8(a==128),None).astype(bool)
        assert not revised[inner].any() and np.array_equal(m[inner],n[inner])
        assert not n[b==128,:3].any() and (n[b==128,3]==1.).all()
        assert (n[(a==128)&revised,3]==0).all()
        assert new['separation']['opaque']==(b==128).sum()
        assert new['planes']['confidence']==old['planes']['confidence']
        assert np.all((n[changed,3]>0)&(n[changed,3]<1))
        assert old['separation']['unsupported']-new['separation']['unsupported']==changed.sum()
        witness = new['support']['temporalEdges']
        assert witness['recovered']==changed.sum()
        assert witness['pts']==[new['pts']-1000,new['pts']+1000]
        assert witness['refit']==revised.sum()
        assert witness['strands']==(revised & (m[:,:,3]==0)).sum()
        assert witness['overRange']==(revised & (a==128)).sum()
        if changed.any():
            changes[new['pts']] = dict(witness=witness,xy=np.argwhere(changed)[:,::-1].tolist())
    assert sum(len(c['xy']) for c in changes.values())==after['provenance']['temporalEdges']['recovered']
    # Distinct eroded guides support this hand sample. A nearby point at
    # (282,1070) only had duplicate coordinates and must stay unknown.
    assert changes[590000]['xy']==[[282,1066]]
    assert changes[590000]['witness']['maxGuideError']<.055
    return changes


def originals():
    # Desk is fixed 30/1, time base 1/30000, left-sited 4:2:0, limited BT.709.
    # Decode luma and chroma directly to avoid folding PNG quantization into the split.
    cmd = ['ffmpeg','-v','error','-threads','2','-ss',str((450+first)/30),
           '-i','_test/sample video to edit (3).mp4','-an','-frames:v',str(end-first),
           '-pix_fmt','yuv420p','-f','rawvideo','-']
    with subprocess.Popen(cmd,stdout=subprocess.PIPE) as decoder:
        def chroma():
            c = np.frombuffer(decoder.stdout.read(960*540),'u1').reshape(960,540)
            return cv.remap((c.astype('f')-128)/224, x/2, y/2-.25, cv.INTER_LINEAR,
                            borderMode=cv.BORDER_REPLICATE)
        for frame in range(first,end):
            code = np.frombuffer(decoder.stdout.read(1920*1080),'u1').reshape(1920,1080)
            Y = (code.astype('f')-16)/219
            u,v = chroma(),chroma()
            rgb = np.stack([Y+1.5748*v,Y-.187324*u-.468124*v,Y+1.8556*u],axis=-1)
            yield frame,np.where(rgb<.081,rgb/4.5,((rgb.clip(0)+.099)/1.099)**(1/.45))
        assert decoder.wait()==0


def errors(e):
    return dict(meanAbs=abs(e).mean(),signed=e.mean(),p99=np.percentile(abs(e),99),
                min=e.min(),max=e.max())


previous = {}


def temporal(name,clean,alpha,measured,signed,mixed):
    gray = cv.cvtColor(clean,cv.COLOR_RGB2GRAY)
    prior = previous.get(name)
    previous[name] = gray,alpha,measured,signed
    if prior is None:
        return None
    old,a,m,s = prior
    # Independently register the clean crop in both directions. A hand
    # revealing new background must not be scored as a stationary contour.
    flow = lambda x,y: cv.calcOpticalFlowFarneback(x,y,None,.5,3,21,4,5,1.2,0)
    motion = flow(gray,old)
    h,w = mixed.shape
    X,Y = x[:h,:w]+motion[:,:,0],y[:h,:w]+motion[:,:,1]
    warp = lambda data: cv.remap(data,X,Y,cv.INTER_LINEAR)
    ok = mixed & (X>1)&(X<w-2)&(Y>1)&(Y<h-2)
    ok &= np.linalg.norm(motion+warp(flow(old,gray)),axis=-1)<1
    assert ok.sum()>100
    return dict(samples=ok.sum(),motionPxP90=np.percentile(np.linalg.norm(motion[ok],axis=-1),90),
                alphaChange=errors((alpha-warp(a))[ok]),insertAlphaChange=errors((measured-warp(m))[ok]),
                signedDrift={label:errors((z-warp(s[label]))[ok]) for label,z in signed.items()})


def local_guides(clean,alpha,images,mixed):
    # This is a diagnostic proxy for physical fringe, not ground truth. Estimate
    # two local colours using only the clean PNG and eroded endpoint labels.
    # Keep high contrast, two-sided patches whose RGB line describes the source.
    def guide(mask):
        weight = cv.erode(mask.astype('f'),None)
        average = lambda v: cv.boxFilter(v,-1,(31,31),borderType=cv.BORDER_CONSTANT)
        amount = average(weight)
        return average(clean*weight[:,:,None])/amount.clip(1e-5)[:,:,None], amount>.025
    fg,front = guide(alpha==1)
    bg,back = guide(alpha==0)
    axis = fg-bg
    distance = (axis*axis).sum(axis=-1)
    a = (((clean-bg)*axis).sum(axis=-1)/distance.clip(1e-5)).clip(0,1)
    fit = a[:,:,None]*axis+bg
    ok = front & back & (distance>.04) & (abs(fit-clean).max(axis=-1)<.04) & mixed
    # Enclosed low-alpha components are review candidates, not automatically
    # holes in the subject: a loop of hair can enclose real background.
    _,labels = cv.connectedComponents(np.uint8(alpha<.5))
    border = np.unique(np.concatenate([labels[0],labels[-1],labels[:,0],labels[:,-1]]))
    enclosed = (alpha<.5) & ~np.isin(labels,border)
    result = dict(samples=ok.sum(),interiorCandidates=enclosed.sum())
    if not ok.any():
        return result
    for label,image,fill in images:
        estimate = fg*a[:,:,None]+(1-a[:,:,None])*fill
        err = (linear[image]-estimate)@luma
        width = 2*cv.distanceTransform(np.uint8(ok & (abs(err)>.05)),cv.DIST_L2,5).max()
        result[label] = dict(luminance=errors(err[ok]),fringeDiameterPx=width)
    return result


def audit_region(name, box, source, images, matte, validity):
    left,top,right,bottom = box
    area = np.s_[top:bottom,left:right]
    clean,dark,light = [im[area] for im in images]
    rgb = source[area]
    a = matte[area][:,:,3].astype('f')
    r = matte[area][:,:,:3].astype('f')
    mixed = (a>0)&(a<1)
    assert mixed.sum()>100 and (a==1).any() and (a==0).any()
    assert validity[area].all() and not r[~mixed].any()
    foreground = rgb*a[:,:,None]+r
    background = rgb*(1-a[:,:,None])-r
    recombined = abs(foreground+background-rgb).max()
    assert recombined<2e-6
    observed = 1-((linear[light]-linear[dark])@luma)
    report = dict(mixed=mixed.sum(),opaque=(a==1).sum(),wall=(a==0).sum(),
                  recombinedMax=recombined,alpha=errors((observed-a)[mixed]),
                  measuredReconstruction=errors((linear[dark]+background-rgb)[mixed]))
    # Record the strongest mixed highlight on black to distinguish a bright
    # source or a matte error from a disagreement in the actual compositor.
    i,j = np.unravel_index(np.argmax(np.where(mixed,linear[dark]@luma,-1)),mixed.shape)
    report['peakOnBlack'] = dict(x=j+left,y=i+top,alpha=a[i,j],clean=clean[i,j].tolist(),
                                 dark=dark[i,j].tolist(),light=light[i,j].tolist())
    signed = {}
    inserts = [('dark',dark,0),('light',light,1)]
    report['cleanGuideProxy'] = local_guides(linear[clean],a,inserts,mixed)
    for label,image,fill in inserts:
        assert np.array_equal(image[a==1],clean[a==1])
        expected = foreground+(1-a[:,:,None])*fill
        delta = linear[image]-expected.clip(0,1)
        naive = (expected-r).clip(0,1)
        assert abs(delta[mixed]).mean()<.004
        assert abs(delta[mixed]).mean()*3<abs((linear[image]-naive)[mixed]).mean()
        signed[label] = delta@luma
        # Compare high-frequency detail on the native edge and measure any
        # connected band wider than the output quantization budget.
        high = lambda im: cv.Laplacian(im@luma,cv.CV_32F)[mixed]
        target,actual = high(expected.clip(0,1)),high(linear[image])
        bright = np.uint8(mixed & (abs(signed[label])>.01))
        halo = 2*cv.distanceTransform(bright,cv.DIST_L2,5).max()
        report[label] = dict(error=errors(delta[mixed]),haloDiameterPx=halo,
                             detailCorrelation=np.corrcoef(target,actual)[0,1],
                             alphaOnlyMAE=abs((linear[image]-naive)[mixed]).mean(),
                             clippedPixels=(mixed & (expected!=expected.clip(0,1)).any(axis=-1)).sum())
        assert report[label]['detailCorrelation']>.98
    report["temporal"] = temporal(name,clean,a,observed,signed,mixed)
    if report["temporal"]:
        assert all(v["meanAbs"]<.004 for v in report["temporal"]["signedDrift"].values())
    return report

outside = np.ones((1920,1080),bool)
for left,top,right,bottom in control['boxes'].values():
    outside[top:bottom,left:right] = False
changes = recovered_pixels() if control['revisions']['clean']!=13 else {}
frames = {}
for frame,source in originals():
    obs = json.loads((root/f'requests/sample-{frame}.reply.json').read_text())['result']
    assert obs['source']['pts']==(450+frame)*1000
    matte,validity = [packet(obs['planes'][slot]) for slot in ['matte','validity']]
    if obs['pts'] in changes:
        change = changes[obs['pts']]
        # Keep packet-level reconstruction separate from any rendered claim.
        # Its neighbours may still forbid an actual artwork footprint.
        u,v = np.array(change['xy']).T
        rgba = matte[v,u].astype('f')
        rgb = source[v,u]
        a,r = rgba[:,3:],rgba[:,:3]
        fg,bg = a*rgb+r,(1-a)*rgb-r
        change['recombinedMax'] = abs(fg+bg-rgb).max()
        change['residual'] = r.tolist()
        change['alpha'] = a[:,0].tolist()
        change['insideControl'] = (~outside[v,u]).tolist()
        assert change['recombinedMax']<2e-6
    images = [cv.imread(str(root/f'{label}-{frame}.png'))[:,:,::-1] for label in ('clean','dark','light')]
    assert all(im.shape==(1920,1080,3) for im in images)
    assert all(np.array_equal(im[outside],images[0][outside]) for im in images[1:])
    record = dict(pts=obs['pts'],unchangedOutside=outside.sum(),
                  source=errors(linear[images[0]]-source.clip(0,1)))
    assert record['source']['meanAbs']<.004
    for name,box in control['boxes'].items():
        record[name] = audit_region(name,box,source,images,matte,validity)
    frames[frame] = record
    print(frame,record['source']['meanAbs'],record['fingers']['dark']['error']['meanAbs'])
for name,data in [('audit',frames),('recovered',changes)]:
    (root/f'{name}.json').write_text(json.dumps(data,indent=2,default=lambda value:value.item(),allow_nan=False))
