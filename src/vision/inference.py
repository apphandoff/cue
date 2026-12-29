"""Pinned offline CPU model adapters for human alpha. All points are upright UV."""
from copy import deepcopy
import hashlib
from pathlib import Path
import sys
from zipfile import ZipFile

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


def image_tensor(rgb):
    return np.ascontiguousarray(rgb.transpose(2,0,1)[None],dtype=np.float32)/255.


class Portrait:
    """RVM preview is prompt-free. Recurrent tensors belong to one direction."""
    def __init__(self,job):
        self.network = session(job.models["rvm"])
        self.reset()

    def reset(self):
        self.state = [np.zeros((1,1,1,1),np.float32) for _ in range(4)]

    def checkpoint(self):
        return self.state.copy()

    def restore(self,state):
        self.state = state

    def run(self,rgb):
        args = {f"r{i+1}i":s for i,s in enumerate(self.state)}
        ratio = min(1.,720./max(rgb.shape[:2]))
        args.update(src=image_tensor(rgb),downsample_ratio=np.float32([ratio]))
        alpha,*self.state = self.network.run(["pha","r1o","r2o","r3o","r4o"],args)
        return np.clip(alpha[0,0],0.,1.)


def at_prompts(field,uv):
    x,y = np.clip((uv*field.shape[1::-1]).astype(int),0,np.array(field.shape[1::-1])-1).T
    return field[y,x]


def prompt_mask(job,rgb,points,npos):
    """Official EdgeSAM-3x preprocessing. Preserve the uncropped aspect ratio,
    then remove only the bottom/right padding from each decoder candidate."""
    height,width = rgb.shape[:2]
    scale = 1024/max(width,height)
    w,h = [int(v*scale+.5) for v in (width,height)]
    resized = cv.resize(rgb,(w,h),interpolation=cv.INTER_AREA if scale<1. else cv.INTER_LINEAR)
    inputs = np.zeros((1024,1024,3),np.float32)
    inputs[:h,:w] = (resized-np.float32([123.675,116.28,103.53]))/np.float32([58.395,57.12,57.375])
    encoder = session(job.models["edgesam_encoder"])
    embedding, = encoder.run(["image_embeddings"],{"image":inputs.transpose(2,0,1)[None]})
    del encoder
    decoder = session(job.models["edgesam_decoder"])
    args = dict(image_embeddings=embedding,point_coords=np.float32([points*[w,h]-.5]),
                point_labels=np.float32([[1]*npos+[0]*(len(points)-npos)]))
    scores,masks = decoder.run(["scores","masks"],args)
    candidates = []
    for i,(score,small) in enumerate(zip(scores[0],masks[0])):
        logits = cv.resize(small,(1024,1024),interpolation=cv.INTER_LINEAR)[:h,:w]
        values = at_prompts(logits,points)
        if not np.isfinite(score) or score<.72 or not np.isfinite(logits).all():
            continue
        if (values[:npos]<=0).any() or (values[npos:]>=0).any():
            continue
        fraction = float((logits>0).mean())
        if fraction<.004 or fraction>.96:
            continue
        # Given one click, several candidates commonly describe a part such
        # as a pair of glasses. Prefer the full person among stable proposals.
        rank = float(score) + min(.16,.07*np.log(fraction/.004))
        candidates.append((rank,i,score,logits,fraction))
    if not candidates:
        raise VisionFailure("matte_gap","EdgeSAM found no stable subject satisfying all prompts",
                            dict(scores=scores[0]),"Add an interior body point and separate touching objects.")
    _,i,score,logits,fraction = max(candidates,key=lambda v:v[0])
    mask = np.uint8(cv.resize(logits,(width,height),interpolation=cv.INTER_LINEAR)>0)*255
    return mask,dict(candidate=i,stability=float(score),area=fraction,unpadded=[w,h],
                     encoder=[1024,1024],decoder=list(masks.shape[:1:-1]))


class PromptedPortrait:
    """Offline official MatAnyone-E inference, bounded to one reference and
    its working memory. The source zip and complete state are pinned separately."""
    def __init__(self,job):
        import torch
        from omegaconf import OmegaConf
        self.device = torch.device("cpu")
        self.torch = torch
        path = Path(job.models["matanyone_e_source"])
        with path.open("rb") as file:
            if hashlib.file_digest(file,"sha256").hexdigest()!=job.model_hashes["matanyone_e_source"]:
                raise VisionFailure("model_changed","MatAnyone-E inference archive changed")
        root = "MatAnyone-E-25b0562ffb199fda1579ec272386ac99ece29ed7"
        sys.path.insert(0,str(path/root))
        from matanyone_e import MatAnyoneE,InferenceCore
        from matanyone_e.utils.fuse_encoders import fuse_encoders
        self.core = InferenceCore
        with ZipFile(path) as code:
            def config(filename):
                return OmegaConf.create(code.read(root+"/matanyone_e/config/"+filename+".yaml").decode())
            cfg = config("eval_matanyone_config")
            cfg.model = config("model/base")
        # Both encoders are already in the release checkpoint. Suppress their
        # training-time ImageNet initialization to keep every prepare offline.
        cfg.model.pretrained_resnet = False
        self.model = MatAnyoneE(cfg,single_object=True).to(self.device).eval()
        weights = torch.load(job.models["matanyone_e"],map_location=self.device,weights_only=True)
        self.model.load_state_dict(weights,strict=True)
        del weights
        fuse_encoders(self.model)
        self.memory = None

    def reset(self):
        self.memory = self.core(self.model,self.model.cfg,device=self.device)

    def checkpoint(self):
        # The immutable network is shared. Recurrent features, object memory
        # and counters fork only once, directly after reference inference.
        with self.torch.inference_mode():
            return deepcopy(self.memory,{id(self.model):self.model,id(self.model.cfg):self.model.cfg})

    def restore(self,state):
        self.memory = state

    def run(self,rgb,mask=None):
        with self.torch.inference_mode():
            image = self.torch.from_numpy(rgb).permute(2,0,1).float()/255.
            if mask is None:
                predicted = self.memory.step(image)
            else:
                initial = self.torch.from_numpy(mask).float()
                self.memory.step(image,initial,objects=[1])
                # Recurrent warm-up uses this exact presentation only. Once
                # predictions converge, continuing to repeat it can erode a
                # fine contact and offers no new temporal information.
                prior = None
                for step in range(11):
                    predicted = self.memory.step(image,first_frame_pred=True)
                    alpha = self.memory.output_prob_to_mask(predicted).cpu().numpy()
                    if prior is not None and np.mean(np.abs(prior-alpha))<.001:
                        break
                    prior = alpha
                self.warmup = step+1
            return self.memory.output_prob_to_mask(predicted).cpu().numpy()
