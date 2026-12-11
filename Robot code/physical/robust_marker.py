"""RobustScan for checkpoint IDs. Corrected corners are never used for metric pose."""
from collections import deque
import threading
import time

import cv2 as cv
import numpy as np

from aruco_fallback import AdaptiveDetector
from line_vision import MOVING_MARKER_AGE, STILL_MARKER_AGE
from auto_heading import HeadingEvidence, MAX_PROCESSING_AGE, NATIVE_METHODS, inspect_heading, refit_hint


class RobustMarkerDecoder:
    """New-pixel decoding with short-lived geometry hint, never a cached ID."""
    def __init__(self, allowed, detector, default_detector):
        self.allowed=frozenset(allowed)
        self.detector=detector
        self.adaptive=AdaptiveDetector(default_detector)
        self.hint = self.hint_id = None
        self.hint_stamp = self.last_full_scan = self.last_probe = -1e9
        self.unread_candidate = None
        self.dst=np.float32([[0,0],[143,0],[143,143],[0,143]])
    def geometry(self,gray,corners):
        h,w=gray.shape[:2];p=self.adaptive.order(corners)
        if not np.isfinite(p).all() or not cv.isContourConvex(p):return None
        if p[:,0].min()<1 or p[:,1].min()<1 or p[:,0].max()>w-2 or p[:,1].max()>h-2:return None
        area=cv.contourArea(p)
        if area<max(500,gray.size*.0018) or area>.85*gray.size:return None
        if np.min(np.linalg.norm(p-np.roll(p,1,axis=0),axis=1))<18:return None
        return p
    def exact(self,gray,corners,curved=True):
        p=self.geometry(gray,corners)
        if p is None:return None
        try:
            patch=cv.warpPerspective(gray,cv.getPerspectiveTransform(p,self.dst),(144,144))
            decoded=self.adaptive.decode_exact(patch)
            if decoded is not None:return decoded['id'],np.roll(p,decoded['rotation'],axis=0).reshape(1,4,2),'EXACT_PLANAR'
            if curved:
                r=self.adaptive.curve_candidate(gray,p)
                if r is not None and self.geometry(gray,r[1]) is not None:return r[0]['id'],r[1],'CURVE_GRID'
        except (cv.error,ValueError,np.linalg.LinAlgError):pass
        return None
    def remember(self,hits,stamp):
        self.hint = hits[0][1].copy() if len(hits) == 1 else None
        self.hint_id = hits[0][0] if len(hits) == 1 else None
        self.hint_stamp = stamp
    def opencv_hits(self, gray, corners, ids, method):
        # Use the successful dictionary decode directly, as V2.4.1 did.
        # The worker still rejects nested/duplicate markers before confirming.
        hits = []
        for quad, ident in zip(corners, [] if ids is None else ids.ravel()):
            if int(ident) in self.allowed and self.geometry(gray, quad) is not None:
                hits.append((int(ident), quad, method))
        return hits

    def scan(self,gray,stamp,urgent=False,stationary=False):
        self.unread_candidate = None
        self.native_count = 0
        self.native_ids = ()
        use_hint=self.hint is not None and 0<stamp-self.hint_stamp<=.55
        if stationary and use_hint and stamp-self.last_full_scan < .35:
            # Re-read the current pixels in the proven region. Periodic full
            # scans still discover other tags and check for geometric conflicts.
            hit = self.exact(gray, self.hint, curved=False)
            if hit is not None and hit[0] == self.hint_id and hit[0] in self.allowed:
                self.remember([hit], stamp)
                return [hit[1]], [hit[0]], 'HINT_'+hit[2]
        self.last_full_scan = stamp
        c, ids, rejected = self.detector.run(gray)
        self.native_count = len(ids) if ids is not None else 0
        self.native_ids = () if ids is None else ids.ravel()
        hits = self.opencv_hits(gray, c, ids, 'TUNED')
        candidates = list(c)
        if hits:
            self.remember(hits, stamp)
            return [hit[1] for hit in hits], [hit[0] for hit in hits], 'TUNED'
        if use_hint:
            hit=self.exact(gray,self.hint,curved=stationary)
            if hit is not None and hit[0] in self.allowed:
                self.remember([hit],stamp);return [hit[1]],[hit[0]],'HINT_'+hit[2]
        if rejected is not None:candidates.extend(rejected)
        promising=any(self.geometry(gray,p) is not None for p in candidates)
        if not promising and stamp-self.last_probe < (.5 if urgent else 1.0):
            self.hint=None;return [],[],'NO_CANDIDATE'
        self.last_probe=stamp
        cc,ii,rr=self.adaptive.default_detector.run(gray);candidates.extend(cc)
        if ii is not None:
            tuned_ids = set(np.asarray(ids).reshape(-1)) if ids is not None else set()
            self.native_ids = tuned_ids.union(ii.ravel())
            self.native_count = max(self.native_count, len(ii), len(self.native_ids))
        hits = self.opencv_hits(gray, cc, ii, 'DEFAULT')
        if hits:
            self.remember(hits, stamp)
            return [hit[1] for hit in hits], [hit[0] for hit in hits], 'DEFAULT'
        if rr is not None:candidates.extend(rr)
        _, mask = cv.threshold(gray, 0, 255, cv.THRESH_BINARY_INV+cv.THRESH_OTSU)
        unique = []
        for use_local_threshold in (False, True):
            if use_local_threshold:
                mask = cv.adaptiveThreshold(gray, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C,
                                            cv.THRESH_BINARY_INV, 31, 10)
                candidates = []
            candidates.extend(self.contour_quads(gray, mask))
            checked = 0
            for quad in sorted(candidates, key=lambda p: abs(cv.contourArea(p.reshape(4, 2))), reverse=True):
                p = self.geometry(gray, quad)
                if p is None or any(np.sqrt(np.mean((p-q)**2))<7 for q in unique):
                    continue
                unique.append(p)
                hit = self.exact(gray, p)
                if hit is not None:
                    hits.append(hit)
                elif self.unread_candidate is None and self.marker_like(gray, p):
                    self.unread_candidate = p
                checked += 1
                if checked >= (self.adaptive.max_candidates if not use_local_threshold else 2):
                    break
            if hits:
                self.unread_candidate = None
                first = hits[0]
                if first[0] in self.allowed and all(h[0] == first[0] and np.sqrt(np.mean(
                        (self.adaptive.order(h[1])-self.adaptive.order(first[1]))**2))<12 for h in hits):
                    self.remember([first], stamp)
                    return [first[1]], [first[0]], first[2]
                break
        self.hint=None;return [],[],'REJECTED'

    def contour_quads(self, gray, mask):
        found = cv.findContours(cv.morphologyEx(mask, cv.MORPH_CLOSE, self.adaptive.ker3),
                                cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)
        quads = []
        for contour in sorted(found[-2], key=cv.contourArea, reverse=True)[:5]:
            area = cv.contourArea(contour)
            if area < max(500, gray.size*.0018):
                continue
            hull = cv.convexHull(contour)
            perimeter = cv.arcLength(hull, True)
            for epsilon in (.02, .03, .04, .05, .06, .08):
                approx = cv.approxPolyDP(hull, epsilon*perimeter, True)
                if len(approx) <= 4:
                    if len(approx) == 4:
                        quads.append(approx.reshape(1, 4, 2).astype(np.float32))
                    break
            else:
                approx = hull
            if len(approx) != 4:
                box = cv.boxPoints(cv.minAreaRect(hull))
                if area >= .63*cv.contourArea(box):
                    quads.append(box.reshape(1, 4, 2))
        return quads

    def marker_like(self, gray, corners):
        height, width = gray.shape
        if cv.contourArea(corners) < .012*gray.size or corners[:, 1].max() < .52*height:
            return False
        if abs(corners[:, 0].mean() - width*.5) > width*.25:
            return False
        patch = cv.warpPerspective(gray, cv.getPerspectiveTransform(corners, self.dst), (144, 144))
        cells = patch.reshape(6,24,6,24).transpose(0,2,1,3)[:,:,6:18,6:18].mean((2,3))
        border = np.r_[cells[0], cells[-1], cells[1:-1,0], cells[1:-1,-1]]
        inner = cells[1:-1,1:-1]
        threshold = np.median(border) + 30
        return np.count_nonzero(border > threshold) <= 2 and 3 <= np.count_nonzero(inner > threshold) <= 13


