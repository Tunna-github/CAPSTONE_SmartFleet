"""Offline checks for camera evidence and production task intake."""
import ast
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cv2 as cv
import numpy as np

from test_physical_missions import PHYSICAL, backend_map, fixture_profile, route
import test_physical_missions as mission_flow
import test_line_demo as line_flow
from test_physical_vision_upgrade import Detector, checkpoint, tag
from auto_heading import HeadingEvidence, inspect_heading, refit_hint
from mission import MissionAgent
from protocol import validate_profile
from robust_marker import LatestMarkerWorker, RobustMarkerDecoder
from runtime import PhysicalRuntime


class HeadingVisionTests(unittest.TestCase):
    def setUp(self):
        self.decoder = RobustMarkerDecoder(range(9), Detector(), Detector())

    def inspect(self, image, ordered):
        return inspect_heading(image, ordered, 4, self.decoder.adaptive.decode_exact, self.decoder.dst, cv, np)

    def test_native_orientation_for_four_cardinal_headings_with_perspective(self):
        # Rotating the image CCW brings the marker's east edge to the top of the view.
        for rotation, expected in enumerate(('N', 'E', 'S', 'W')):
            with self.subTest(expected=expected):
                src = np.float32([[0, 0], [179, 0], [179, 179], [0, 179]])
                dst = np.float32([[237, 240], [400, 236], [432, 430], [211, 442]])
                image = cv.warpPerspective(np.ascontiguousarray(np.rot90(tag(4), rotation)),
                                           cv.getPerspectiveTransform(src, dst), (640, 480), borderValue=210)
                corners, ids, _ = self.decoder.detector.run(image)
                self.assertEqual(np.asarray(ids).reshape(-1).tolist(), [4])
                self.assertEqual(self.inspect(image, corners[0]), expected)

    def test_invalid_corners_glare_exact_bits_and_diagonal(self):
        image = checkpoint(4)
        corners, _, _ = self.decoder.detector.run(image)
        self.assertEqual(self.inspect(image, corners[0]), 'N')
        self.assertIsNone(self.inspect(image, np.roll(corners[0], 1, axis=1)))
        self.assertIsNone(self.inspect(checkpoint(6), corners[0]))
        glare = image.copy()
        glare[300:385, 265:375] = 255
        self.assertIsNone(self.inspect(glare, corners[0]))
        small = np.float32([[305, 300], [335, 300], [335, 330], [305, 330]])
        self.assertIsNone(self.inspect(image, small))
        clipped = corners[0].copy()
        clipped[0, 0, 0] = 0
        self.assertIsNone(self.inspect(image, clipped))
        diagonal = cv.transform(corners[0], cv.getRotationMatrix2D((320, 335), 45, 1))
        self.assertIsNone(self.inspect(image, diagonal))

    def test_only_independent_native_frames_count_and_context_changes_reset(self):
        evidence = HeadingEvidence()
        self.assertEqual(evidence.update('bridge1', 1, 1, [4], 'N', False)['frames'], 1)
        self.assertIsNone(evidence.update('bridge1', 1, 2, [4], 'N', False))
        self.assertIsNone(evidence.update('bridge1', 1.1, 0, [4], 'N', False))
        hint = evidence.update('bridge1', 1.2, 2, [4], None, False)
        self.assertEqual((hint['frames'], hint['t']), (1, 1))
        self.assertEqual(evidence.update('bridge1', 1.4, 3, [4], 'N', False)['frames'], 2)
        self.assertEqual(evidence.update('bridge1', 1.8, 4, [4], 'N', False)['frames'], 3)
        self.assertEqual(evidence.update('bridge2', 1.9, 1, [4], 'N', False)['frames'], 1)
        self.assertIsNone(evidence.update('bridge2', 2, 2, [4, 7], None, True))
        self.assertEqual(evidence.update('bridge2', 2.1, 3, [4], 'E', False)['frames'], 1)
        held = evidence.update('bridge2', 2.7, 4, [], None, False, reason='no_marker')
        self.assertEqual((held['t'], held['frames']), (2.1, 1))
        self.assertIsNone(evidence.update('bridge2', 3.1, 5, [], None, False))

    def test_hint_refits_actual_pixels_before_full_strict_decode(self):
        image = checkpoint(4)
        corners, _, _ = self.decoder.detector.run(image)
        shifted = np.roll(image, 3, axis=1)
        refitted = refit_hint(shifted, corners[0], cv, np)
        self.assertIsNotNone(refitted)
        self.assertTrue(np.all(refitted[:, 0] > corners[0][0, :, 0]+1))
        self.assertEqual(self.inspect(shifted, refitted), 'N')
        blank = np.full_like(image, 210)
        self.assertIsNone(refit_hint(blank, corners[0], cv, np))

    def test_confirmed_history_holds_across_a_miss_not_a_contradiction(self):
        evidence = HeadingEvidence()
        for seq, method in enumerate(('HINT_EXACT_PLANAR', 'HINT_EXACT_PLANAR', 'HINT_EXACT_PLANAR', 'TUNED')):
            observed = evidence.update('stream', 1+seq*.1, seq, [4], 'E', False, method)
            self.assertEqual(observed['confirmed'], seq == 3)
        held = evidence.update('stream', 1.8, 4, [4], None, False, 'TUNED', 'geometry_or_bits')
        self.assertTrue(held['confirmed'])
        self.assertAlmostEqual(held['t'], 1.3)
        self.assertEqual(evidence.diagnostics['reason'], 'geometry_or_bits')
        changed = evidence.update('stream', 1.9, 5, [4], 'N', False, 'HINT_EXACT_PLANAR')
        self.assertEqual((changed['frames'], changed['confirmed']), (1, False))
        self.assertNotEqual(changed['generation'], held['generation'])

    def test_worker_multiple_native_tags_and_unknown_map_tag(self):
        worker = LatestMarkerWorker(Detector(), Detector())
        try:
            for seq, image in enumerate((checkpoint(4), checkpoint(35), checkpoint(4)), 1):
                if seq == 3:
                    image[290:392, 430:532] = tag(6, 102)
                stamp = time.monotonic()
                worker.submit(image, stamp, ('bridge', seq), ((1, frozenset(range(9))), True), True,
                              heading_token=seq)
                stop = stamp + .5
                result = None
                while result is None and time.monotonic() < stop:
                    result = worker.poll()
                    if result is None:
                        time.sleep(.004)
                self.assertIsNotNone(result)
                if seq == 1:
                    self.assertEqual(result['heading']['direction'], 'N')
                else:
                    self.assertIsNone(result['heading'])
                time.sleep(.17)
        finally:
            worker.close()

    def test_heading_exception_never_stops_marker_worker(self):
        worker = LatestMarkerWorker(Detector(), Detector())
        context = ((1, frozenset(range(9))), True)
        try:
            for seq in (1, 2):
                fault = {'side_effect': RuntimeError('test fault')} if seq == 1 else {'wraps': inspect_heading}
                with patch('robust_marker.inspect_heading', **fault):
                    stamp = time.monotonic()
                    worker.submit(checkpoint(4), stamp, ('camera', seq), context, True, heading_token=1)
                    result = None
                    while result is None and time.monotonic()-stamp < .5:
                        result = worker.poll()
                        if result is None:
                            time.sleep(.004)
                self.assertIsNotNone(result)
                self.assertEqual(result['ids'], [4])
                if seq == 1:
                    self.assertIsNone(result['heading'])
                    self.assertEqual(result['headingDiagnostics']['reason'], 'heading_error')
                else:
                    self.assertIsNotNone(result['heading'])
                time.sleep(.17)
        finally:
            worker.close()


