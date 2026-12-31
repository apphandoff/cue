"""One continuous, source-indexed foreground observation in either direction."""
from dataclasses import dataclass

import cv2 as cv
import numpy as np

from common import VisionFailure
from edges import native,packet
from inference import Portrait,PromptedPortrait,prompt_mask,at_prompts
from transport import FlowProvider,Transport


@dataclass
class State:
    index: int
    frame: object
    rgb: np.ndarray
    alpha: np.ndarray
    support: dict
    pair: Transport | None


def support_at_reference(alpha,points,npos,mask):
    """Validate the *predicted* alpha against the selection. EdgeSAM initializes
    memory but is never returned as the matte, even on the reference frame."""
    samples = at_prompts(alpha,points)
    inside = alpha>.5
    target = mask>0
    iou = np.count_nonzero(inside & target)/max(1,np.count_nonzero(inside | target))
    if (samples[:npos]<.5).any() or (samples[npos:]>.5).any() or iou<.53:
        raise VisionFailure("matte_gap","Predicted human matte disagrees with reference prompts",
                            dict(alpha=samples,iou=iou),
                            "Place positives inside the subject and negatives on neighboring objects.")
    return dict(referenceOverlap=iou,promptAlpha=samples)


def area_check(alpha,prompted):
    if not np.isfinite(alpha).all():
        raise VisionFailure("model_invalid","The selected matte model emitted a nonfinite value")
    body = np.uint8(alpha>.65)
    area = float(body.mean())
    if area<.002 or area>.978:
        raise VisionFailure("matte_gap","No isolated foreground with reliable interior",dict(coverage=area))
    n,labels,stats,_ = cv.connectedComponentsWithStats(body,8)
    # RVM has no target assignment. Decline two substantial disconnected
    # occupants instead of silently picking one or painting behind both.
    if not prompted and n>2:
        areas = np.sort(stats[1:,cv.CC_STAT_AREA])
        if areas[-2]>.25*areas[-1]:
            raise VisionFailure("identity_lost","Multiple foregrounds require a prompted selection",
                                dict(largest=areas[-2:]),"Select edgesam-matanyone-e and an interior point.")
    return area


def preview_support(alpha):
    """Foreground color cannot confirm an isolated, weak preview island.
    Keep every connected strand of the subject and the trimap's local halo.
    Detached islands that never reached confident interior are background."""
    n,labels,stats,_ = cv.connectedComponentsWithStats(np.uint8(alpha>.005),8)
    if n<=2:
        return alpha,0
    principal = 1+np.argmax(stats[1:,cv.CC_STAT_AREA])
    confident = np.zeros(n,dtype=bool)
    confident[np.unique(labels[alpha>.92])] = True  # same foreground test as edges.contour
    # Twelve grid pixels cover both sides of the six-pixel edge trimap.
    distance = cv.distanceTransform(np.uint8(labels!=principal),cv.DIST_L2,5)
    close = np.zeros(n,dtype=bool)
    close[np.unique(labels[distance<=12])] = True
    reject = ~(close|confident)
    reject[0] = False
    if not np.any(reject):
        return alpha,0
    return np.where(reject[labels],np.float32(0),alpha),int(stats[reject,cv.CC_STAT_AREA].sum())


def continuity(previous,current,pair):
    """Require bidirectional witnesses *on the subject*. A stationary wall
    could otherwise certify a different person walking into the same shot."""
    moved,valid = pair.warp(previous)
    occupied = (current>.55) | (moved>.55)
    witnessed = valid & occupied
    fraction = np.count_nonzero(witnessed)/max(1,np.count_nonzero(occupied))
    iou = np.count_nonzero(valid & (current>.55) & (moved>.55))/max(1,np.count_nonzero(witnessed))
    detail = dict(flow=pair.report,subjectSupport=fraction,subjectOverlap=iou)
    if fraction<.20 or iou<.60:
        raise VisionFailure("identity_lost","Motion no longer confirms the same subject",detail,
                            "Choose a supported interval or initialize a new selection after the gap.")
    return detail


