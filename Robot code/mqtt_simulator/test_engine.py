from datetime import datetime, timedelta, timezone
import unittest

from engine import Robot


class EngineTests(unittest.TestCase):
    def setUp(self):
        self.reports = []
        self.robot = Robot("R01", 0, "N", 85, lambda *msg: self.reports.append(msg), lambda *_: None)
        self.robot.set_connection(True)
        self.robot.map = {"mapRevision": 1, "markers": [{"arucoId": i} for i in (0, 1, 2)]}
        self.robot.mission = dict(taskId=1, assignmentId=2, missionId=3, mapRevision=1,
                                  pickupWaypointIndex=0,
                                  waypoints=[dict(arucoId=0), dict(arucoId=1, isIntersection=True),
                                             dict(arucoId=2)])

    def directive(self, sequence, **fields):
        data = dict(epoch="demo", sequence=sequence, robotCode="R01", mode="GO", maxLinearSpeed=1,
                    intersectionArUcoId=1, intersectionGranted=True,
                    expiresAtUtc=(datetime.now(timezone.utc) + timedelta(seconds=20)).isoformat())
        self.robot.receive(1, "nav-control", {**data, **fields})

    def test_requires_unexpired_grant_and_clear_lidar(self):
        robot = self.robot
        target = robot.mission["waypoints"][1]
        self.assertFalse(robot.has_permission(target))
        self.directive(1)
        self.assertTrue(robot.has_permission(target))
        robot.lidar = "NO_SCAN_DATA"
        self.assertFalse(robot.has_permission(target))
        robot.lidar = "CLEAR"
        self.directive(2, expiresAtUtc=(datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat())
        self.assertFalse(robot.has_permission(target))

    def test_old_go_cannot_override_stop(self):
        self.directive(4, mode="STOP")
        self.directive(3)
        self.assertFalse(self.robot.has_permission(self.robot.mission["waypoints"][1]))

    def test_epoch_change_fails_without_advancing(self):
        self.directive(1)
        self.directive(1, epoch="new")
        self.assertEqual(self.robot.state, "RECOVERY_HOLD")
        self.assertEqual(self.robot.position, 0)
        self.assertEqual(self.reports[-1][2]["event"], "MISSION_FAILED")

    def test_drop_ack_retries_same_event_id(self):
        robot = self.robot
        robot.status(1, "MISSION_STARTED")
        event_id = robot.pending.body["eventId"]
        robot.ack_fault = "DROP"
        robot.receive(1.1, "status-ack", dict(accepted=True, eventId=event_id))
        robot.tick(3.1)
        self.assertEqual(self.reports[-1][2]["eventId"], event_id)
        robot.receive(3.2, "status-ack", dict(accepted=True, eventId=event_id))
        self.assertEqual(robot.pending.body["event"], "WAYPOINT_REACHED")

    def test_reconnect_holds_mission_until_recovery(self):
        robot = self.robot
        robot.set_connection(False)
        robot.set_connection(True)
        self.assertEqual(robot.state, "RECOVERY_HOLD")
        self.assertEqual(self.reports[-1][2]["event"], "MISSION_FAILED")
        with self.assertRaisesRegex(ValueError, "recovery stop"):
            robot.relocalize(2, "S")
        robot.command(2, dict(command="FORCE_CANCEL", commandId="recovery", **robot.identity()))
        self.assertEqual(robot.pending.body["event"], "CONTROL_STOPPED")
        with self.assertRaises(ValueError):
            robot.relocalize(2, "S")
        robot.receive(3, "status-ack", dict(eventId=robot.pending.body["eventId"], accepted=True))
        robot.relocalize(2, "S")
        self.assertEqual((robot.state, robot.position, robot.heading), ("LOCALIZING", 2, 180))
        self.assertFalse(robot.ready)

    def test_controller_restart_does_not_restore_retained_resume_context(self):
        robot = self.robot
        before = robot.session
        robot.restart()
        self.assertNotEqual(robot.session, before)
        self.assertEqual(robot.state, "RECOVERY_HOLD")
        self.assertIsNone(robot.pause_context)

    def test_route_replacement_requests_a_new_navigation_grant(self):
        robot = self.robot
        robot.route_review = True
        robot.mission.update(pickupArUcoId=0, deliveryArUcoId=2)
        self.directive(1)
        robot.leave_checkpoint(1)
        robot.tick(1)
        self.assertEqual(robot.pending.body["event"], "ROUTE_REVIEW")
        changed = dict(robot.mission, routeVersion=1, rerouteAnchor=0,
                       waypoints=[{"arucoId": 0}, {"arucoId": 4}, {"arucoId": 2}])
        robot.receive(1.1, "qr-progress-ack", dict(eventId=robot.pending.body["eventId"], accepted=True,
                                                  action="REPLACE_ROUTE", route=changed))
        self.assertEqual(robot.position, 0)
        self.assertEqual(robot.mission["assignmentId"], 2)
        self.assertEqual(robot.pending.topic, "scan")
        self.assertEqual(robot.pending.body["nextArUcoId"], 4)
        self.assertFalse(robot.has_permission(changed["waypoints"][1]))
        self.directive(2, intersectionArUcoId=None, intersectionGranted=False, fromArUcoId=0, toArUcoId=1)
        self.assertFalse(robot.has_permission(changed["waypoints"][1]))
        self.directive(3, intersectionArUcoId=None, intersectionGranted=False, fromArUcoId=0, toArUcoId=4)
        self.assertTrue(robot.has_permission(changed["waypoints"][1]))


if __name__ == "__main__":
    unittest.main()
