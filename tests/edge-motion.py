"""Compare the original, rejected boundary against a new public render.
Run after tests/vision.temporal.ts and tests/core-edge.ts --temporal --png.
The reference proxy uses the original clean pixels and eroded interiors,
independently of the new color estimates. No fitting to a rendered alpha.
"""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import zlib

import cv2 as cv
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"src"/"vision"))
from common import Source, serial

cv.setNumThreads(2)
runs = Path("_test/runs")
luma = np.float32([.2126, .7152, .0722])
labels = ["clean", "dark", "light"]


def read(p):
    return json.loads(p.read_bytes())


def observation(root, early):
    data = read(root/"requests"/("08-after.reply.json" if early else "sample-133.reply.json"))["result"]
    folder = root/("edit" if early else "desk")/"vision"
    candidates = (read(m) for m in folder.glob("*/manifest.json"))
    m = next(a for a in candidates if a["digest"] == data["artifact"])
    samples = {r["displayID"]:r for r in m["samples"]}

    def packet(i):
        sample = samples[i]
        assert sample["visible"] and sample["pts"] == 1000*i
        p = sample["planes"]["matte"]
        raw = (folder/p["path"]).read_bytes()
        assert hashlib.sha256(raw).hexdigest() == p["digest"]
        return np.frombuffer(zlib.decompress(raw), "<f2").reshape(1920,1080,4)
    return m, packet


def movie(file, n):
    streams = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries",
        "stream=time_base,duration_ts,width,height:frame=pts,media_type", "-of", "json", file]))
    v, a = streams["streams"]
    assert v == dict(width=1080, height=1920, time_base="1/30", duration_ts=n)
    assert a == dict(time_base="1/48000", duration_ts=n*1600)
    assert [f["pts"] for f in streams["frames"] if f["media_type"]=="video"] == list(range(n))
    cmd = ["ffmpeg","-nostdin","-v","error","-xerror","-threads","2","-i",file]
    # Audio is verified as a text digest only.
    sound = subprocess.check_output(cmd + ["-map","0:a","-vn","-c:a","pcm_f32le","-f","hash",
        "-hash","sha256","-"], text=True).strip()
    pixels = subprocess.check_output(cmd + ["-map","0:v","-an","-vf",
        "crop=670:702:180:450,scale=iw:ih:in_color_matrix=bt709:out_range=full,format=rgb24",
        "-fps_mode","passthrough","-f","rawvideo","-"])
    return sound, np.frombuffer(pixels,"u1").reshape(n,702,670,3)


def linear(im):
    p = im.astype("f")/255
    return np.where(p < .081, p/4.5, ((p+.099)/1.099)**(1/.45))


def reference(rgb, old):
    # Estimate two local colors without reading any new endpoint, confidence
    # or flow. Only high-contrast neighborhoods with both interiors count.
    a = old[:,:,3]
    def guide(mask):
        weight = cv.erode(mask.astype("f"), None, iterations=2)
        def sums(v):
            return cv.boxFilter(v,-1,(55,55),normalize=False,borderType=cv.BORDER_CONSTANT)
        count = sums(weight)
        return sums(rgb*weight[:,:,None])/np.maximum(count,1)[:,:,None], count
    f, nf = guide(a==1)
    b, nb = guide(a==0)
    fg, bg, clean = f@luma, b@luma, rgb@luma
    coverage = (bg-clean)/np.maximum(bg-fg,.0001)
    scope = (nf>=10)&(nb>=20)&(bg-fg>.29)&(fg<.21)
    peaks = scope & (clean>bg+.05) & (cv.erode(clean,None,iterations=3)<bg-.12)
    ridge = cv.morphologyEx(clean,cv.MORPH_CLOSE,np.ones((5,5),"u1"))-clean
    strands = scope & (coverage>.08)&(coverage<.94)&(ridge>.045)&(cv.dilate(clean,None,iterations=2)>bg-.055)
    inner = (a>=.70)&(a<1)&(cv.erode(a,None)>.55)&(cv.dilate(a,None)==1)&(clean<.25)
    return coverage, scope, peaks, strands, inner


def correlation(u, v):
    return np.corrcoef(u,v)[0,1]


def hair(rgb, packet, ref, dark, inserts, decoded):
    fit, scope, peaks, strands, inner = ref
    a = packet[:,:,3]
    person = packet[:,:,:3]+a[:,:,None]*rgb
    red = scope & (a>.025)&(a<.99)&(person[:,:,0]>.012)&(person[:,:,1]<.003)&(person[:,:,2]<.003)
    leaks = peaks & ((person@luma)>.22)
    on_dark = (person+(1-a[:,:,None])*dark)@luma
    def detail(t):
        return cv.Laplacian(t,cv.CV_32F)[inner]
    clean, black, white = [linear(img)@luma for img in decoded]
    difference = white-black
    measured = 1.-difference/inserts
    return dict(pinholes=leaks.sum(), redClip=red.sum(), maxOnDark=on_dark[peaks].max(),
                decodedLeaks=(peaks & (black>.22)).sum(), decodedMax=black[peaks].max(),
                detail=correlation(detail(rgb@luma), detail(on_dark)),
                decodedDetail=correlation(detail(clean), detail(black)),
                missing=((a<.01)&strands).sum(), strandMAE=abs(a-fit)[strands].mean(),
                correlation=correlation(a[strands],fit[strands]),
                decodedCorrelation=correlation(measured[strands],fit[strands]))


