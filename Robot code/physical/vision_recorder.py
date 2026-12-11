"""Bounded asynchronous JPEG/JSONL diagnostics with latest-only preview."""
import json
import threading

import numpy as np


class VisionRecorder:
    def __init__(self, folder, cv, config):
        self.folder = folder / 'diagnostics'
        self.cv = cv
        self.enabled = config.get('enabled', False) is True
        self.preview_enabled = config.get('preview', True) is True
        self.limit = min(256, max(1, int(config.get('maxMiB', 32)))) * 1024 * 1024
        self.written = self.dropped = 0
        self.preview = b''
        self.error = None
        self.condition = threading.Condition()
        self.frame = self.state = self.pending_state = None
        self.state_key = None
        self.state_at = -1e9
        self.closed = False
        self.thread = threading.Thread(target=self.run, name='smartfleet-diagnostics', daemon=True)
        self.thread.start()

    def submit_frame(self, gray, details, annotated=None):
        if not (self.enabled or self.preview_enabled):
            return
        with self.condition:
            if not self.closed:
                self.dropped += int(self.frame is not None)
                self.frame = (gray, details, annotated)
                self.condition.notify()

    def submit_state(self, state):
        if self.enabled:
            with self.condition:
                self.state = state
                key = (state['mission'], state['state'], state['reason'], state['mqtt'])
                if key != self.state_key or state['t']-self.state_at >= 1:
                    self.state_key, self.state_at = key, state['t']
                    self.pending_state = state
                    self.condition.notify()

    def run(self):
        log = None
        try:
            while True:
                with self.condition:
                    while self.frame is None and self.pending_state is None and not self.closed:
                        self.condition.wait()
                    frame, change = self.frame, self.pending_state
                    if frame is None and change is None:
                        return
                    self.frame = self.pending_state = None
                    state, dropped = self.state, self.dropped
                gray, details, annotated = frame if frame is not None else (None, None, None)
                cv = self.cv
                if self.preview_enabled and frame is not None:
                    preview = self.draw_preview(gray, details['line'], annotated)
                    okay, encoded = cv.imencode('.jpg', preview, [cv.IMWRITE_JPEG_QUALITY, 65])
                    if okay:
                        self.preview = encoded.tobytes()
                if self.enabled:
                    okay, jpeg = cv.imencode('.jpg', gray, [cv.IMWRITE_JPEG_QUALITY, 70]) if frame else (False, None)
                    image_name = 'frame-{:010d}.jpg'.format(self.written) if okay else None
                    rows = [] if change is None else [dict(kind='controller', **change)]
                    if frame is not None:
                        rows.append(dict(details, kind='frame', controller=state, image=image_name, dropped=dropped))
                    event = ''.join(json.dumps(row) + '\n' for row in rows).encode()
                    size = len(event) + (jpeg.nbytes if okay else 0)
                    if self.written + size > self.limit:
                        self.enabled = False
                        continue
                    if log is None:
                        self.folder.mkdir(exist_ok=True)
                        log = (self.folder/'vision.jsonl').open('ab')
                    if okay:
                        (self.folder/image_name).write_bytes(jpeg.tobytes())
                    log.write(event)
                    log.flush()
                    self.written += size
        except Exception as exc:
            self.error = str(exc)
            self.enabled = self.preview_enabled = False
        finally:
            if log is not None:
                log.close()

    def draw_preview(self, gray, line, annotated):
        cv = self.cv
        if annotated is not None:
            gray, line = annotated['gray'], annotated['line']
        image = cv.cvtColor(gray, cv.COLOR_GRAY2BGR)
        if line and line.get('visible'):
            a, b = (tuple(map(int, pt)) for pt in line['observed'])
            cv.line(image, a, b, (70, 230, 70), 2)
        if annotated is not None:
            ids = np.asarray(annotated['ids'], dtype=np.int32).reshape(-1, 1)
            cv.aruco.drawDetectedMarkers(image, annotated['corners'], ids, (0, 255, 0))
        if line:
            label = 'Forward line: {}'.format('visible' if line['visible'] else 'not visible')
            cv.putText(image, label, (8, 24), cv.FONT_HERSHEY_SIMPLEX, .5, (70, 230, 70), 1)
        return image

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify()
        self.thread.join(timeout=2)