class HeadingMissionTests(unittest.TestCase):
    ack = mission_flow.PhysicalFlowTests.ack
    go = mission_flow.PhysicalFlowTests.go
    verify_pickup = mission_flow.PhysicalFlowTests.verify_pickup
    drive_segment = line_flow.LineDemoTests.drive_segment

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.clock = 1000.0
        self.geometry = fixture_profile()
        for marker in self.geometry['markers']:
            marker['markerYawDeg'] = -90
        self.layout = backend_map(self.geometry)
        self.profile = json.loads((PHYSICAL/'line-demo-profile.example.json').read_text())
        self.events, self.motor = [], []
        self.a = self.agent('ACTIVE')

    def agent(self, mode):
        profile = dict(self.profile, autoHeadingMode=mode)
        validate_profile(profile)
        a = MissionAgent(profile, lambda _, msg: self.events.append(msg), lambda v, s: self.motor.append((v, s)),
                         Path(self.temp.name)/(mode+'.json'), monotonic=lambda: self.clock, server_now=lambda: self.clock)
        a.connected = True
        a.map = self.layout
        return a

    def sample(self, ident=5, heading='E', frames=3, epoch=1, **changes):
        sample = dict(t=self.clock, healthy=True, stationary=True, batteryPercent=80, lidar={'status':'CLEAR'},
                      markers={} if ident is None else {ident: dict(t=self.clock, stableFrames=2)},
                      line=dict(t=self.clock, visible=True, steer=-.08), localMotion=dict(x=0,y=0,yaw=0))
        if heading:
            sample['autoHeading'] = dict(t=self.clock, id=ident, frames=frames, direction=heading, epoch=epoch)
        return dict(sample, **changes)

    def acknowledge(self, pending):
        self.a.ack('qr-progress-ack', dict(eventId=pending['body']['eventId'], accepted=True))

    def test_active_requires_three_frames_and_current_ack_with_legacy_wire_contract(self):
        self.a.tick(self.sample(frames=2))
        self.assertIsNone(self.a.pending)
        with self.assertRaisesRegex(ValueError, 'camera heading'):
            self.a.on_command(route(self.geometry, [5, 7]))
        self.a.tick(self.sample())
        self.assertIsNone(self.a.pending['body']['headingDeg'])
        self.assertEqual(self.a.pending['body']['localizationSource'], 'ARUCO_LINE_DEMO')
        self.assertNotIn('reprojectionErrorPx', self.a.pending['body'])
        with self.assertRaisesRegex(ValueError, 'acknowledge READY'):
            self.a.on_command(route(self.geometry, [5, 7]))
        self.acknowledge(self.a.pending)
        self.a.direction = 'W'  # A previous planned direction is not a camera observation.
        self.a.on_command(route(self.geometry, [5, 7]))
        self.assertEqual((self.a.state, self.a.direction, self.motor[-1]), ('START_ACK', 'E', (0, 0)))

    def test_delayed_ack_cannot_restore_lost_evidence_even_before_next_tick(self):
        for change in (dict(heading='S'), dict(epoch=2), dict(ident=7), dict(stationary=False),
                       dict(healthy=False), dict(heading=None), dict(markerConflict=True)):
            with self.subTest(change=change):
                self.a = self.agent('ACTIVE')
                self.a.tick(self.sample())
                pending = self.a.pending
                self.a.sample = self.sample(**change)
                self.acknowledge(pending)
                self.assertFalse(self.a.ready)
                self.assertIsNone(self.a.pending)
                self.assertEqual(self.events[-1]['event'], 'LOCALIZATION_LOST')
                self.acknowledge(pending)
                self.assertFalse(self.a.ready)

    def test_stale_heading_and_map_change_revoke_ready(self):
        self.a.tick(self.sample())
        self.acknowledge(self.a.pending)
        self.clock += .6
        stale = self.sample()
        stale['autoHeading']['t'] -= .6
        self.a.tick(stale)
        self.assertFalse(self.a.ready)
        self.assertEqual(self.events[-1]['event'], 'LOCALIZATION_LOST')
        self.clock += 2
        self.a.tick(self.sample())
        pending = self.a.pending
        self.a.map = dict(self.layout, mapRevision=10)
        self.acknowledge(pending)
        self.assertFalse(self.a.ready)
        self.clock += 2
        self.a.map = dict(self.layout, markers=[dict(m, markerYawDeg=0) for m in self.layout['markers']])
        self.a.tick(self.sample())
        self.assertIn('incompatible', self.a.task_start_blocker())

    def test_active_holds_advertisement_without_allowing_assignment_or_new_ack(self):
        self.a.tick(self.sample())
        pending = self.a.pending
        self.clock += .7
        held = self.sample(heading=None)
        held['autoHeadingDisplay'] = dict(t=self.clock-.7, id=5, frames=3, direction='E', epoch=1)
        self.a.tick(held)
        self.acknowledge(pending)
        self.assertFalse(self.a.ready)
        self.assertIs(self.a.pending, pending)
        self.assertFalse(any(msg['event'] == 'LOCALIZATION_LOST' for msg in self.events))
        self.a.tick(self.sample())
        self.acknowledge(pending)
        self.assertTrue(self.a.ready)
        self.a.tick(held)
        with self.assertRaisesRegex(ValueError, 'camera heading'):
            self.a.on_command(route(self.geometry, [5, 7]))
        self.assertTrue(self.a.ready)
        self.a.tick(dict(held, stationary=False))
        self.assertFalse(self.a.ready)
        self.assertEqual(self.events[-1]['event'], 'LOCALIZATION_LOST')

    def test_runtime_drops_pending_ready_and_evidence_on_reconnect(self):
        self.a.tick(self.sample())
        pending = self.a.pending
        runtime = PhysicalRuntime.__new__(PhysicalRuntime)
        runtime.agent = self.a
        runtime.io = SimpleNamespace(heading_token=123, sample=lambda: self.sample(heading=None))
        runtime.request_map = lambda: None
        runtime.publish = lambda _, msg: self.events.append(msg)
        runtime.receive('disconnect', {})
        runtime.receive('connect', {'rc': 0})
        runtime.receive('qr-progress-ack', dict(accepted=True, eventId=pending['body']['eventId']))
        self.assertIsNone(runtime.io.heading_token)
        self.assertIsNone(self.a.pending)
        self.assertIsNone(self.a.map)
        self.assertFalse(self.a.ready)

    def test_opposite_or_perpendicular_route_and_manual_override_are_rejected(self):
        for heading in ('W', 'S'):
            self.a = self.agent('ACTIVE')
            self.a.tick(self.sample(heading=heading))
            self.acknowledge(self.a.pending)
            with self.assertRaisesRegex(ValueError, 'Motor stopped'):
                self.a.on_command(route(self.geometry, [5, 7]))
            self.assertEqual(self.a.state, 'IDLE')
            self.assertEqual(self.motor[-1], (0, 0))
            with self.assertRaisesRegex(ValueError, 'Manual confirmation'):
                self.a.confirm_direction(5, 7)

    def test_curved_route_remains_rejected(self):
        self.a.tick(self.sample())
        self.acknowledge(self.a.pending)
        with self.assertRaisesRegex(ValueError, 'collinear'):
            self.a.on_command(route(self.geometry, [5, 7, 4, 2]))
        self.assertEqual(self.motor[-1], (0, 0))

    def test_mission_still_uses_line_between_markers_and_next_task_needs_new_heading(self):
        self.time = self.clock
        self.a.tick(self.sample())
        self.acknowledge(self.a.pending)
        self.r = route(self.geometry, [5, 7])
        self.a.on_command(self.r)
        self.ack()
        self.ack()
        self.verify_pickup()
        self.drive_segment()
        self.a.tick(self.sample(None, heading=None, stationary=False))
        self.assertEqual(self.motor[-1], (.1, -.08))
        self.a.tick(self.sample(7, heading=None, stationary=False, markers={7: dict(t=self.clock, stableFrames=1)}))
        self.a.tick(self.sample(7, heading=None))
        self.ack()
        self.a.tick(self.sample(7, heading=None))
        self.ack('COMPLETE')
        self.ack()
        self.assertEqual(self.a.state, 'IDLE')
        self.clock += 3
        self.a.tick(self.sample(7, heading=None))
        self.assertFalse(self.a.ready)
        self.assertIsNone(self.a.pending)
        self.a.tick(self.sample(7, epoch=2))
        self.acknowledge(self.a.pending)
        self.a.on_command(route(self.geometry, [7, 4], task=2))
        self.assertEqual(self.a.route['taskId'], 2)

    def test_shadow_and_off_send_same_ready_and_motor_trace(self):
        traces = []
        for mode in ('OFF', 'SHADOW'):
            self.events[:], self.motor[:] = [], []
            self.a = self.agent(mode)
            self.a.tick(self.sample(heading='S'))
            self.acknowledge(self.a.pending)
            self.a.on_command(route(self.geometry, [5, 7]))
            traces.append(([{k:v for k,v in msg.items() if k not in ('eventId','sessionId')} for msg in self.events],
                           list(self.motor), self.a.state))
        self.assertEqual(*traces)
        with self.assertRaisesRegex(ValueError, 'autoHeadingMode'):
            self.agent('AUTO')


