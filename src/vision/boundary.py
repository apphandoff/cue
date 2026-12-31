"""Audit the *supported* band of a prompted matte against the actual exposure.

A solvable RGB equation alone is no evidence that a highlight belongs to a
person. Register clean endpoint samples through both neighbors. Only transfer
their colors, never the location, opacity or high frequencies of a contour.
"""
import cv2 as cv
import numpy as np
from scipy.spatial import cKDTree

LUMA = np.float32([.2126, .7152, .0722])


def correspond(source, pair, x, y):
    """Transport pixel centers on the analysis grid, but read native texels.
    OpenCV remap has a 32767 row limit, including for sparse lookups."""
    scale = pair.full/source.size
    points = (np.column_stack([x, y])+.5)*scale
    xy, valid = zip(*(pair.prompts(points[i:i+30000]) for i in range(0, len(x), 30000)))
    u, v = np.clip(np.floor(np.concatenate(xy)/scale).astype(int), 0, np.array(source.size)-1).T
    return u, v, np.concatenate(valid)


def interior(frame, foreground, erosion):
    a = frame.rgba[:, :, 3]
    endpoint = (a == int(foreground)) & (frame.validity == (128 if foreground else 255))
    return cv.erode(np.uint8(endpoint & (frame.confidence >= 128)), None, iterations=erosion)


def registered(source, current, peers, side, region, step):
    """Each seed is its own three-presentation witness. Require the same
    side of the boundary in each image, reciprocal flow and stable RGB."""
    mask = interior(current, side, 2)
    v, u = np.nonzero((region & mask)[::step, ::step])
    v *= step
    u *= step
    if not len(u):
        return None
    colors = [source.linear_at(current.frame, u, v)]
    good = np.ones(len(u), bool)
    for peer, pair in peers:
        x, y, ok = correspond(source, pair, u, v)
        color = source.linear_at(peer.frame, x, y)
        good &= ok & (interior(peer, side, 1)[y, x] != 0)
        good &= np.linalg.norm(color-colors[0], axis=1) < .11
        colors.append(color)
    if good.sum() < 24:
        return None
    return cKDTree(np.column_stack([u[good], v[good]])), np.mean(colors, axis=0)[good]


def guide(pool, points, radius, tolerance):
    tree, colors = pool
    distance, index = tree.query(points, k=24, workers=2)
    samples = colors[index]
    center = np.median(samples, axis=1)
    consistent = np.linalg.norm(samples-center[:, None, :], axis=2) < tolerance
    agree = (distance <= radius) & consistent
    count = agree.sum(axis=1)
    estimate = (samples*agree[:, :, None]).sum(axis=1)/np.maximum(count[:, None], 1).astype(np.float32)
    return estimate, count > 12


def thin_lines(source, frame):
    # This filter selects candidates. Never use its values for the solve.
    gray = source.image(frame, gray=True)
    kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, (5, 5))
    return cv.morphologyEx(gray, cv.MORPH_BLACKHAT, kernel) >= 5


def strands(source, current, peers, alpha, radius):
    """Reconsider a zero only for a narrow native ridge that connects to
    the selected subject and recurs at its transported position."""
    line = thin_lines(source, current.frame)
    width = 2*radius+1
    near = cv.dilate(np.uint8(alpha > 0), np.ones((width, width), 'u1'))
    _, labels = cv.connectedComponents(np.uint8(line & (near != 0)))
    attached = np.zeros(labels.max()+1, bool)
    attached[labels[alpha > .08]] = True
    attached[0] = False
    y, x = np.nonzero((alpha == 0) & attached[labels])
    result = np.zeros_like(line)
    if not len(x):
        return result
    ok = np.ones(len(x), bool)
    for peer, pair in peers:
        u, v, valid = correspond(source, pair, x, y)
        ridge = cv.dilate(np.uint8(thin_lines(source, peer.frame)), None, iterations=2)
        ok &= valid & (ridge[v, u] != 0)
    result[y[ok], x[ok]] = True
    return result


def texture_support(source, current, region, radius):
    # Only used *after* registered endpoint agreement. High-frequency
    # colors have to be measured on this frame, before temporal averaging.
    y, x = np.nonzero(region & interior(current, True, 2))
    scale = np.float32([2/radius, 2/radius, 1/.08, 1/.08, 1/.08])
    return cKDTree(np.column_stack([x, y, source.linear_at(current.frame, x, y)])*scale), scale


def retain_texture(pool, x, y, image, adjacent, packet):
    """Inside a covered region a highlight need not be a transparent hole.
    Require multiple nearby, independently opaque samples with that color.
    Mix the two physical explanations of this very pixel. Never copy a
    neighbor's texture or displace the outer contour.
    """
    inside = (adjacent > .4) & (packet[:, 3] > .4) & (packet[:, 3] < 1.)
    if not inside.any():
        return
    tree, scale = pool
    points = np.column_stack([x[inside], y[inside], image[inside]])*scale
    distance, _ = tree.query(points, k=[5], workers=2, distance_upper_bound=2.)
    u = np.minimum(1., (adjacent[inside]-.4)/.4)
    mix = (u*u*(3.-2*u)*np.maximum(0., 1.-.25*distance[:, 0]**2)**2)[:, None]
    # Convex interpolation in (signed residual, coverage) preserves the
    # opposite premultiplied contributions. Opaque is exactly (0,0,0,1).
    packet[inside] = packet[inside]*(1.-mix) + np.float32([0, 0, 0, 1])*mix
    packet[packet[:, 3] == 1., :3] = 0


