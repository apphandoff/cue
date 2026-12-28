"""Adjacent presentation flow, in a declared pre-crop analysis grid."""
import cv2 as cv
import numpy as np


def resize(a,size):
    return cv.resize(a,tuple(size),interpolation=cv.INTER_AREA if size[0]<a.shape[1] else cv.INTER_LINEAR)


class Transport:
    """Two measured flows. Predictions are usable only where the reverse
    correspondence, landing and appearance independently agree."""
    def __init__(self,first,second):
        w,h = first.shape[1],first.shape[0]
        k = min(1.,540/min(w,h))
        self.size = np.int32([round(w*k),round(h*k)])
        self.full = np.array([w,h])
        a,b = [resize(q,self.size) for q in (first,second)]
        flow = cv.DISOpticalFlow_create(cv.DISOPTICAL_FLOW_PRESET_MEDIUM)
        flow.setUseSpatialPropagation(True)
        self.forward = flow.calc(a,b,None)
        self.backward = flow.calc(b,a,None)
        self.grid = np.stack(np.meshgrid(np.arange(self.size[0],dtype=np.float32),
                                         np.arange(self.size[1],dtype=np.float32)),axis=2)
        self.forward_ok = self._valid(a,b,self.forward,self.backward)
        self.backward_ok = self._valid(b,a,self.backward,self.forward)
        self.support = float(self.backward_ok.mean())

    def _valid(self,a,b,flow,reverse):
        locations = self.grid + flow
        legal = ((locations>=0)&(locations<self.size-1)).all(axis=-1)
        roundtrip = flow+cv.remap(reverse,locations,None,cv.INTER_LINEAR)
        distance = np.sum(roundtrip**2,axis=-1)
        warp = cv.remap(b,locations,None,cv.INTER_LINEAR)
        delta = a.astype(np.float32)-warp
        offset = np.median(delta[legal]) if legal.any() else 0.
        return legal & (distance<=(1.5*min(self.size)/1080.)**2) & (np.abs(delta-offset)<=25.5)

    def warp(self,plane,reverse=False):
        vector = self.forward if reverse else self.backward
        valid = self.forward_ok if reverse else self.backward_ok
        if (self.full==self.size).all():
            locations = self.grid+vector
            mask = valid
        else:
            locations = resize(vector,self.full)
            locations *= np.float32(self.full/self.size)
            locations[:,:,0] += np.arange(self.full[0],dtype=np.float32)
            locations[:,:,1] += np.arange(self.full[1],dtype=np.float32)[:,None]
            mask = cv.resize(valid.astype(np.uint8),tuple(self.full),interpolation=cv.INTER_NEAREST)>0
        return cv.remap(plane,locations,None,cv.INTER_LINEAR,borderMode=cv.BORDER_REPLICATE),mask

    def prompts(self,points):
        p = np.floor(points*self.size/self.full).astype(int)
        p = np.clip(p,0,self.size-1)
        disp = self.forward[p[:,1],p[:,0]]*self.full/self.size
        supported = self.forward_ok[p[:,1],p[:,0]]
        return np.clip(points+disp,.5,self.full-.5),supported
