"""Prompted temporal foreground preparation. No cache writes during render."""
from dataclasses import dataclass

import cv2 as cv
import numpy as np

from common import VisionFailure
from edges import native,packet
from inference import Portrait,PromptMask,TransformerEdges
from transport import Transport


def component(alpha,xy,registered=None):
    """Select the component containing a prompt. Use overlap to confirm
    identity during movement and to reject a new occupant at the same point."""
    count,labels,stats,_ = cv.connectedComponentsWithStats(np.uint8(alpha>.5),8)
    x,y = np.clip(xy.astype(int),0,np.array(alpha.shape[1::-1])-1)
    who = int(labels[y,x])
    if registered is not None:
        previous = registered>.7
        overlaps = np.bincount(labels[previous],minlength=count)
        area = stats[:,cv.CC_STAT_AREA]
        iou = overlaps / np.maximum(1,previous.sum()+area-overlaps)
        iou[0] = 0.
        ranked = np.argsort(-iou)
        if (len(ranked)<2 or iou[ranked[0]]<.38 or
            iou[ranked[0]]-iou[ranked[1]]<.15 or who and who!=ranked[0]):
            raise VisionFailure("identity_lost","Selected subject no longer has exclusive component support",
                                {"overlap":iou[ranked[:3]]})
        who = ranked[0]
    if who==0 or stats[who,cv.CC_STAT_AREA]<32:
        raise VisionFailure("seed_outside","Seed misses the selected person",xy,"Place a positive seed inside the person.")
    domain = labels==who
    keep = cv.dilate(domain.astype(np.uint8),np.ones((25,25),np.uint8))
    return keep*alpha


def crop_subject(rgb,portrait,model,reference_crop):
    """A distant figure needs enough receptive field to distinguish hair from
    overhead texture. Keep the recurrent crop extent fixed to the reference."""
    h,w = portrait.shape
    x,y,r,b = cv.boundingRect(np.uint8(portrait>.60))
    if reference_crop is None:
        if r*b>.23*w*h or max(r,b)<40:
            return portrait,False,None
        reference_crop = [min(w,round(max(1.65*r,.80*b))),min(h,round(1.4*b))]
    if not reference_crop:
        return portrait,False,None
    width,height = reference_crop
    if r>.90*width or b>.90*height:
        return portrait,False,None
    l = max(0,min(w-width,round(x+(r-width)/2)))
    t = max(0,min(h-height,round(y+(b-height)/2)))
    region = np.s_[t:t+height,l:l+width]
    local = model.run(rgb[region])
    estimate = portrait[region]
    iou = np.count_nonzero((local>.5)&(estimate>.5))/max(1,np.count_nonzero((local>.5)|(estimate>.5)))
    if iou<.62:
        return portrait,False,None
    result = np.zeros_like(portrait)
    radius = 12
    window = cv.dilate(np.uint8(estimate>.15),np.ones((2*radius+1,)*2,np.uint8))
    result[region] = local*window
    return result,reference_crop,dict(crop=[l,t,width,height],iou=iou)


def combine(portrait,semantic):
    """The semantic observation may cut out an independent occluder. Its
    low-resolution exterior does not get to overwrite fine mixed hair."""
    # Reduce sampling chatter in a low-resolution prompt response only.
    occupancy = np.clip(.5+.9*semantic,0.,1.)
    if portrait is None:
        return occupancy
    # Model disagreements just outside the person are handled by native
    # matting. Inner holes and explicit independent foregrounds remain open.
    exclusion = np.uint8((semantic<-.38) & (portrait>.22))
    n,labels,stats,_ = cv.connectedComponentsWithStats(exclusion,8)
    interior = cv.erode(np.uint8(portrait>.92),np.ones((11,11),np.uint8))
    counts = np.bincount(labels[interior>0],minlength=n)
    keep = (counts>64) & (stats[:,cv.CC_STAT_AREA]>150)
    keep[0] = False
    # Require shape support inside RVM. A narrow fringe on the outside of
    # a soft edge alone is not enough evidence to remove true hair.
    region = cv.dilate(np.uint8(keep[labels]),np.ones((13,13),np.uint8))
    return portrait*(1.-region*(1.-occupancy))


@dataclass
class State:
    index: int
    gray: np.ndarray
    prompts: np.ndarray
    semantic: np.ndarray | None
    portrait: np.ndarray | None
    alpha: np.ndarray
    support: dict
    transport: Transport | None
    forward: bool
    frame: object


