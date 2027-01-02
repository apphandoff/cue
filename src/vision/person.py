"""Prompted pose, face and anatomical hand observations.

Pose establishes a body identity and anatomical crops. Subsequent face
detections use the last measured face crop and a separate LK witness.
Hands retain their anatomical pose association at every presentation.
"""
from contextlib import ExitStack
from dataclasses import dataclass

import cv2 as cv
import mediapipe as mp
import numpy as np

from common import VisionFailure
from geometry import flow, norm, orientation, project, similarity, smooth


# Forehead, eye corners, bridge and cheek points. Neither lips nor jaw are rigid.
RIGID = [33,263,133,362,168,6,197,5,4,127,356,116,345,10,151]
POSE_IDS = [0,2,5,7,8,11,12,23,24]


def side_index(left, mirrored):
    return 1 if left == mirrored else 0


def box_iou(a,b):
    overlap = np.maximum(0,np.minimum(a[1],b[1])-np.maximum(a[0],b[0])).prod()
    union = np.prod(a[1]-a[0])+np.prod(b[1]-b[0])-overlap
    return overlap / max(1.,union)


@dataclass
class Detection:
    pts: np.ndarray
    visibility: np.ndarray | None
    rect: np.ndarray
    span: float
    mode: str
    crop: list
    hint_z: np.ndarray

    @classmethod
    def from_landmarks(cls, landmarks, crop, mode):
        left,top,width,height = crop
        pts = np.array([(p.x*width+left,p.y*height+top) for p in landmarks])
        z = np.array([p.z*width for p in landmarks])
        # The pinned face and hand models emit positions without landmark
        # visibility. Only pose supplies visibility and presence measurements.
        visible = None
        if mode=="pose":
            scores = np.array([(p.visibility,p.presence) for p in landmarks],dtype=float)
            if not np.all((0.<=scores) & (scores<=1.)):
                return None
            visible = scores.min(axis=1)
        if not np.isfinite(pts).all() or not np.isfinite(z).all():
            return None
        side = {"pose":[11,12],"face":[234,454],"hand":[5,17]}[mode]
        span = norm(pts[side[0]]-pts[side[1]])
        support = pts if visible is None else pts[visible>.40]
        if span<4 or len(support)<4:
            return None
        pad = {"pose":.18,"face":.02,"hand":.1}[mode]*span
        rect = np.stack([support.min(0)-pad,support.max(0)+pad])
        return cls(pts,visible,rect,span,mode,crop,z)


def choose(candidates, seed=None, previous=None):
    """Select by prompt once, then require agreement with a previous observation."""
    if previous is None:
        valid = [p for p in candidates if seed is None or
                 ((seed>=p.rect[0]) & (seed<=p.rect[1])).all()]
        info = {"candidates":len(candidates),"inside":len(valid)}
        if len(valid)!=1:
            return None,("identity_ambiguous" if len(valid)>1 else "seed_outside" if candidates else "person_missing"),info
        return valid[0],None,info
    options = []
    for p in candidates:
        if p.mode!=previous.mode:
            continue
        ids = np.asarray(POSE_IDS if p.mode=="pose" else RIGID)
        visible = ids if p.mode=="face" else ids[np.minimum(p.visibility[ids],previous.visibility[ids])>.45]
        if len(visible)<4:
            continue
        residual = np.median(norm(p.pts[visible]-previous.pts[visible])) / previous.span
        overlap = box_iou(previous.rect,p.rect)
        options.append((float(residual+1-overlap),residual,overlap,p))
    if not options:
        return None,"person_missing",{"candidates":len(candidates)}
    options.sort(key=lambda v:v[0])
    cost, residual, overlap, p = options[0]
    info = dict(candidates=len(candidates),normalizedResidual=residual,iou=overlap)
    if residual>=.20:
        return None,"identity_lost",info
    if len(options)>1:
        info["margin"] = options[1][0]-cost
        if info["margin"]<.15:
            return None,"identity_ambiguous",info
    return p,None,info