def solve(image, prior, fg, bg, supported, edge, adjacent):
    """Choose the endpoint weights from native luma, not from the old
    residual. A camera-sharpened bright side lobe beyond the plate is a
    background observation, never a reason to increase subject coverage.
    Only an isolated, over-range lobe can overturn a saturated foreground.
    """
    contrast = (bg-fg) @ LUMA
    supported = supported & (abs(contrast) > .23)
    t = ((bg-image) @ LUMA)/np.where(supported, contrast, 1.)
    delta = image-bg
    ring = (contrast > .30) & (delta.min(axis=1) > 0) & (delta @ LUMA > .04) & (np.ptp(delta, axis=1) < .13)
    ring &= (adjacent < .4) & edge & ((prior < 1.) | (image.max(axis=1) > 1.))
    detail = (prior == 0.) & (contrast > .30) & (t > .065) & (t < .75)
    mixed = (prior > 0.) & (prior < 1.)
    a = t.clip(0., 1.).astype(np.float16).astype(np.float32)
    residual = np.linalg.norm(image-bg-a[:, None]*(fg-bg), axis=1)
    # A sharp native transition can contradict the previous coverage. Away
    # from that transition retain the prior on disagreement or low contrast.
    fits = (abs(t-prior) < .38) & (residual < .105)
    exterior = edge & (abs(t) < .15) & (residual < .115)
    change = supported & (ring | (detail & (residual < .08)) | (mixed & (fits | exterior)))
    ids = np.flatnonzero(change)
    a[ring] = 0.
    a = a[ids, None]
    f, b, color = fg[ids], bg[ids], image[ids]
    # Constrain chroma to the measured foreground on translucent strands.
    # Let the source carry its own texture as the wall contribution vanishes.
    # Project once onto the physical premultiplied range using stored alpha.
    clear = 1.-a
    weight = a*a/(a*a + 36.*clear*clear)
    person = a*f + weight*(color-a*f-clear*b)
    low, high = np.minimum(color, 0.), np.maximum(color, 1.)
    person = np.clip(person, np.maximum(a*low, color-clear*high), np.minimum(a*high, color-clear*low))
    signed = np.where((a > 0.) & (a < 1.), person-a*color, 0.)
    return ids, np.column_stack([signed, a]).astype(np.float16)


def audit(source, current, peers, rgba, validity):
    """Only existing observations enter this pass. Unknowns have a separate
    two-guide reconstruction gate and cannot be rescued by this estimator."""
    scale = min(source.size)/1080.
    radius = max(24, round(68*scale))
    alpha = current.rgba[:, :, 3].astype(np.float32)
    fringe = strands(source, current, peers, alpha, max(6, round(20*scale)))
    adjacent = cv.erode(alpha, None)
    eligible = (current.validity != 0) & (current.confidence >= 64)
    y, x = np.nonzero(eligible & (fringe | ((alpha > 0) & ((alpha < 1.) | (adjacent < .4)))))
    if not len(x):
        return {}
    band = np.zeros_like(alpha, 'u1')
    band[y, x] = 1
    region = cv.dilate(band, np.ones((2*radius+1,)*2, 'u1'))
    sides = [registered(source, current, peers, side, region, max(1, round(2*scale))) for side in (True, False)]
    if any(pool is None for pool in sides):
        return {}
    texture = texture_support(source, current, region, radius)
    gray = source.image(current.frame, gray=True)
    sharp = cv.dilate(gray, None, iterations=2)-cv.erode(gray, None, iterations=2)
    changes = dict(refit=0, overRange=0, strands=0)
    for i in range(0, len(x), 16384):
        u, v = x[i:i+16384], y[i:i+16384]
        points = np.column_stack([u, v])
        fg, front = guide(sides[0], points, radius, .08)
        bg, back = guide(sides[1], points, radius, .05)
        image = source.linear_at(current.frame, u, v)
        ids, packet = solve(image, alpha[v, u], fg, bg, front & back, sharp[v, u] > 55, adjacent[v, u])
        u, v = u[ids], v[ids]
        retain_texture(texture, u, v, image[ids], adjacent[v, u], packet)
        changed = (rgba[v, u] != packet).any(axis=1)
        changes['refit'] += int(changed.sum())
        changes['overRange'] += int(((alpha[v, u] == 1) & changed).sum())
        changes['strands'] += int(((alpha[v, u] == 0) & changed).sum())
        rgba[v, u] = packet
        validity[v, u] = np.where(packet[:, 3] == 1, 128, 255)
    return changes