class LatestMarkerWorker:
    """Process the latest capture with one pending slot and a bounded scan rate."""

    def __init__(self, detector, default_detector, record_scans=False):
        self.condition = threading.Condition()
        self.decoder = RobustMarkerDecoder((), detector, default_detector)
        self.pending = self.result = self.error = None
        self.scan_log = deque(maxlen=24) if record_scans else None
        self.closed = False
        self.thread = threading.Thread(target=self.run, name='smartfleet-marker', daemon=True)
        self.thread.start()

    def submit(self, gray, stamp, seq, context, urgent, line=None, heading_token=None):
        with self.condition:
            if not self.closed:
                self.pending = (gray, stamp, seq, context, urgent, line, heading_token)
                self.condition.notify()

    def poll(self):
        with self.condition:
            if self.error is not None:
                raise RuntimeError('ArUco worker: ' + self.error)
            result, self.result = self.result, None
            return result

    def drain_scan_log(self):
        if self.scan_log is None:
            return []
        with self.condition:
            rows = list(self.scan_log)
            self.scan_log.clear()
            return rows

    def run(self):
        due = 0
        context = None
        unread = None
        heading_evidence = HeadingEvidence()
        try:
            while True:
                with self.condition:
                    while not self.closed:
                        delay = due - time.monotonic()
                        if self.pending is not None and delay <= 0:
                            break
                        self.condition.wait(delay if self.pending is not None else None)
                    if self.closed:
                        return
                    gray, stamp, seq, current, urgent, line, heading_token = self.pending
                    self.pending = None
                start = time.monotonic()
                due = start + 1 / 6.0
                stationary = current[1]
                if not 0 <= start - stamp < MOVING_MARKER_AGE:
                    if self.scan_log is not None:
                        with self.condition:
                            self.scan_log.append(dict(seq=seq, capturedAt=stamp, stationary=stationary,
                                outcome='expired_before_decode', inputAgeMs=(start-stamp)*1000))
                    continue
                if current != context:
                    self.decoder.allowed = current[0][1]
                    self.decoder.hint = None
                    context = current
                    unread = None
                corners, ids, method = self.decoder.scan(gray, stamp, urgent, stationary)
                finish = time.monotonic()
                if method in ('TUNED', 'DEFAULT', 'HINT_EXACT_PLANAR'):
                    due = start + 1 / 10.0
                fresh = 0 <= finish - stamp < (STILL_MARKER_AGE if stationary else MOVING_MARKER_AGE)
                if self.scan_log is not None:
                    with self.condition:
                        self.scan_log.append(dict(seq=seq, capturedAt=stamp, stationary=stationary,
                            outcome='finished_in_time' if fresh else 'expired_after_decode',
                            ids=ids, method=method, inputAgeMs=(start-stamp)*1000,
                            decodeMs=(finish-start)*1000, resultAgeMs=(finish-stamp)*1000))
                if not fresh:
                    unread = None
                    continue
                observations, conflict = self.close_observations(gray, corners, ids)
                heading = None
                heading_ms = None
                heading_diagnostics = None
                if heading_token is not None and stationary:
                    heading_started = time.monotonic()
                    try:
                        native = method in NATIVE_METHODS
                        hint = method == 'HINT_EXACT_PLANAR'
                        invalid = (conflict or self.decoder.native_count > 1 or len(ids) > 1
                                   or (hint and bool(ids) and any(i != ids[0] for i in self.decoder.native_ids)))
                        direction = None
                        reason = 'no_marker' if not ids else 'unqualified_source'
                        if heading_started-stamp >= MAX_PROCESSING_AGE:
                            reason = 'processing_age'
                        elif (native or hint) and not invalid and len(observations) == 1:
                            quad = refit_hint(gray, corners[0], cv, np) if hint else corners[0]
                            if quad is None:
                                reason = 'hint_corners_missing'
                            else:
                                assessment = {}
                                direction = inspect_heading(gray, quad, ids[0], self.decoder.adaptive.decode_exact,
                                                            self.decoder.dst, cv, np, assessment)
                                reason = assessment['reason']
                        if time.monotonic()-stamp >= MAX_PROCESSING_AGE:
                            direction, reason = None, 'processing_age'
                        heading = heading_evidence.update((heading_token, current, seq[0]), stamp, seq[1],
                                                          ids if native or direction else list(self.decoder.native_ids), direction,
                                                          invalid, method, reason)
                        heading_diagnostics = heading_evidence.diagnostics
                    except Exception as exc:
                        # Fail closed for heading only. Keep publishing the original ArUco result.
                        heading_evidence.reset()
                        heading_diagnostics = dict(reason='heading_error', method=method, frames=0,
                                                   errorType=type(exc).__name__)
                    heading_ms = (time.monotonic()-heading_started)*1000
                candidate = self.decoder.unread_candidate
                repeated = (candidate is not None and not stationary and not ids and unread is not None
                            and 0 < stamp-unread[0] < MOVING_MARKER_AGE
                            and np.linalg.norm(candidate.mean(axis=0)-unread[1]) < .10*min(gray.shape))
                unread = (stamp, candidate.mean(axis=0)) if candidate is not None and not stationary and not ids else None
                with self.condition:
                    self.result = dict(stamp=stamp, seq=seq, context=context, gray=gray, line=line, corners=corners,
                                       ids=ids, observations=observations, conflict=conflict,
                                       unreadCheckpoint=bool(repeated), method=method, ms=(finish-start)*1000,
                                       heading=heading, headingToken=heading_token, headingProcessingMs=heading_ms,
                                       headingDiagnostics=heading_diagnostics)
        except Exception as exc:
            with self.condition:
                self.error = str(exc)

    @staticmethod
    def close_observations(gray, corners, ids):
        height, width = gray.shape
        candidates = [(ident, np.asarray(quad, np.float32).reshape(4, 2)) for ident, quad in zip(ids, corners)]
        for i, (ident, polygon) in enumerate(candidates):
            for other, previous in candidates[:i]:
                overlap, _ = cv.intersectConvexConvex(polygon, previous)
                if ident == other or overlap > .70 * min(cv.contourArea(polygon), cv.contourArea(previous)):
                    return [], True
        close = [(ident, polygon) for ident, polygon in candidates
                 if cv.contourArea(polygon) >= width * height * (1200 / (640 * 480))
                 and polygon[:, 1].max() >= .52 * height]
        return (close, False) if len(close) < 2 else ([], True)

    def close(self):
        with self.condition:
            self.closed = True
            self.pending = None
            self.condition.notify()
        self.thread.join(timeout=2)
