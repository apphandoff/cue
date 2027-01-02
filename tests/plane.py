"""Exercise real decoded luma, both walks, fast registration and loss."""
from pathlib import Path
import json
import sys
from tempfile import TemporaryDirectory

import av
import cv2 as cv
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src/vision"))
from common import Job
from geometry import project
from patch import UNIT, prepare


def check(folder):
    w,h = 640,360
    path = str(folder / "plane.mkv")
    corners = np.array([[160,110],[344,118],[355,216],[172,243]],float)
    texture = np.random.default_rng(7).integers(0,256,(h,w),dtype=np.uint8)
    texture = cv.GaussianBlur(texture,(5,5),1.)
    # A sudden jump exceeds the aligned residual limit. A blank final frame
    # must lose support, even though the previous H projected inside the shot.
    shifts = [-11,-1,0,1,13,14,None]
    with av.open(path,"w") as output:
        stream = output.add_stream("ffv1",rate=30)
        stream.width,stream.height,stream.pix_fmt = w,h,"yuv420p"
        for dx in shifts:
            pixels = np.roll(texture,dx,axis=1) if dx is not None else np.zeros_like(texture)
            output.mux(stream.encode(av.VideoFrame.from_ndarray(pixels,format="gray")))
        output.mux(stream.encode())
    with av.open(path) as video:
        stream = video.streams.video[0]
        tb = stream.time_base
        samples = [dict(displayID=i,pts=f.pts) for i,f in enumerate(video.decode(stream))]
    req = dict(kind="track_surface",ref=samples[2]["pts"],samples=samples,
               source=dict(path=path,stream=0,timeBase=[tb.numerator,tb.denominator],width=w,height=h,rotation=0),
               corners=corners/[w,h])
    ids = [0,2,3,5]
    req["transport"] = dict(ids=ids,crop=[36,82,220,196])
    job = Job(dict(request=req,temp=folder,key="plane",models={}))
    prepare(job)
    assert json.loads((folder / "frames.json").read_text()) == req["transport"]
    with av.open(path) as video, (folder / "frames.yuv").open("rb") as raw:
        for i,frame in enumerate(video.decode(video.streams.video[0])):
            if i in ids:
                for channel,k in enumerate((1,2,2)):
                    plane = job.source._plane(frame,channel)[82//k:278//k,36//k:256//k]
                    assert raw.read(plane.size)==plane.tobytes()
        assert not raw.read(1)
    for i,dx in enumerate(shifts):
        obs = job.result[i]
        if dx is None:
            assert not obs["visible"] and obs["reason"]=="surface_lost"
        else:
            assert obs["visible"], obs
            if i!=2:
                assert obs["support"]["method"]==("recovery" if i in (0,4) else "aligned")
            recovered = project(obs["H"].reshape(3,3),UNIT)*[w,h]
            np.testing.assert_allclose(recovered,corners+[dx,0],atol=.2,rtol=0)


if __name__=="__main__":
    with TemporaryDirectory() as temp:
        check(Path(temp))
