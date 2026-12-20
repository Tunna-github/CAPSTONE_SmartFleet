"""Offline regressions for the straight JetRacer perception path."""
import ast
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest

import cv2 as cv
import numpy as np

import test_line_demo as flow
from line_vision import MarkerLineVision
from robust_marker import LatestMarkerWorker, RobustMarkerDecoder
from vision_recorder import VisionRecorder


class Detector:
    dictionary = cv.aruco.getPredefinedDictionary(cv.aruco.DICT_4X4_50)

    def __init__(self):
        aruco = cv.aruco
        self.scan = (aruco.ArucoDetector(self.dictionary).detectMarkers if hasattr(aruco, 'ArucoDetector')
                     else lambda image: aruco.detectMarkers(image, self.dictionary))

    def run(self, image):
        return self.scan(image)


def tag(ident, side=180):
    factory = getattr(cv.aruco, 'generateImageMarker', None) or cv.aruco.drawMarker
    return factory(Detector.dictionary, ident, side)


def checkpoint(ident=6):
    image = np.full((480, 640), 210, np.uint8)
    image[245:425, 230:410] = tag(ident)
    return image


class PerceptionTests(unittest.TestCase):
    def line(self, image):
        vision = MarkerLineVision({}, cv, np)
        vision.update_line(image, [], 1)
        return vision.line

    def test_local_contrast_with_angled_tape_shadows_and_glare(self):
        for light in (65, 145, 235):
            plane = np.full((480, 640), light, np.uint8)
            cv.line(plane, (265, 72), (375, 445), max(0, light-47), 13)
            plane[:, :140] = light//2
            cv.circle(plane, (430, 180), 70, min(255, light+40), -1)
            self.assertTrue(self.line(plane)['visible'], light)

    def test_far_tape_visible_above_large_undecoded_marker(self):
        image = np.full((480, 640), 190, np.uint8)
        image[135:435, 170:470] = tag(6, 300)
        self.assertFalse(self.line(image)['visible'])
        cv.line(image, (319, 4), (319, 120), 115, 12)
        line = self.line(image)
        self.assertTrue(line['visible'])
        self.assertLess(max(y for _, y in line['observed']), 135)

    def test_far_tape_recovered_when_departure_tape_merges_with_dark_floor(self):
        image = np.tile(np.linspace(210, 140, 640), (480, 1)).astype(np.uint8)
        cv.fillConvexPoly(image, np.int32([[325, 9], [338, 9], [350, 153], [304, 153]]), 48)
        cv.line(image, (0, 215), (322, 75), 63, 6)
        from adaptive_line import choose_forward, forward_paths
        self.assertIsNone(choose_forward(forward_paths(image, cv, np)))
        line = self.line(image)
        self.assertTrue(line['visible'])
        self.assertLess(abs(line['error']), .10)
        self.assertGreaterEqual(line['continuous'], .88)

    def test_connected_junction_tape_does_not_mask_the_forward_stripe(self):
        image = np.full((480, 640), 170, np.uint8)
        cv.fillConvexPoly(image, np.int32([[290, 12], [306, 12], [351, 479], [267, 479]]), 45)
        cv.line(image, (297, 22), (0, 65), 45, 10)
        cv.line(image, (297, 22), (639, 65), 45, 10)
        cv.line(image, (309, 261), (0, 461), 45, 12)
        cv.line(image, (309, 261), (639, 461), 45, 12)
        image[260:] = 45
        line = self.line(image)
        self.assertTrue(line['visible'])
        self.assertLess(abs(line['error']), .10)
        self.assertGreaterEqual(line['continuous'], .88)

    def test_all_printed_ids_and_reject_out_of_map(self):
        decoder = RobustMarkerDecoder(range(9), Detector(), Detector())
        for index in range(9):
            self.assertEqual(decoder.scan(checkpoint(index), index, stationary=True)[1], [index])
        self.assertEqual(decoder.scan(checkpoint(21), 10, urgent=True)[1], [])

    def test_v241_primary_decode_does_not_require_second_planar_decode(self):
        from unittest.mock import patch
        decoder = RobustMarkerDecoder(range(9), Detector(), Detector())
        with patch.object(decoder, 'exact', side_effect=AssertionError('Unexpected second decode')):
            self.assertEqual(decoder.scan(checkpoint(7), 1, stationary=True)[1:], ([7], 'TUNED'))

    def test_curved_grid_recovers_exact_id_when_both_opencv_passes_fail(self):
        x, y = np.meshgrid(np.arange(640, dtype=np.float32), np.arange(480, dtype=np.float32))
        curved = cv.remap(checkpoint(), x, y+22*np.maximum(0, 1-((x-320)/90)**2), cv.INTER_LINEAR)
        ids = Detector().run(curved)[1]
        self.assertTrue(ids is None or ids.size == 0)
        decoder = RobustMarkerDecoder(range(9), Detector(), Detector())
        self.assertEqual(decoder.scan(curved, 1, urgent=True)[1:], ([6], 'CURVE_GRID'))

    def test_hint_decodes_current_pixels_and_rejects_partial_marker(self):
        decoder = RobustMarkerDecoder(range(9), Detector(), Detector())
        self.assertEqual(decoder.scan(checkpoint(6), 1, stationary=True)[1], [6])
        self.assertEqual(decoder.scan(checkpoint(7), 1.15, stationary=True)[1], [7])
        partial = checkpoint(7)
        partial[280:410, 235:350] = 210
        self.assertEqual(decoder.scan(partial, 1.32, urgent=True, stationary=True)[1], [])
        self.assertEqual(decoder.scan(np.full_like(partial, 200), 1.4, stationary=True)[1], [])

    def test_unread_marker_evidence_rejects_plain_tape_and_dark_regions(self):
        decoder = RobustMarkerDecoder(range(9), Detector(), Detector())
        corners = np.float32([[230, 245], [409, 245], [409, 424], [230, 424]])
        self.assertTrue(decoder.marker_like(checkpoint(7), corners))
        image = checkpoint(7)
        image[245:425, 230:410] = 0
        self.assertFalse(decoder.marker_like(image, corners))

    def test_stationary_hint_keeps_periodic_full_scans(self):
        from unittest.mock import patch
        primary = Detector()
        decoder = RobustMarkerDecoder(range(9), primary, Detector())
        with patch.object(primary, 'run', wraps=primary.run) as full_scan:
            self.assertEqual(decoder.scan(checkpoint(7), 1, stationary=True)[1:], ([7], 'TUNED'))
            self.assertEqual(decoder.scan(checkpoint(7), 1.12, stationary=True)[1:],
                             ([7], 'HINT_EXACT_PLANAR'))
            self.assertEqual(full_scan.call_count, 1)
            self.assertEqual(decoder.scan(checkpoint(7), 1.37, stationary=True)[1:], ([7], 'TUNED'))
            self.assertEqual(decoder.scan(checkpoint(8), 1.48, stationary=True)[1:], ([8], 'TUNED'))
            self.assertEqual(decoder.scan(checkpoint(8), 1.59)[1:], ([8], 'TUNED'))
            self.assertEqual(full_scan.call_count, 4)

    def test_nested_marker_and_multiple_close_reads_are_ambiguous(self):
        first = np.float32([[100, 260], [310, 260], [310, 460], [100, 460]])
        for other in (first*.7+[60, 110], first+[320, 0]):
            result = LatestMarkerWorker.close_observations(checkpoint(), [first, other], [6, 7])
            self.assertEqual(result, ([], True))

    def test_evidence_requires_new_stationary_frames_in_current_context(self):
        reader = MarkerLineVision({}, cv, np)
        corners = [np.float32([[230, 245], [410, 245], [410, 425], [230, 425]])]
        layout = (1, frozenset((6,)))
        reader.update_markers(corners, [6], 1.0, (layout, False))
        reader.update_markers(corners, [6], 1.1, (layout, True))
        reader.update_markers(corners, [6], 1.1, (layout, True))
        self.assertEqual(reader.markers[6]['stableFrames'], 1)
        reader.update_markers(corners, [6], 1.25, (layout, True))
        self.assertEqual(reader.markers[6]['stableFrames'], 2)
        reader.update_markers([corners[0]+[45, 0]], [6], 1.40, (layout, True))
        self.assertEqual(reader.markers[6]['stableFrames'], 1)

    def test_latest_worker_drops_slow_result_and_replaces_pending_frame(self):
        worker = LatestMarkerWorker(Detector(), Detector(), record_scans=True)
        entered, release = threading.Event(), threading.Event()
        calls = []

        def scan(gray, stamp, urgent, stationary):
            calls.append(stamp)
            if len(calls) == 1:
                entered.set()
                release.wait(2)
                return [], [6], 'TEST'
            return [], [], 'TEST'

        worker.decoder.scan = scan
        try:
            context = ((1, frozenset((6,))), False)
            worker.submit(checkpoint(), time.monotonic(), 1, context, False)
            self.assertTrue(entered.wait(1))
            time.sleep(.26)
            worker.submit(checkpoint(), time.monotonic(), 2, context, False)
            worker.submit(checkpoint(), time.monotonic(), 3, context, False)
            release.set()
            stop = time.monotonic()+1
            result = None
            while result is None and time.monotonic() < stop:
                result = worker.poll()
                time.sleep(.005)
            self.assertIsNotNone(result)
            self.assertEqual(result['seq'], 3)
            self.assertEqual(len(calls), 2)
            first, latest = worker.drain_scan_log()
            self.assertEqual((first['seq'], first['ids'], first['outcome']), (1, [6], 'expired_after_decode'))
            self.assertGreaterEqual(first['resultAgeMs'], 240)
            self.assertEqual((latest['seq'], latest['ids'], latest['outcome']), (3, [], 'finished_in_time'))
        finally:
            release.set()
            worker.close()

    def test_recorder_logs_stops_without_camera_and_stays_under_quota(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            recorder = VisionRecorder(root, cv, dict(enabled=True, preview=False))
            recorder.limit = 15000
            recorder.submit_state(dict(t=1, mission=1, state='FAILED', reason='camera stale', mqtt=True))
            recorder.submit_frame(checkpoint(), dict(seq=1, line={}, marker={}))
            time.sleep(.1)
            recorder.submit_frame(np.random.RandomState(13).randint(0, 255, (480, 640), dtype=np.uint8),
                                 dict(seq=2, line={}, marker={}))
            recorder.close()
            self.assertIsNone(recorder.error)
            files = list((root/'diagnostics').iterdir())
            self.assertEqual({f.suffix for f in files}, {'.jsonl', '.jpg'})
            self.assertLessEqual(sum(f.stat().st_size for f in files), 15000)
            events = [json.loads(row) for row in (root/'diagnostics'/'vision.jsonl').read_text().splitlines()]
            self.assertTrue(any(row.get('reason') == 'camera stale' for row in events))

    def test_preview_draws_green_marker_on_the_original_scan_frame(self):
        with tempfile.TemporaryDirectory() as window:
            recorder = VisionRecorder(Path(window), cv, dict(preview=False))
            try:
                exact_frame = np.full((150, 150), 170, np.uint8)
                other_frame = np.full((150, 150), 80, np.uint8)
                quad = np.float32([[[45, 45], [110, 45], [110, 110], [45, 110]]])
                preview = recorder.draw_preview(other_frame, None, dict(
                    gray=exact_frame, line=None, corners=[quad], ids=[7]))
                self.assertEqual(preview[0, 0].tolist(), [170, 170, 170])
                self.assertEqual(preview[45, 75].tolist(), [0, 255, 0])
            finally:
                recorder.close()

    def test_notebook_labels_historical_scan_separately_from_live_evidence(self):
        from notebook_panel import aruco_status
        heard = dict(stamp=1, ids=[4], closeIds=[4], method='CURVE_GRID', conflict=False)
        sample = dict(t=1.6, markers={}, stationary=True)
        live, detail, recent = aruco_status(sample, (heard, heard), 2)
        self.assertEqual(live, 'QR4 (waiting for fresh scan)')
        self.assertEqual(detail, 'No fresh scan result')
        self.assertIn('QR4', recent)
        sample.update(t=1.2, markers={4: dict(visible=True, stableFrames=1)})
        live, detail, _ = aruco_status(sample, (heard, heard), 2)
        self.assertEqual(live, 'QR4 (1/2 frames)')
        self.assertEqual(detail, 'Waiting for another stationary frame')

    def test_module_syntax_on_python_36(self):
        for name in ('adaptive_line.py', 'aruco_fallback.py', 'robust_marker.py', 'line_vision.py',
                     'mission.py', 'runtime.py', 'vision_recorder.py', 'notebook_panel.py'):
            ast.parse((flow.PHYSICAL/name).read_text(encoding='utf-8'), feature_version=(3, 6))


class CheckpointStopTests(unittest.TestCase):
    def test_lost_target_does_not_resume_motion_after_latching_stop(self):
        case = flow.LineDemoTests()
        case.setUp()
        self.addCleanup(case.tearDown)
        case.begin()
        case.verify_pickup()
        case.drive_segment()
        sample = case.sample(7, stationary=False, frames=1)
        sample['markers'][7]['stationaryCapture'] = False
        case.a.tick(sample)
        self.assertEqual(case.motor[-1], (0, 0))
        for elapsed in (.15, .25, 2.7):
            case.time += elapsed
            case.a.tick(case.sample(None))
            self.assertEqual(case.motor[-1], (0, 0))
        self.assertEqual(case.a.state, 'FAILED')
        self.assertIn('Checkpoint scan timed out', case.a.error)


    def test_temporary_line_loss_stops_then_resumes_with_valid_grant(self):
        case = flow.LineDemoTests()
        case.setUp()
        self.addCleanup(case.tearDown)
        case.begin()
        case.verify_pickup()
        case.drive_segment()
        sample = case.sample(None)
        sample['line']['visible'] = False
        case.a.tick(sample)
        self.assertEqual(case.motor[-1], (0, 0))
        case.time += .15
        case.a.tick(case.sample(None))
        self.assertGreater(case.motor[-1][0], 0)

    def test_two_agents_obey_hold_and_next_grant(self):
        lead, wait = flow.LineDemoTests(), flow.LineDemoTests()
        for case, ids, task in ((lead, [0, 6, 2], 1), (wait, [7, 6, 1], 2)):
            case.setUp()
            self.addCleanup(case.tearDown)
            case.a.current = ids[0]
            case.sample(ids[0])
            case.begin(flow.route(case.geometry, ids, task=task))
            case.verify_pickup()
        lead.drive_segment(intersection=6)
        wait.ack()
        wait.go(6, False, mode='HOLD')
        wait.a.tick(wait.a.sample)
        self.assertEqual(wait.motor[-1], (0, 0))
        lead.a.tick(lead.sample(6))
        lead.ack()
        lead.a.tick(lead.a.sample)
        lead.a.tick(lead.a.sample)
        lead.a.tick(lead.sample(2))
        self.assertEqual(lead.a.pending['kind'], 'EXIT')
        wait.a.tick(wait.a.sample)
        self.assertEqual(wait.motor[-1], (0, 0))
        lead.ack()
        self.assertIsNone(lead.a.protected)
        wait.go(6, True, seq=2)
        wait.a.tick(wait.a.sample)
        self.assertEqual(wait.a.pending['kind'], 'ENTER')
        self.assertEqual(wait.motor[-1], (0, 0))
        wait.ack()
        wait.a.tick(wait.a.sample)
        wait.a.tick(wait.a.sample)
        self.assertGreater(wait.motor[-1][0], 0)

    def test_disconnect_holds_mission_and_reconnect_does_not_resume(self):
        from types import SimpleNamespace
        from runtime import PhysicalRuntime
        case = flow.LineDemoTests()
        case.setUp()
        self.addCleanup(case.tearDown)
        case.begin()
        case.verify_pickup()
        case.drive_segment()
        runtime = PhysicalRuntime.__new__(PhysicalRuntime)
        runtime.agent = case.a
        runtime.map_request = None
        runtime.request_map = lambda: None
        runtime.io = SimpleNamespace(drive=case.a.drive)
        case.a.connected = False  # Paho disconnect callback before the queued event.
        runtime.receive('disconnect', {})
        self.assertEqual(case.motor[-1], (0, 0))
        runtime.receive('connect', {'rc': 0})
        case.a.tick(case.sample(None))
        self.assertEqual(case.motor[-1], (0, 0))
        self.assertTrue(case.a.route)
        self.assertEqual(case.a.state, 'FAILED')

    def test_idle_ready_survives_brief_gap_but_rejects_dispatch_until_fresh(self):
        case = flow.LineDemoTests()
        case.setUp()
        self.addCleanup(case.tearDown)
        case.time += .34
        case.a.tick(case.sample(None))
        self.assertTrue(case.a.ready)
        self.assertFalse(any(body.get('event') == 'LOCALIZATION_LOST' for _, body in case.pub))
        with self.assertRaisesRegex(ValueError, 'Fresh stopped'):
            case.a.on_command(flow.route(case.geometry, [5, 7]))
        case.time += .1
        case.a.tick(case.sample(5))
        case.begin()
        self.assertEqual(case.a.state, 'VERIFY')

    def test_a_sustained_scan_gap_revokes_ready_and_allows_immediate_recovery(self):
        case = flow.LineDemoTests()
        case.setUp()
        self.addCleanup(case.tearDown)
        case.time += .56
        case.a.tick(case.sample(None))
        self.assertFalse(case.a.ready)
        self.assertEqual(case.pub[-1][1]['event'], 'LOCALIZATION_LOST')
        case.time += .05
        case.a.tick(case.sample(5))
        self.assertEqual(case.a.pending['kind'], 'READY')
        case.ack()
        self.assertTrue(case.a.ready)

    def test_new_conflicting_marker_revokes_ready_without_grace(self):
        case = flow.LineDemoTests()
        case.setUp()
        self.addCleanup(case.tearDown)
        sample = case.sample(5)
        sample['markerConflict'] = True
        case.a.tick(sample)
        self.assertFalse(case.a.ready)
        self.assertEqual(case.pub[-1][1]['event'], 'LOCALIZATION_LOST')

    def test_pending_ready_cannot_be_retried_after_observation_expires(self):
        case = flow.LineDemoTests()
        case.setUp()
        self.addCleanup(case.tearDown)
        case.time += 2
        case.a.tick(case.sample(5))
        event = case.a.pending['body']['eventId']
        case.time += 1.1
        case.a.tick(case.sample(None))
        self.assertIsNone(case.a.pending)
        case.a.ack('qr-progress-ack', dict(eventId=event, accepted=True))
        self.assertFalse(case.a.ready)
        self.assertEqual(sum(body.get('eventId') == event for _, body in case.pub), 1)

    def test_confirm_facing_uses_fresh_scan_and_never_replays_an_unready_click(self):
        import queue
        from protocol import line_checkpoint_edges
        from runtime import PhysicalRuntime

        case = flow.LineDemoTests()
        case.setUp()
        self.addCleanup(case.tearDown)
        case.a.map['checkpointLinks'] = [list(e) for e in line_checkpoint_edges(case.a.map)]
        runtime = PhysicalRuntime.__new__(PhysicalRuntime)
        runtime.agent, runtime.running = case.a, True
        runtime.direction_requests = queue.Queue(maxsize=1)
        case.time += .35
        case.a.tick(case.sample(None))
        self.assertIsNone(runtime.direction_origin())
        runtime.request_direction_confirmation(5, 7)
        case.time += .1
        case.a.tick(case.sample(5))
        runtime.process_direction_confirmation()
        self.assertIsNone(case.a.confirmed_origin)
        self.assertEqual(runtime.direction_origin(), (5, case.a.map['mapRevision']))
        runtime.request_direction_confirmation(5, 7)
        runtime.process_direction_confirmation()
        self.assertEqual(case.a.confirmed_origin, (5, case.a.map['mapRevision']))
        self.assertIn('confirmed', runtime.direction_confirmation)

    def test_stationary_capture_expiry_does_not_extend_moving_evidence(self):
        case = flow.LineDemoTests()
        case.setUp()
        self.addCleanup(case.tearDown)
        sample = case.sample(5)
        sample['markers'][5]['stationaryCapture'] = True
        case.time += .40
        self.assertTrue(case.a.at(5))
        sample['markers'][5]['stationaryCapture'] = False
        self.assertFalse(case.a.at(5))
        sample['markers'][5]['stationaryCapture'] = True
        case.time += .16
        self.assertFalse(case.a.at(5))

    def test_notebook_and_command_use_the_same_checkpoint_rule(self):
        case = flow.LineDemoTests()
        case.setUp()
        self.addCleanup(case.tearDown)
        fresh = case.sample(5)
        case.a.sample = case.sample(None)
        self.assertIsNotNone(case.a.task_start_blocker())
        self.assertIsNone(case.a.task_start_blocker(fresh, fresh['t']))
        self.assertTrue(case.a.at(5, fresh, fresh['t']))
        stale = dict(fresh, t=fresh['t']+.56)
        self.assertFalse(case.a.at(5, stale, stale['t']))
        self.assertIn('checkpoint', case.a.task_start_blocker(stale, stale['t']))