def finish(job,state,neighbors):
    i = state.index
    if i not in job.wanted:
        return
    value = state.alpha
    total = value*2.
    weight = np.full_like(value,2.)
    low,high = cv.erode(value,None),cv.dilate(value,None)
    uncertainty = np.zeros_like(value)
    witnesses = np.zeros_like(value,dtype=bool)
    for peer,pair,reverse in neighbors:
        moved,valid = pair.warp(peer.alpha,reverse)
        difference = np.abs(moved-value)
        consistent = valid & (difference<.32)
        total += np.where(consistent,np.clip(moved,low,high),0.)
        weight += consistent
        witnesses |= valid
        uncertainty = np.maximum(uncertainty,np.where(valid,difference,0.))
    current = total/weight
    confidence = 1.-np.minimum(1.,uncertainty)
    boundary = high-low>.03
    if neighbors:
        # No neighbor can improve an unregistered pixel. Keep this frame's
        # prediction there and report the missing temporal support.
        confidence[~witnesses & boundary] *= .6
    widen = min(16,round(16*np.mean(uncertainty[boundary]))) if boundary.any() else 0
    full = native(current,state.frame,job.source,widen=widen)
    if full.shape!=job.source.size[::-1]:
        raise VisionFailure("matte_gap","Native alpha has the wrong source dimensions",full.shape)
    planes,details = packet(job,state.frame,i,full,confidence,state.rgb)
    confidence = details.pop("confidence")
    separation = details.pop("separation")
    state.support.update(details)
    job.result[i] = dict(visible=True,planes=planes,support=state.support,
                         confidence=confidence,separation=separation)


def prepare(job):
    source,req = job.source,job.request
    prompted = req["provider"]=="edgesam-matanyone-e"
    grid = source.grid(short=540 if prompted else 720)
    flow = FlowProvider(job)
    points = initial = None
    npos = 0
    ref_support = {}
    if prompted:
        positives = [req["seed"],*req.get("positive",[])]
        points = np.array([*positives,*req.get("negative",[])],dtype=np.float64)
        npos = len(positives)
        _,reference = next(source.walk(job.ref,job.ref))
        initial,selection = prompt_mask(job,source.image(reference),points,npos)
        initial = cv.resize(initial,grid,interpolation=cv.INTER_NEAREST)
        del reference
        ref_support["segmentation"] = selection
    model = PromptedPortrait(job) if prompted else Portrait(job)
    job.provenance.update(grid=grid,sourceSize=source.size,edgeFormat="residual=a(F-I), alpha",
        transfer=source.color.get("transfer","source"),referencePTS=source.pts[job.ref],
        guide="native color regression",upsample="native",seed=req.get("seed"),
        positive=req.get("positive",[]),negative=req.get("negative",[]),
        model="EdgeSAM-3x + MatAnyone-E v1.0.0" if prompted else "RVM MobileNetV3")
    completed = 0
    reference = None
    checkpoint = None
    reference_neighbors = []
    for end,step in ((job.last,1),(job.first,-1)):
        if step<0 and end==job.ref:
            continue
        if step>0:
            model.reset()
        else:
            model.restore(checkpoint)
        prev = before = None
        failed = None
        if step<0:
            prev = reference
        for i,frame in source.walk(job.ref if step>0 else job.ref-1,end,block=4):
            completed += 1
            job.progress("matte",completed)
            if failed is not None:
                job.result[i] = dict(visible=False,reason="identity_lost",support=dict(firstGap=failed))
                continue
            try:
                rgb = source.image(frame,grid)
                pair = Transport(prev.rgb,rgb,flow,pts=(source.pts[prev.index],source.pts[i])) if prev else None
                alpha = model.run(rgb,initial) if prompted and i==job.ref else model.run(rgb)
                support = dict(interiorFraction=area_check(alpha,prompted))
                if not prompted:
                    alpha,support["isolatedWeakPixels"] = preview_support(alpha)
                if i==job.ref and prompted:
                    support.update(ref_support,warmup=model.warmup,
                                   **support_at_reference(alpha,points,npos,initial))
                if prev is not None:
                    support.update(continuity(prev.alpha,alpha,pair))
                sample = State(i,frame,rgb,alpha,support,pair)
            except VisionFailure as error:
                if i==job.ref or error.info["error"] not in {"identity_lost","matte_gap","flow_gap"}:
                    raise
                failed = source.pts[i]
                job.result[i] = dict(visible=False,reason=error.info["error"],support=error.info)
                continue
            if i==job.ref:
                reference = sample
                if job.first<job.ref:
                    checkpoint = model.checkpoint()
            elif prev.index==job.ref:
                reference_neighbors.append((sample,pair,True))
            else:
                finish(job,prev,[(before,prev.pair,False),(sample,pair,True)])
            before,prev = prev,sample
        if prev is not None and prev.index!=job.ref:
            finish(job,prev,[(before,prev.pair,False)])
    finish(job,reference,reference_neighbors)
    limitations = ["Opaque human pixels have no observed background"]
    if not prompted:
        limitations.append("RVM previews one principal person without target identity prompts")
    job.finish(req["provider"],limitations=limitations,
               confidence_source="mean(native separation and temporal agreement confidence plane) / 255")
