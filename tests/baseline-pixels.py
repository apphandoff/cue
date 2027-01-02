from pathlib import Path
import sys,json,zlib
import cv2 as cv
import numpy as np
project,cpu=map(Path,sys.argv[1:])
out=project.parent

def samples(tag):
    result={}
    for f in (tag/'vision').glob('*/manifest.json'):
        a=json.loads(f.read_bytes())
        if tag==project and a['kind'] in ('isolate_subject','reconstruct'):
            assert a['provenance']['precision']=='float32'
            assert a['provenance']['device']=='DmlExecutionProvider'
        result[a['kind']]=a['samples']
    return result

def plane(tag,s,k):
    d=s['planes'][k]
    raw=zlib.decompress((tag/'vision'/d['path']).read_bytes())
    return np.frombuffer(raw,'<f4' if k=='z' else 'u1').reshape(d['height'],d['width'])


s=samples(project)
original=samples(cpu)['isolate_subject']
z_grid=np.stack([plane(project,x,'z') for x in s['reconstruct']])
h,w=z_grid.shape[1:]
masks=[]
changed=peak=flips=0
for ref,frame in zip(original,s['isolate_subject'],strict=True):
    a,b=plane(cpu,ref,'matte'),plane(project,frame,'matte')
    assert ref['pts']==frame['pts']
    changed+=np.count_nonzero(a!=b)
    peak=max(peak,int(cv.absdiff(a,b).max()))
    flips+=np.count_nonzero((a>=128)!=(b>=128))
    masks.append(cv.resize(b,(w,h),interpolation=cv.INTER_AREA))