def finger(rgb, packet, decoded):
    # Locate the near index edge on each native row by the clean image step.
    # Retain only rows with a bright fingertip and a visible dark separation.
    clean = rgb@luma
    rows = np.arange(len(clean))
    x = np.argmax(clean[:, :-1]-clean[:, 1:],axis=1)
    keep = (x>=9)&(x<clean.shape[1]-10)
    x, rows = x[keep], rows[keep]
    keep = (clean[rows,x]>.35)&(clean[rows,x+3]<.07)
    x, rows = x[keep], rows[keep]
    assert len(x)>=15
    ix = rows[:,None], x[:,None]+np.arange(-7,9)
    def measure(a):
        slope = np.diff(a[ix],axis=1)
        error = abs(slope.argmin(axis=1)-7)
        return dict(maxOffset=error.max(), meanOffset=error.mean(), reversals=(slope.max(axis=1)>.2).sum())
    measured = 1.-(linear(decoded[2])-linear(decoded[1]))@luma
    return dict(samples=len(x), x=np.median(x)+190, native=measure(packet[:,:,3]), decoded=measure(measured))

def check(run, early):
    root = runs/run
    original = runs/("core-edge-hair-a" if early else "core-witness-temporal")
    start, n = (109,5) if early else (583,9)
    before, old = observation(original, early)
    after, new = observation(root, early)
    a = before["provenance"]["temporalEdges"]
    b = after["provenance"]["temporalEdges"]
    assert a["parent"] == b["parent"] and a["key"] == b["key"]
    src = Source(dict(before,source=dict(before["source"],path="_test/sample video to edit (3).mp4")))
    def inputs(folder, prefix):
        return list(zip(*(movie(folder/(prefix+name+".mp4"),n) for name in labels)))
    sounds, images = inputs(root,"")
    prior, baseline = inputs(original,"") if early else inputs(runs/"core-edge-reject","hand-")
    assert len(set(sounds+prior)) == 1
    assert np.array_equal(images[0],baseline[0])
    if early:
        colors = np.float32([[17,26,54],[245,247,232]])/255
        dark, light = np.where(colors<.04045,colors/12.92,((colors+.055)/1.055)**2.4)
        y,x = np.mgrid[466:646,300:663]
    else:
        dark,light = np.zeros(3,"f"),np.ones(3,"f")
        y,x = np.mgrid[550:684,297:560]
    dy,dx = (np.mgrid[1092:1124,190:335] if not early else (None,None))
    results = {}
    for i,frame in src.walk(start,start+n-1):
        assert frame.pts == 1000*i
        t = i-start
        def samples(ims,y,x):
            return [v[t,y-450,x-180] for v in ims]
        clean = src.linear_at(frame,x,y)
        prior, after = old(i), new(i)
        ref = reference(clean,prior[y,x].astype("f"))
        summary = dict(pts=frame.pts,strands=ref[3].sum(),area=ref[1].sum())
        for key,m,sequence in [("old",prior,baseline),("current",after,images)]:
            item = hair(clean,m[y,x].astype("f"),ref,dark,(light-dark)@luma,samples(sequence,y,x))
            if not early:
                item["finger"] = finger(src.linear_at(frame,dx,dy),m[dy,dx].astype("f"),samples(sequence,dy,dx))
            summary[key] = item
        print(i, *(f"{key} {summary['old'][key]:.3f}/{summary['current'][key]:.3f}" for key in
                  ("pinholes","redClip","decodedLeaks","strandMAE","decodedCorrelation","decodedDetail")))
        if not early:
            print(summary["current"]["finger"])
        results[i] = summary
    report = dict(source=before["source"]["digest"],original=original.name,pts=[start*1000,(start+n)*1000],
                  frames=n,audioSamples=n*1600,decodedAudio=sounds[0],unchangedClean=True,framesByID=results)
    (root/"motion.json").write_text(json.dumps(report,default=serial,indent=2,allow_nan=False)+"\n")
    for row in results.values():
        old, revised = row["old"],row["current"]
        assert old["pinholes"]>=4 and old["redClip"]>0
        assert revised["pinholes"]==0 and revised["redClip"]==0 and revised["decodedLeaks"]==0
        assert revised["correlation"]>.99 and revised["strandMAE"]<old["strandMAE"]*.55
        assert revised["decodedCorrelation"]>.97
        if early:
            assert revised["detail"]>.55 and revised["decodedDetail"]>old["decodedDetail"]
        else:
            assert revised["finger"]["native"]["maxOffset"]<=1
            assert revised["finger"]["decoded"]["maxOffset"]<=1
    if not early:
        assert results[583]["current"]["finger"]["x"]-results[591]["current"]["finger"]["x"]>20
        assert results[591]["old"]["finger"]["native"]["maxOffset"]==3
        assert sum(r["current"]["missing"] for r in results.values()) < sum(r["old"]["missing"] for r in results.values())/5


for name in sys.argv[1:]:
    check(name,name.startswith("core-edge-"))