def square(size, center, width):
    w,h = size
    side = int(min(w,h,max(80,round(width))))
    left,top = np.clip(np.rint(center-side/2),[0,0],[w-side,h-side]).astype(int)
    return [int(left),int(top),side,side]


def image(rgb,crop,limit):
    x,y,w,h = crop
    array = rgb[y:y+h,x:x+w]
    scale = min(1.,limit/max(w,h))
    if scale<1:
        array = cv.resize(array,None,fx=scale,fy=scale,interpolation=cv.INTER_AREA)
    return mp.Image(image_format=mp.ImageFormat.SRGB,data=np.ascontiguousarray(array))


class Detectors:
    def __init__(self, models, stack):
        self.models = {}
        api = mp.tasks.vision
        for part in ("pose","face","hand"):
            if part not in models:
                continue
            options = {f"num_{part}s":4,f"min_{part}_detection_confidence":.42,
                       f"min_{part}_presence_confidence":.45}
            cls = part.capitalize()+"Landmarker"
            settings = getattr(api,cls+"Options")(
                base_options=mp.tasks.BaseOptions(model_asset_path=models[part]),**options)
            self.models[part] = stack.enter_context(getattr(api,cls).create_from_options(settings))

    def detect(self,rgb,kind,crop=None):
        crop = crop or [0,0,rgb.shape[1],rgb.shape[0]]
        result = self.models[kind].detect(image(rgb,crop,960 if kind=="pose" else 640))
        landmarks = getattr(result,kind+"_landmarks")
        found = []
        for j,items in enumerate(landmarks):
            detection = Detection.from_landmarks(items,crop,kind)
            if detection is None:
                continue
            if kind=="hand":
                label = result.handedness[j][0]
                detection.side = label.category_name.lower()
                detection.score = float(label.score)
            found.append(detection)
        return found

    def face(self,rgb,body,ids=RIGID):
        if body.mode=="face":
            # A face-only reference lacks pose witnesses. Measure repeatability
            # at the requested landmarks under a second crop of the same frame.
            crop = square(rgb.shape[1::-1],body.pts[1],2.*body.span)
            if crop==body.crop:
                crop = square(rgb.shape[1::-1],body.pts[1],1.6*body.span)
                if crop==body.crop:
                    return None,"landmark_uncertain",dict(crop=crop)
            peer,reason,info = choose(self.detect(rgb,"face",crop),previous=body)
            info["crop"] = crop
            if peer is None:
                return None,reason,info
            info["cropDisagreement"] = np.max(norm(peer.pts[ids]-body.pts[ids]))
            return body,None,info
        crop = square(rgb.shape[1::-1],body.pts[0],1.60*body.span)
        faces = self.detect(rgb,"face",crop)
        ranked = sorted(((norm(f.pts[1]-body.pts[0])/body.span,f) for f in faces),key=lambda v:v[0])
        info = dict(candidates=len(faces),crop=crop)
        if not ranked or ranked[0][0]>.25:
            return None,"face_missing",info
        info["relativeDistance"] = ranked[0][0]
        if len(ranked)>1 and ranked[1][0]-ranked[0][0]<.15:
            return None,"identity_ambiguous",info
        return ranked[0][1],None,info

    def hand(self,rgb,body,side,mirrored):
        offset = side_index(side=="left",mirrored)
        wrist = body.pts[15+offset]
        opposite = body.pts[16-offset]
        info = dict(side=side,poseJoint=15+offset,poseVisibility=body.visibility[15+offset])
        if body.visibility[15+offset]<.45:
            return None,"wrist_occluded",info
        center = wrist+.21*(wrist-body.pts[13+offset])
        region = square(rgb.shape[1::-1],center,1.42*body.span)
        options = []
        for crop in (region,None):
            for p in self.detect(rgb,"hand",crop):
                distance = norm(p.pts[0]-wrist)/body.span
                other = norm(p.pts[0]-opposite)/body.span
                label = p.side if not mirrored else ("left" if p.side=="right" else "right")
                if distance>.27 or (other+.03<distance and body.visibility[16-offset]>.55):
                    continue
                if label!=side and p.score>.75:
                    continue
                cost = distance + (.1 if label!=side else 0.)
                options.append((cost,p,distance))
            if options:
                break
        if not options:
            return None,"hand_missing",info
        options.sort(key=lambda v:v[0])
        if len(options)>1 and options[1][0]-options[0][0]<.15:
            return None,"identity_ambiguous",info
        _,p,distance = options[0]
        info.update(crop=p.crop,detectorHand=p.side,handednessScore=p.score,wristDistance=distance)
        return p,None,info


