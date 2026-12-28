"""Local inference only. Sessions use the verified files in the job manifest."""
import cv2 as cv
import numpy as np

from common import VisionFailure


def session(path):
    import onnxruntime as ort
    settings = ort.SessionOptions()
    settings.intra_op_num_threads = 2
    settings.inter_op_num_threads = 1
    settings.log_severity_level = 3
    settings.enable_cpu_mem_arena = False
    settings.enable_mem_pattern = False
    return ort.InferenceSession(path,sess_options=settings,providers=["CPUExecutionProvider"])


def tensor(rgb, normalize=False):
    data = rgb.astype(np.float32)/255
    if normalize:
        data = (data-np.float32([.485,.456,.406]))/np.float32([.229,.224,.225])
    return np.ascontiguousarray(data.transpose(2,0,1)[None])


class Portrait:
    """Mobile recurrent video matting. State belongs to one source direction."""
    def __init__(self,job):
        self.network = session(job.models["rvm"])
        self.reset()

    def reset(self):
        self.state = [np.zeros((1,1,1,1),np.float32) for _ in range(4)]

    def run(self,rgb):
        args = {f"r{i+1}i":s for i,s in enumerate(self.state)}
        ratio = min(1.,720./max(rgb.shape[:2]))
        args.update(src=tensor(rgb),downsample_ratio=np.float32([ratio]))
        alpha,*self.state = self.network.run(["pha","r1o","r2o","r3o","r4o"],args)
        return np.clip(alpha[0,0],0.,1.)


def hints(alpha,count=3):
    """Use disjoint deep interior supports, never model-generated negatives."""
    free = cv.distanceTransform(np.uint8(alpha>.90),cv.DIST_L2,3)
    result = []
    for _ in range(count):
        _,radius,_,p = cv.minMaxLoc(free)
        if radius<5:
            break
        result.append(np.array(p)+.5)
        cv.circle(free,p,round(radius*1.45),0.,-1)
    return result


class PromptMask:
    def __init__(self,job):
        self.encoder = session(job.models["sam_encoder"])
        self.decoder = session(job.models["sam_decoder"])

    def run(self,rgb,points,count=1,prior=None):
        size = np.array(rgb.shape[1::-1])
        inputs = tensor(cv.resize(rgb,(1024,1024),interpolation=cv.INTER_LINEAR),True)
        features = self.encoder.run(None,{"image":inputs})
        args = dict(zip([entry.name for entry in self.encoder.get_outputs()],features))
        extra = hints(prior,2) if prior is not None else []
        # Additional support is always inside the selected component. A negative
        # supplied by the director takes precedence over any automatic prompt.
        extra = [p for p in extra if all(np.linalg.norm(p-q)>24 for q in points[count:])]
        prompts = [*points[:count],*extra,*points[count:]]
        labels = [1]*(count+len(extra)) + [0]*(len(points)-count)
        args.update(point_coords=np.float32([np.array(prompts)*1024/size-.5]),
                    point_labels=np.float32([labels]), mask_input=np.zeros((1,1,256,256),np.float32),
                    has_mask_input=np.array([0],np.float32))
        logits,scores = self.decoder.run(None,args)
        logits,scores = logits[0],scores[0]
        desired = cv.resize(np.float32(prior),(256,256),interpolation=cv.INTER_AREA)>.5 if prior is not None else None
        queries = np.clip(np.int32(np.array(points)*256/size),0,255)
        ranked = []
        for n,mask in enumerate(logits):
            level = mask[queries[:,1],queries[:,0]]
            if np.any(level[:count]<=0) or np.any(level[count:]>.2):
                continue
            binary = mask>0
            area = np.mean(binary)
            if area<.0001 or area>.98:
                continue
            overlap = 0.
            if desired is not None:
                overlap = (binary & desired).sum()/max(1,(binary | desired).sum())
            rank = scores[n]+overlap*1.4
            ranked.append((rank,n,overlap))
        if not ranked:
            raise VisionFailure("matte_uncertain","No segmentation satisfies all source prompts",points,
                                "Check the reference frame, select an interior seed, and separate touching objects.")
        rank,n,overlap = max(ranked)
        if scores[n]<.55 and (desired is None or overlap<.70):
            raise VisionFailure("matte_uncertain","Weak segmentation at the supplied prompt",
                                dict(score=scores[n],overlap=overlap),
                                "Add a second positive point on the same object or isolate conflicting objects.")
        if desired is not None and overlap<.42:
            raise VisionFailure("matte_uncertain","Prompted object disagrees with the selected subject",
                                dict(overlap=overlap,score=scores[n]),"Move the seed inside the subject.")
        logits = cv.resize(logits[n],tuple(size),interpolation=cv.INTER_LINEAR)
        return logits,dict(modelScore=scores[n],overlap=overlap,prompts=prompts,labels=labels,
                           preprocess=[1024,1024],predictedMask=[256,256])


class TransformerEdges:
    def __init__(self,job):
        self.model = session(job.models["vitmatte"])

    def run(self,rgb,mask):
        """Full native 1024² inference tile, including its surrounding halo."""
        inputs = np.empty((1,4,1024,1024),np.float32)
        inputs[:,:3] = tensor(rgb,True)
        inputs[0,3] = mask
        return self.model.run(["alphas"],{"pixel_values":inputs})[0][0,0]
