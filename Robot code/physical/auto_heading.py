"""Strict camera heading and bounded evidence for a stationary checkpoint."""
from collections import deque
import math

HEADING_MODES = ('OFF', 'SHADOW', 'ACTIVE')
NEAR_EDGE_HEADING = ('S', 'W', 'N', 'E')
HEADING_NAMES = {'N': 'NORTH', 'E': 'EAST', 'S': 'SOUTH', 'W': 'WEST'}
HEADING_FRAMES = 3
MAX_PROCESSING_AGE = .25
TASK_HEADING_AGE = .55
# Display and existing READY can ride through two missed full scans (~0.8 s).
HEADING_HOLD = .95
ACQUISITION_WINDOW = 1.15
NATIVE_METHODS = ('TUNED', 'DEFAULT')


def refit_hint(gray, corners, cv, np):
    """Locate each corner in current pixels before validating the entire marker."""
    seeds = np.asarray(corners, dtype=np.float32).reshape(4, 2)
    height, width = gray.shape
    points = []
    for x, y in seeds:
        left, top = int(round(x))-6, int(round(y))-6
        if left < 1 or top < 1 or left+13 >= width or top+13 >= height:
            return None
        candidates = cv.goodFeaturesToTrack(gray[top:top+13, left:left+13], 4, .08, 2)
        if candidates is None:
            return None
        candidates = candidates.reshape(-1, 2) + np.float32([left, top])
        distances = ((candidates-[x, y])**2).sum(axis=1)
        index = int(distances.argmin())
        if distances[index] > 25:
            return None
        points.append(candidates[index])
    return np.asarray(points, dtype=np.float32)


def map_supports_heading(layout, marker_id):
    if not layout or layout.get('frame') != 'MAP_N_W_UP' or layout.get('markerDictionary') != 'DICT_4X4_50':
        return False
    marker = next((m for m in layout['markers'] if m['arucoId'] == marker_id), {})
    yaw = marker.get('markerYawDeg')
    # Canonical +X points east. The marker's top points map north.
    return type(yaw) in (float, int) and math.isfinite(yaw) and abs((yaw + 270) % 360 - 180) <= 2


def inspect_heading(gray, corners, ident, decode_exact, dst, cv, np, diagnostics=None):
    height, width = gray.shape
    q = np.asarray(corners, dtype=np.float32).reshape(4, 2)
    if diagnostics is not None:
        diagnostics['reason'] = 'invalid_geometry'
    if not np.isfinite(q).all() or not cv.isContourConvex(q):
        return None
    if (np.any(q < 2) or np.any(q > [width-3, height-3]) or
            abs(cv.contourArea(q))*640*480/(width*height) < 1200 or q[:,1].max() < .52*height or
            abs(q[:,0].mean()-width*.5) > .18*width):
        return None
    span = float(np.ptp(q[:,1]))
    if span < .065*height:
        return None
    heights = (q[:,1] + np.roll(q[:,1], -1))*.5
    rank = np.argsort(heights)
    edge = int(rank[-1])
    if diagnostics is not None:
        diagnostics['reason'] = 'ambiguous_angle'
    if (heights[edge] - heights[rank[-2]])/span < .28:
        return None
    for i in (edge, (edge+2)%4):
        dx, dy = q[(i+1)%4]-q[i]
        if abs(dx) < 1 or abs(dy/dx) > .30:
            return None
    patch = cv.warpPerspective(gray, cv.getPerspectiveTransform(q, dst), (144, 144))
    bits = decode_exact(patch)
    if bits is None or (bits['id'], bits['rotation']) != (ident, 0):
        if diagnostics is not None:
            diagnostics['reason'] = 'strict_bits_or_orientation'
        return None
    if diagnostics is not None:
        diagnostics['reason'] = None
    return NEAR_EDGE_HEADING[edge]


class HeadingEvidence:
    def __init__(self):
        self.context = self.last_frame = None
        self.hits = deque(maxlen=HEADING_FRAMES)
        self.confirmed = False
        self.native_at = None
        self.generation = 0
        self.diagnostics = {}

    def reset(self):
        self.hits.clear()
        self.confirmed = False
        self.native_at = None
        self.generation += 1

    def update(self, context, stamp, seq, ids, direction, invalidate, method='TUNED', reason=None):
        previous = self.hits[-1] if self.hits else None
        reset_reason = None
        if context != self.context:
            self.reset()
            self.last_frame = None
            self.context = context
            reset_reason = 'context_changed'
        if self.last_frame and (stamp <= self.last_frame[0] or seq <= self.last_frame[1]):
            self.diagnostics = dict(reason='out_of_order', method=method, frames=len(self.hits))
            return None
        self.last_frame = (stamp, seq)
        if invalidate or (self.hits and ids and ids != [self.hits[-1][1]]):
            self.reset()
            reset_reason = 'marker_conflict' if invalidate else 'checkpoint_changed'
        elif self.hits and direction is not None and direction != self.hits[-1][2]:
            self.reset()
            reset_reason = 'direction_changed'
        elif self.hits and stamp-self.hits[-1][0] >= HEADING_HOLD:
            self.reset()
            reset_reason = 'evidence_expired'
        elif self.native_at is not None and stamp-self.native_at >= HEADING_HOLD:
            self.reset()
            reset_reason = 'native_anchor_expired'
        if direction is not None and not invalidate:
            if method in NATIVE_METHODS:
                self.native_at = stamp
            self.hits.append((stamp, ids[0], direction, method))
        if not self.confirmed:
            while self.hits and stamp-self.hits[0][0] > ACQUISITION_WINDOW:
                self.hits.popleft()
            self.confirmed = (len(self.hits) == HEADING_FRAMES and self.native_at is not None
                              and self.native_at >= self.hits[0][0])
        latest = self.hits[-1] if self.hits else previous
        self.diagnostics = dict(reason=reset_reason or reason or ('confirmed' if self.confirmed else 'collecting'),
                                method=method, frames=len(self.hits), confirmed=self.confirmed,
                                ageMs=round((stamp-latest[0])*1000, 1) if latest else None)
        if not self.hits:
            return None
        capture, ident, observed, source = self.hits[-1]
        return dict(t=capture, id=ident, direction=observed, frames=len(self.hits), confirmed=self.confirmed,
                    method=source, generation=self.generation, nativeAt=self.native_at)
