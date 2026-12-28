"""Diagnostic of camera observability. No output is fed back into preparation."""
import json
import os
from pathlib import Path
import sys
import time

import av
import cv2 as cv
import numpy as np

sys.path.insert(0,str(Path(__file__).resolve().parent.parent/'src'/'vision'))
from common import Job
import common
from camera import measure, solve
from prior import camera_matrix
cv.setNumThreads(2)
common.emit=lambda **message:None
root=Path(os.environ.get("CUE_FIXTURES","_test"))
dest=root/'runs'/'I-vision'
dest.mkdir(parents=True,exist_ok=True)
for name,file,ids,focus in [('aerial','(2).mp4',[0,24,48,72,96,120,180,240,300,360,420],1.2),
                            ('kitchen','(2).MOV',[0,12,24,36,48,60,72,84,96,108],1.),
                            ('park','(4).mp4',[0,30,60,90,120,150,180],1.5),
                            ('desk','(3).mp4',[90,95,100,105,110,115,120],1.45)]:
 if sys.argv[1:] and name not in sys.argv[1:]:
  continue
 file=root/('sample video to edit '+file)
 with av.open(str(file))as c:
  st=c.streams.video[0]
  pts=sorted(p.pts for p in c.demux(st)if p.pts is not None and not p.is_discard)
  source=dict(path=str(file),stream=st.index,width=st.width,height=st.height,rotation=-90 if name=='kitchen' else 0,
              timeBase=[st.time_base.numerator,st.time_base.denominator])
 request=dict(source=source,samples=[dict(pts=pts[i],displayID=i)for i in ids],ref=pts[ids[0]])
 job=Job(dict(request=request,temp=dest,dir=dest,key='x',models={}))
 grid=job.source.grid(short=720)
 mask=np.ones(grid[::-1],np.uint8)
 # Fixed test exclusions only for comparison with measured masks in the actual worker.
 if name=='park':mask[430:940,230:470]=0
 if name=='kitchen':mask[320:1200,190:590]=0
 if name=='desk':mask[300:,100:630]=0
 masks={i:mask for i in ids}
 t=time.time()
 tracks=measure(job,masks,ids)
 print(name,'tracked',time.time()-t)
 K=camera_matrix(job.source.size,job.source.size[0]*focus)
 result=solve(job,tracks,K,ids,False)
 print(name,result.method,list(result.poses))
 for i,q in result.support.items():
  print(i,'features',q['features'],'cells',q['cells'],'disp',round(q.get('medianDisplacement',0),2),
        'rot',round(q.get('rotationError',0),2),'hold',q.get('heldOut'),'boot',q.get('bootstrap'),'SIFT',q.get('mutualSIFT'))