def anchor(obs,kind,ids):
    points = obs.pts
    if obs.visibility is not None and np.min(obs.visibility[ids])<.50:
        return None
    if kind=="face":
        a,b = points[[33,263]]
        rigid = points[RIGID]
    elif kind=="hand":
        a,b = points[[5,17]]
        rigid = points[[0,5,9,13,17]]
    else:
        pair = ids if len(ids)==2 else [12,11]
        a,b = points[pair]
        rigid = points[[11,12,23,24]]
    if norm(b-a)<4:
        return None
    return np.mean(points[ids],axis=0),orientation(b-a),norm(b-a),rigid


def refine(g0,g1,previous,current,span,rigid,rigid_before):
    """Check a detector displacement against a local independent motion fit.
    A failed fit never substitutes a prediction for an unseen landmark."""
    radius = max(13.,min(110.,span*(.24 if not rigid else .66)))
    # Limit corner search to the measured part, keeping a filter border.
    x,y = np.maximum(0,np.floor(previous-radius-5)).astype(int)
    r,b = np.ceil(previous+radius+5).astype(int)
    patch = g0[y:b,x:r]
    mask = np.zeros_like(patch)
    cv.circle(mask,tuple(np.rint(previous-.5-[x,y]).astype(int)),round(radius),255,-1)
    features = cv.goodFeaturesToTrack(patch,42,.01,4,mask=mask,blockSize=5)
    info = dict(corners=0 if features is None else len(features))
    if features is None or len(features)<6:
        return None,info
    features = features.reshape(-1,2)+.5+[x,y]
    guess = features+current-previous
    if rigid:
        try:
            guess = project(similarity(rigid_before[0],rigid_before[1]),features)
        except ValueError:
            return None,info
    p, valid, fb = flow(g0,g1,features,guess,fb=1.,crop=True)
    info["matches"] = int(valid.sum())
    if valid.sum()<6:
        return None,info
    x, y = features[valid],p[valid]
    m, support = cv.estimateAffinePartial2D(x,y,method=cv.RANSAC,ransacReprojThreshold=2.)
    info["features"] = 0 if m is None else int(support.sum())
    if info["features"]<6:
        return None,info
    ok = support.ravel().astype(bool)
    info["roundTripMax"] = np.max(fb[valid][ok])
    residual = norm(x[ok]@m[:,:2].T+m[:,2]-y[ok])
    try:
        h = similarity(x[ok],y[ok],1/(.5+residual**2))
    except ValueError:
        return None,info
    estimate = project(h,previous)
    error = norm(estimate-current)
    info.update(medianError=np.median(residual),innovation=error)
    if error>max(6.,span*.15) or np.median(residual)>1.5:
        return None,info
    # Use observed image motion to suppress detector jitter while staying tied
    # to this frame's measured anatomy rather than integrating drift.
    k = .58 if rigid else .26
    return current+k*(estimate-current),info


