"""Pixel-only line following and distinct-frame ArUco confirmation. No metric pose."""
from adaptive_line import choose_forward, forward_paths

STILL_MARKER_AGE = .55
MOVING_MARKER_AGE = .24


def is_line_demo(profile):
    return profile.get('navigationMode')=='MARKER_LINE_DEMO'


class MarkerLineVision:
    def __init__(self, profile, cv2, np):
        self.p,self.cv,self.np=profile,cv2,np
        self.markers={}
        self.line={}
        self.marker_history=[]
        self.previous_path=None
        self.marker_context=None
        self.stationary_geometry=None

    def vision(self, gray, corners, ids, now):
        self.update_markers(corners, ids, now)
        self.update_line(gray, corners, now)

    def clear_markers(self):
        self.markers = {}
        self.marker_history = []
        self.stationary_geometry = None

    def update_markers(self, corners, ids, now, context=None):
        if self.marker_context != context:
            self.clear_markers()
            self.marker_context=context
        if self.marker_history and now <= self.marker_history[-1][0]:
            return
        if context and context[1] and len(ids) == 1:
            corners_array = self.np.asarray(corners[0], dtype=self.np.float32).reshape(4, 2)
            center = corners_array.mean(axis=0)
            area = self.cv.contourArea(corners_array)
            prior = self.stationary_geometry
            if prior is not None and (ids[0] != prior[0] or
                    self.np.linalg.norm(center-prior[1]) > .10*area**.5 + 8 or
                    not .65 <= area/prior[2] <= 1.55):
                self.clear_markers()
            self.stationary_geometry = (ids[0], center, area)
        previous=self.markers
        required=self.p.get('markerConfirmFrames',2)
        self.marker_history.append((now,set(ids)))
        del self.marker_history[:-(required+1)]
        observed={}
        for points,ident in zip(corners,ids):
            ident=int(ident)
            hits=0
            misses=0
            last_hit=now
            for stamp,frame_ids in reversed(self.marker_history):
                if not 0<=last_hit-stamp<(STILL_MARKER_AGE if context and context[1] else MOVING_MARKER_AGE):
                    break
                if ident in frame_ids:
                    hits+=1
                    last_hit=stamp
                else:
                    misses+=1
                    if misses>1:
                        break
            observed[ident]=dict(t=now,stableFrames=hits,visible=True,
                stationaryCapture=context[1] if context else None,
                areaPx=float(self.cv.contourArea(self.np.asarray(points,dtype=self.np.float32).reshape(4,2))))
        for ident,old in previous.items():
            if (ident not in observed and old['visible'] and old['stableFrames']>=required
                    and 0<=now-old['t']<=.25):
                observed[ident]=dict(old,visible=False)
        self.markers=observed

    def update_line(self, gray, corners, now):
        paths = forward_paths(gray, self.cv, self.np, self.previous_path, corners)
        selected = choose_forward(paths)
        if selected is None:
            selected = choose_forward(forward_paths(gray, self.cv, self.np, self.previous_path, corners, far_local=True))
        self.previous_path = selected
        if selected is None:
            self.line = dict(t=now, visible=False, error=None, steer=0)
            return
        error = .5 * (selected['near'] + selected['far'])
        steer = -self.p.get('lineKp', .6) * error
        limit = self.p.get('maxLineSteerRad', .2)
        self.line = dict(t=now, visible=True, error=error, steer=max(-limit, min(limit, steer)),
                         support=selected['support'], continuous=selected['continuous'],
                         observed=selected['observed'])
