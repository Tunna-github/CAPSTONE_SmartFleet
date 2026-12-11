"""Tracking tests with injected wheel samples and camera-acknowledged mission state."""
from types import SimpleNamespace
import unittest

from test_physical_missions import PHYSICAL
from odometry_tracking import OdometryTracking


class OdometryTrackingTests(unittest.TestCase):
    def setUp(self):
        self.a = SimpleNamespace(connected=True, state='MOVING', index=1, current=0, map={'mapRevision': 6},
                                 route=dict(missionId=58, mapRevision=6, waypoints=[{'arucoId': i} for i in (0, 1, 4)]))
        self.tracker = OdometryTracking({'odometryTracking': {'segmentLengthsM': {'0->1': .82}}})

    def odom(self, x, stamp, v=.1, frame='odom'):
        self.tracker.observe(self.a, dict(x=x, y=0., stamp=stamp, frame=frame, v=v))

    def segment(self):
        return self.tracker.packet('test-session', '2026-12-09T00:00:00Z')['segment']

    def test_camera_acknowledged_waypoint_changes_baseline(self):
        self.odom(1., 10.)
        for i in range(1, 91):
            self.odom(1+i*.01, 10+i*.1)
        self.assertEqual(self.segment()['distanceM'], .9)
        self.assertEqual(self.segment()['lengthM'], .82)
        self.assertEqual(self.a.current, 0)
        self.odom(1.91, 19.1)  # Same confirmed QR cannot reset.
        self.assertEqual(self.segment()['distanceM'], .91)
        self.a.current = 1  # Camera confirmed; backend ACK has not advanced the route yet.
        self.odom(1.91, 19.2, 0)
        self.assertIsNone(self.segment())
        self.a.index = 2
        self.odom(1.91, 19.3, 0)
        self.assertEqual((self.segment()['waypointIndex'], self.segment()['distanceM']), (2, 0.))
        self.odom(1.92, 19.4)
        self.assertEqual(self.segment()['distanceM'], .01)
        self.a.index, self.a.current = 3, 4  # Camera ACK wins even before the estimated length.
        self.odom(1.92, 19.5, 0)
        self.assertIsNone(self.segment())

    def test_pause_resume_noise_and_independent_robot(self):
        second = OdometryTracking({})
        second.observe(self.a, dict(x=20., y=0., stamp=10., v=.1))
        self.odom(1., 10.)
        self.odom(1.02, 10.2)
        self.a.state = 'PAUSED'
        self.odom(1.022, 10.4, 0)
        self.odom(1.024, 10.6, 0)
        self.assertEqual(self.segment()['phase'], 'HOLD')
        self.assertEqual(self.segment()['distanceM'], .02)
        self.a.state = 'MOVING'
        self.odom(1.023, 10.8, 0)
        self.odom(1.033, 11.)
        self.assertEqual(self.segment()['distanceM'], .03)
        self.assertEqual(second.packet('other', 'now')['segment']['distanceM'], 0.)

    def test_odom_reset_gap_and_jump_fall_back_until_new_segment(self):
        for sample in ((0, 9, 'odom'), (5, 10.1, 'odom'), (1, 11, 'odom'), (1, 10.1, 'new-frame')):
            with self.subTest(sample=sample):
                self.setUp()
                self.odom(1., 10.)
                self.odom(sample[0], sample[1], frame=sample[2])
                self.assertIsNone(self.segment())
                self.odom(1., 12.)
                self.assertIsNone(self.segment())
        self.a.index, self.a.current = 2, 1
        self.odom(1., 12.1)
        self.assertEqual(self.segment()['distanceM'], 0.)

    def test_duplicate_and_new_mission_or_session(self):
        self.odom(1., 10.)
        self.odom(1.01, 10.1)
        self.odom(1.01, 10.1)
        self.assertEqual(self.segment()['distanceM'], .01)
        self.a.connected = False
        self.odom(1.01, 10.2)
        self.assertIsNone(self.segment())
        self.a.route = dict(self.a.route, missionId=59)
        self.a.connected = True
        self.odom(11., 20.)
        self.assertEqual((self.segment()['missionId'], self.segment()['distanceM']), (59, 0.))