def prepare(job):
    req = job.request
    name = req.get("part","head")
    kind,ids = req["landmark"]["model"],req["landmark"]["ids"]
    mirrored = req.get("mirrored",False)
    s = job.source
    size = np.array(s.grid(longest=960))
    seed = np.array(req["seed"])*size if req.get("seed") is not None else None
    noise = {"face":.008,"pose":.022,"hand":.03}[kind]
    job.provenance.update(grid=size,poseMaxSide=960,cropMaxSide=640,mirrored=mirrored,
                          confidenceThreshold=.35,visibility="minimum of pose visibility and presence",
                          precisionFactor="1 / (1 + sigmaGrid / (0.08 * span))",
                          sigmaGrid=f"max(0.65, {noise} * span) plus min(5, 0.15 * innovation) when measured",
                          flow=dict(method="pyramidal LK",roundTrip=1.,minInliers=6,units="analysis grid px"),
                          visibilityThreshold=.5,part=name,model=kind,landmarks=ids)
    convert = lambda frame:s.image(frame,tuple(size))
    completed = 0
    with ExitStack() as stack:
        detector = Detectors(job.models,stack)
        for end,step in [(job.last,1),(job.first,-1)]:
            if step<0 and job.ref==job.first:
                continue
            previous = previous_rgb = None
            last = None
            template = None
            identity_mode = "pose"
            for i,rgb in s.walk(job.ref,end,convert,block=12):
                if step<0 and i==job.ref:
                    previous,last,template,identity_mode,previous_rgb = initial
                    continue
                completed += 1
                job.progress("landmarks",completed)
                # Pose disambiguates a body seed at the reference. Once a face
                # is identified, track the same rigid landmarks directly and
                # verify them under a second crop, also for distant faces.
                crop = None
                if identity_mode == "face" and previous is not None:
                    crop = square(size, previous.pts[1], 2.6*previous.span)
                candidates = detector.detect(rgb,identity_mode,crop)
                if not candidates and i==job.ref and kind=="face":
                    identity_mode = "face"
                    candidates = detector.detect(rgb,"face")
                body,reason,meta = choose(candidates,seed,previous)
                # At an abrupt turn or cut the face may leave the crop.
                # Re-establish identity through both body observations,
                # never by picking an arbitrary face in the new frame.
                reidentified = False
                if body is None and identity_mode == "face" and previous_rgb is not None:
                    old_pose,_,_ = choose(detector.detect(previous_rgb,"pose"),seed=previous.pts[1])
                    if old_pose:
                        body,reason,meta = choose(detector.detect(rgb,"pose"),previous=old_pose)
                        reidentified = body is not None
                support = dict(identity=meta,identityMode="pose" if reidentified else identity_mode,
                               model=kind,landmarks=ids)
                observation = body
                if body is not None:
                    if not reidentified:
                        previous = body
                    if kind=="face" and body.mode=="face" and last is not None:
                        # A successful rigid LK fit is already an independent
                        # observation. Repeat the detector only without one.
                        support["face"] = dict(crop=body.crop)
                    elif kind=="face":
                        observation,reason,support["face"] = detector.face(rgb,body,ids)
                    elif kind=="hand":
                        side = name.split("_")[0]
                        observation,reason,support["hand"] = detector.hand(rgb,body,side,mirrored)
                result = anchor(observation,kind,ids) if observation else None
                if result is None:
                    reason = reason or "landmark_uncertain"
                    if i==job.ref:
                        raise VisionFailure(reason,"No unambiguous visible anchor at the reference",support,
                            "Choose a reference showing the requested part and an interior identity seed.")
                    job.result[i] = dict(visible=False,reason=reason,support=support)
                    last = None
                    continue
                center,axes,scale,rigid = result
                support.update(rawLandmarks=observation.pts[ids]/size,span=scale,crop=observation.crop)
                if body.mode=="face":
                    witness = 1./(1.+support["face"].get("cropDisagreement",0.)/(.08*scale))
                else:
                    joints = ([0,2,5] if kind=="face" else
                              [support["hand"]["poseJoint"]] if kind=="hand" else ids)
                    support.update(visibility=body.visibility[joints],visibilityLandmarks=joints)
                    witness = np.min(support["visibility"])
                support["witness"] = witness
                if kind=="face":
                    support.update(rigidIndices=RIGID,rigidUV=rigid/size,relativeZ=observation.hint_z[RIGID]/size[0])
                gray = cv.cvtColor(rgb,cv.COLOR_RGB2GRAY)
                corrected = center
                sigma = max(.65,noise*scale)
                if kind == "face":
                    previous, previous_rgb, identity_mode = observation, rgb, "face"
                if reidentified:
                    # Independent confirmation with a second crop is required
                    # before starting a new run without temporal flow support.
                    peer,reason,check = detector.face(rgb,observation,ids)
                    if peer is None or check["cropDisagreement"] > .08*scale:
                        job.result[i] = dict(visible=False,reason=reason or "landmark_uncertain",support=support)
                        last = None
                        continue
                    support.update(reacquired=check)
                    last = None
                if last is not None:
                    old,gray0,rigid0,previous_scale = last
                    corrected,local = refine(gray0,gray,old,center,scale,kind in ("face","hand"),(rigid0,rigid))
                    support["local"] = local
                    jump = (scale/previous_scale<.45 or scale/previous_scale>2.2 or
                            ("innovation" in local and norm(center-old)>max(8.,body.span*.30)
                             and local["innovation"]>max(8.,scale*.15)))
                    if corrected is None or jump:
                        job.result[i] = dict(visible=False,reason="landmark_jump" if jump else "flow_gap",support=support)
                        # The next pair can verify fresh detector positions.
                        # Never carry a failed motion estimate into that fit.
                        last = (center,gray,rigid,scale)
                        continue
                    if body.mode=="face":
                        witness = 1./(1.+local["innovation"]/(.08*scale))
                        support["witness"] = witness
                    sigma += min(5.,local["innovation"]*.15)
                if np.any(center<0) or np.any(center>=size):
                    if i==job.ref:
                        raise VisionFailure("landmark_offscreen","Reference landmark is outside the image")
                    job.result[i] = dict(visible=False,reason="landmark_offscreen",support=support)
                    last = None
                    continue
                if template is None:
                    template = rigid
                if kind=="face":
                    # Orientation and visible span remain the eye line, even
                    # through out-of-plane turns. Rigid fit quantifies distortion.
                    h = similarity(template,rigid)
                    err = norm(project(h,template)-rigid)
                    h = similarity(template,rigid,1/(1+err**2))
                    support["rigidResidual"] = np.median(norm(project(h,template)-rigid))
                precision = 1./(1.+sigma/(.08*scale))
                support.update(detectedUV=center/size,sigmaGrid=sigma,precisionFactor=precision)
                confidence = witness*precision
                if confidence<.35 or (body.mode=="pose" and witness<.5):
                    if i==job.ref:
                        raise VisionFailure("track_gap","The selected landmark lacks reference support",support)
                    job.result[i] = dict(visible=False,reason="landmark_uncertain",support=support)
                    last = None
                    continue
                job.result[i] = dict(visible=True,confidence=confidence,rawUV=corrected/size,axes=axes,scale=scale/size[0],
                                     support=support,_sigma=sigma*min(s.size)/min(size))
                last = (corrected,gray,rigid,scale)
                if i==job.ref:
                    initial = (previous,last,template,identity_mode,previous_rgb)
    run = {}
    for i in sorted(job.result):
        if "reacquired" in job.result[i]["support"] and run:
            smooth(run,s,acceleration=2100)
            run = {}
        run[i] = job.result[i]
    smooth(run,s,acceleration={"pose":4500,"face":2100,"hand":11000}[kind])
    limits = ["2D source observation only"]
    if kind=="hand":
        limits.append("Pose visibility measures the wrist only. Handedness helps identify the hand. "
                      "The detector supplies no fingertip visibility.")
    if kind=="face":
        limits.append("Face landmarks have no individual visibility scores.")
    job.provenance["witness"] = ("pose visibility at prompt, 1 / (1 + (LK innovation or crop disagreement) / (0.08 * span)) on face crops"
                                 if kind=="face" else "min(visibility) over visibilityLandmarks")
    job.finish("mediapipe-"+kind+"-lk-rts",limitations=limits,confidence_source="witness * precisionFactor")