class BundleStartupTests(unittest.TestCase):
    def test_startup_refuses_mixed_sources_and_a_stale_kernel(self):
        notebook = json.loads((PHYSICAL/'SmartFleet_Physical_Demo.ipynb').read_text(encoding='utf-8'))
        startup = ''.join(next(c['source'] for c in notebook['cells'] if c['cell_type'] == 'code'))
        ast.parse(startup, feature_version=(3, 6))
        ast.parse((PHYSICAL/'auto_heading.py').read_text(), feature_version=(3, 6))
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)/'Public'/'SmartFleet_Physical_Demo'
            root.mkdir(parents=True)
            (root/'physical-profile.json').write_text('{"robotCode": "R03"}')
            manifest = {}
            for source in PHYSICAL.glob('*.py'):
                payload = source.read_bytes()
                (root/source.name).write_bytes(payload)
                if source.stem != 'full_map_trial':
                    manifest[source.stem] = hashlib.sha256(payload).hexdigest()
            path = root/'source-manifest.json'
            original = sys.path[:]
            self.addCleanup(lambda: sys.path.__setitem__(slice(None), original))
            with patch.object(Path, 'home', return_value=Path(temp)):
                path.write_text(json.dumps(dict(manifest, auto_heading='obsolete')))
                with self.assertRaisesRegex(RuntimeError, 'differs from the release manifest'):
                    exec(startup, {})
                path.write_text(json.dumps(manifest))
                with self.assertRaisesRegex(RuntimeError, 'Cached module'):
                    exec(startup, {})