assert len(masks)==300 and peak<=1 and flips<100
assert all(x['visible'] for x in s['track_person'])
metrics=dict(alphaChanged=changed,alphaMax=peak,flips=flips)
# Compare Z at the same unobstructed source coordinates throughout each
# interval. Exclude the entire swept silhouette with a three-cell margin.
for n in (90,300):
    mask=(cv.dilate(np.maximum.reduce(masks[:n]),np.ones((7,7),'u1'))<3)&(z_grid[0]<90)
    assert mask.sum()>5000
    rel=z_grid[:n,mask]/z_grid[0,mask]-1
    drift=float(np.abs(np.median(rel,1)).max()*100)
    metrics['drift%ds'%(n//30)]=drift
    assert drift<2,drift
metrics['frameDelta95']=float(np.percentile(abs(np.diff(rel,axis=0)),95)*100)
metrics['spatial95']=float(np.percentile(abs(rel),95)*100)

# A projected rigid span is approximately inversely proportional to Z.
# Compare eye-line scale with lifted view depth across the cut and retreat.
ratios=[]
for z,obs in zip(z_grid,s['track_person'],strict=True):
    x,y=(np.array(obs['uv'])*[w,h]).astype(int)
    ratios.append(np.median(z[y-2:y+3,x-2:x+3])*obs['scale'])
metrics['scaleError']=float(np.mean(abs(np.asarray(ratios)/ratios[0]-1))*100)
assert metrics['scaleError']<8

# Decode all six synchronized 1080p streams at source resolution. The
# unaltered plate is a reference for the optical and matte comparisons.
roof=samples(project/'roof')['track_surface']
files=[project/'clean.mp4']+[next((out if i==5 else project).glob('0%d_*.mp4'%i)) for i in range(1,6)]
caps=[cv.VideoCapture(str(p),cv.CAP_FFMPEG,[cv.CAP_PROP_N_THREADS,2]) for p in files]
edge=dark=miss=near=far=0
hair=[];shirt=[];edgeGradient=[]
light=[];prev=None;pos=[];sharp=[];grid=[]
for i in range(60):
    base,ink,cards,lit,lens,pin=[v.read()[1] for v in caps]
    assert base.shape==ink.shape==cards.shape==lit.shape==lens.shape==pin.shape==(1920,1080,3)
    a=cv.resize(plane(project,s['isolate_subject'][i],'matte'),(1080,1920))
    z=z_grid[i]
    u,v=s['track_person'][i]['uv']
    x,y=int(u*w),int(v*h)
    Z=np.median(z[y-2:y+3,x-2:x+3])
    roi=np.s_[390:1140,30:1050]
    d=ink[roi][:,:,1].astype('i2')-base[roi][:,:,1]
    mixed=(a[roi]>12)&(a[roi]<243)
    edge+=np.count_nonzero(mixed&(d>10))
    dark+=np.count_nonzero(mixed&(d<-15))
    # Follow the top hairline. During a pull away from the speaker it must
    # soften on *both* sides, with the outer wall clear beyond the aperture.
    cols=np.arange(480,600)
    rows=np.argmax(a[:,cols]>127,axis=0)
    assert np.all((rows>420)&(rows<640))
    profile=rows+np.arange(-50,40)[:,None]
    raw=base[profile,cols,1].astype('f')
    soft=lens[profile,cols,1].astype('f')
    hair.append([np.abs(raw-soft)[lo:hi].mean() for lo,hi in ((0,10),(32,46),(54,68))])
    edgeGradient.append([np.max(np.abs(np.diff(v[42:58],axis=0)),axis=0).mean()
                         for v in (raw,soft)])
    over=under=0
    # Project each orbit center and classify it independently of the delivered RGB.
    for j in range(8):
        t=np.pi*(i/59+j/4)
        depth=Z+.28*np.sin(t)
        x=int(540+((u-.5)*1080*Z+1920*.202*np.cos(t))/depth)
        y=int(960+((v-.5)*1920*Z-1920*.069*np.sin(t))/depth)
        if 0<=x<1080 and 0<=y<1920 and a[y,x]>253:
            delta=depth-z[int(y*h/1920),int(x*w/1080)]
            if delta<-.08 and cards[y,x,1]>235:over+=1
            if delta>.08 and abs(int(cards[y,x,1])-int(base[y,x,1]))<14:under+=1
    near+=over>0;far+=under>0
    # Compare the illuminated shot against its own source. Texture is
    # preserved, yet the moving lamp must not paint mottled islands.
    cloth=np.s_[1250:1450,280:500,2]
    sweep=lit[cloth].astype('f')-base[cloth]
    local=cv.GaussianBlur(sweep,(0,0),6)
    broad=cv.GaussianBlur(sweep,(0,0),32)
    shirt.append([sweep.mean(),np.abs(local-broad).mean()])
    skin=np.s_[650:878,448:626,2]
    added=lit[skin].astype('i2')-base[skin]
    if prev is not None:light.append(np.abs(added-prev).mean())
    prev=added
    grad=np.abs(np.diff(added,axis=1))
    grid.append([grad[:,k::4].mean() for k in range(4)])
    sharp.append([np.abs(np.diff(img[skin].astype('f'),axis=1)).mean() for img in [base,lens]])
    # Source is 50 fps, output is 30 fps. Test all four corners and center.
    H=np.array(roof[i*50//30]['H']).reshape(3,3)
    for p,q in ((.5,.5),(.1,.1),(.9,.1),(.1,.9),(.9,.9)):
        x,y,den=H@[p,q,1]
        x=940+(x/den-.5)*1920*16/9
        y=1920*y/den
        b,g,r=map(int,pin[int(y),int(x)])
        if p==.5:pos.append([x,y])
        miss+= (g-r if p==.5 else r-g)<160
for v in caps:
    assert not v.read()[0]
    v.release()
metrics.update(mixed=edge,alphaDark=dark,near=near,far=far,pinMiss=miss,
               hairNear=np.mean(hair[:3],0).tolist(),hairFar=np.mean(hair[-10:],0).tolist(),
               hairGradientNear=np.mean(edgeGradient[:3],0).tolist(),
               hairGradientFar=np.mean(edgeGradient[-10:],0).tolist(),
               shirtLight=np.mean(shirt,0)[0],shirtMottle95=np.percentile(shirt,95,axis=0)[1],
               lightDelta95=float(np.percentile(light,95)),grid=np.mean(grid,0).tolist(),
               nearDetail=float(np.mean(sharp[:5],0)[1]),farDetail=float(np.mean(sharp[-5:],0)[1]),
               heldOut=max(x['support']['heldOutError'] for x in roof),
               jitter=float(np.percentile(np.linalg.norm(np.diff(pos,n=2,axis=0),axis=1),95)))
print(json.dumps(metrics,default=lambda x:x.item()))
assert edge>500000 and dark==0
assert near==far==60
assert metrics['hairNear'][1]<4 and metrics['hairFar'][0]<4
assert min(metrics['hairFar'][1:])>10
assert metrics['hairGradientFar'][1]<.4*metrics['hairGradientFar'][0]
assert metrics['hairGradientNear'][1]>.65*metrics['hairGradientNear'][0]
assert metrics['shirtLight']>4 and metrics['shirtMottle95']<2
assert metrics['nearDetail']>metrics['farDetail']*1.5
# Compare like chroma phases to avoid mistaking 4:2:0 for a 4px lighting seam.
g=metrics['grid']
assert max(abs(g[0]-g[2]),abs(g[1]-g[3]))<.05
assert .1<metrics['lightDelta95']<3
assert miss==0 and metrics['heldOut']<1 and metrics['jitter']<1