def prepare(job):
    source = job.source
    grid = source.grid()
    req = job.request
    portrait = Portrait(job) if "rvm" in job.models else None
    segmenter = PromptMask(job) if "sam_encoder" in job.models else None
    transformer = TransformerEdges(job) if "vitmatte" in job.models else None
    positive = [req["seed"],*req.get("positive",[])]
    initial = np.array([*positive,*req.get("negative",[])])*grid
    detail = Portrait(job) if portrait else None
    reference_crop = None
    if len(initial)>1 and segmenter is None:
        raise VisionFailure("prompt_unsupported","The person-only method cannot satisfy negative prompts",
                            repair="Use the sam-rvm provider for prompted exclusion.")
    job.provenance.update(grid=grid,sourceSize=source.size,edgeFormat="residual=a(F-I), alpha",
        transfer=source.color.get("transfer","source"),guide="same-side nearest interior median",
        flow="bidirectional DIS",upsample="native",keyframeStride=8,seed=req["seed"],
        positive=req.get("positive",[]),negative=req.get("negative",[]))
    completed = 0

    def observe(i,frame,prev,forward):
        nonlocal reference_crop
        rgb = source.image(frame,grid)
        gray = cv.cvtColor(rgb,cv.COLOR_RGB2GRAY)
        trans = None
        prompts = initial.copy()
        prev_portrait = None
        semantic = None
        support = {}
        reanchor = prev is None or abs(i-job.ref)%8==0
        if prev is not None:
            trans = Transport(prev.gray,gray)
            support["flowSupport"] = trans.support
            if trans.support<.12:
                raise VisionFailure("identity_lost","Insufficient continuity between source presentations",support)
            prompts, valid = trans.prompts(prev.prompts)
            support["promptTracked"] = valid
            if prev.portrait is not None:
                prev_portrait,_ = trans.warp(prev.portrait)
            if prev.semantic is not None and not reanchor:
                semantic,good = trans.warp(prev.semantic)
                boundary = np.abs(semantic)<1.5
                if boundary.any() and good[boundary].mean()<.45:
                    reanchor = True
        alpha = None
        if portrait:
            alpha = component(portrait.run(rgb),prompts[0],prev_portrait)
            alpha,reference_crop,crop = crop_subject(rgb,alpha,detail,reference_crop)
            if crop:
                support["detail"] = crop
            x,y = np.clip(prompts[0].astype(int),0,np.array(grid)-1)
            if alpha[y,x]<.5:
                raise VisionFailure("identity_lost","The propagated prompt left the selected subject",prompts[0])
        if segmenter and reanchor:
            semantic,details = segmenter.run(rgb,prompts,len(positive),alpha)
            support["segmentation"] = details
        support.update(prompts=prompts,reanchored=bool(segmenter and reanchor))
        current = combine(alpha,semantic) if semantic is not None else alpha
        if current is None:
            raise VisionFailure("model_missing","No foreground method selected")
        if prev is not None:
            warped,valid = trans.warp(prev.alpha)
            changed = valid & (np.abs(current-warped)>.38)
            support["disagreement"] = float(np.mean(changed))
            if np.count_nonzero(changed) > .32*max(1,np.count_nonzero(current>.5)):
                raise VisionFailure("matte_uncertain","Prompted coverage changed beyond measured motion",support)
        return State(i,gray,prompts,semantic,alpha,current,support,trans,forward,frame)

    def finish(state,neighbors):
        i = state.index
        if i not in job.wanted:
            return
        value = state.alpha
        stabilized = 2.*value
        weight = np.full_like(value,2.)
        l,h = cv.erode(value,None),cv.dilate(value,None)
        uncertainty = np.zeros_like(value)
        for neighbor,transport,reverse in neighbors:
            if neighbor is None or transport is None:
                continue
            moved,valid = transport.warp(neighbor.alpha,reverse)
            difference = np.abs(moved-value)
            same = valid & (difference<.38)
            stabilized += np.where(same,np.clip(moved,l,h),0.)
            weight += same
            uncertainty = np.maximum(uncertainty,np.where(valid,difference,0.))
        current = stabilized/weight
        confidence = 1.-np.minimum(1.,uncertainty)
        widen = 0
        boundary = h-l>.03
        if boundary.any():
            widen = min(16,round(16*np.mean(uncertainty[boundary])))
        full = native(current,state.frame,source,transformer,widen)
        planes,details = packet(job,state.frame,i,full,confidence)
        state.support.update(details)
        job.result[i] = dict(visible=True,planes=planes,support=state.support)

    ref_state = None
    reference_neighbors = []
    # The two chains start from the same reference. No optical flow, recurrent
    # state or identity is ever carried across a cut or a lost observation.
    for end,step in ((job.last,1),(job.first,-1)):
        if step<0 and end==job.ref:
            continue
        if portrait:
            portrait.reset()
            detail.reset()
            reference_crop = None
        prev = before = None
        failed = None
        for i,frame in source.walk(job.ref,end,block=6):
            if i==job.ref and step<0:
                prev = ref_state
                if portrait:
                    rgb = source.image(frame,grid)
                    seed_mask = component(portrait.run(rgb),initial[0])
                    _,reference_crop,_ = crop_subject(rgb,seed_mask,detail,None)
                continue
            completed += 1
            job.progress("matte",completed)
            if failed is not None:
                job.result[i] = dict(visible=False,reason="identity_lost",support=dict(firstGap=failed))
                continue
            try:
                sample = observe(i,frame,prev,step>0)
            except VisionFailure as error:
                if i==job.ref:
                    raise
                failed = source.pts[i]
                job.result[i] = dict(visible=False,reason=error.info["error"],support=error.info)
                continue
            if i==job.ref:
                ref_state = sample
            elif prev.index==job.ref:
                reference_neighbors.append((sample,sample.transport,True))
            else:
                finish(prev,[(before,prev.transport,False),(sample,sample.transport,True)])
            before,prev = prev,sample
        if prev is not None and prev.index!=job.ref:
            finish(prev,[(before,prev.transport,False)])
    finish(ref_state,reference_neighbors)
    method = "+".join([name for name in ("sam_encoder","rvm","vitmatte") if name in job.models])
    limitations = ["No evidence for fully hidden background"]
    if segmenter is None:
        limitations.append("Person-only matte. Overlapping independent props require their own prompt.")
    job.finish(method+"-native-linear",limitations=limitations)
