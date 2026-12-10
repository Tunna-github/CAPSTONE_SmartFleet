from collections import deque
import tkinter as tk
import unittest
from unittest.mock import Mock, patch

from engine import Robot
from fast_run import MAX_ROBOTS, FastRun, Job, robot_bays, warehouse_layout
from fast_window import FastWindow


class FastLayoutTests(unittest.TestCase):
    def test_large_layout_fits_backend_and_all_robot_pairs_are_connected(self):
        scene, layout = warehouse_layout()
        self.assertEqual((layout["rows"], layout["columns"]), (18, 28))
        self.assertEqual(len(scene["anchors"]), 234)
        ids = {a["arucoId"] for a in scene["anchors"]}
        self.assertEqual(len(ids), len(scene["anchors"]))
        self.assertLess(max(ids), 250)
        # The connected demo has one route between any two bays. An occupied
        # wing cannot redirect a mission against traffic on the other wing.
        self.assertEqual(len(scene["corridors"]), len(ids) - 1)
        neighbors = {qr: [] for qr in ids}
        for first, second in scene["corridors"]:
            neighbors[first].append(second)
            neighbors[second].append(first)
        buffers = {a["arucoId"] for a in scene["anchors"] if a["operationalRole"] == "WAITING"}
        self.assertEqual(len(buffers), 4)
        slots = [robot_bays(i) for i in range(MAX_ROBOTS)]
        self.assertEqual(len({qr for pair in slots for qr in pair}), 200)
        for start, end in slots:
            paths = {start: (start,)}
            queue = deque([start])
            while queue:
                current = queue.popleft()
                for target in neighbors[current]:
                    if target not in paths:
                        paths[target] = (*paths[current], target)
                        queue.append(target)
            self.assertEqual(paths.keys(), ids)
            self.assertGreaterEqual(len(paths[end]), 7)
            self.assertTrue(buffers.intersection(paths[end]))
            self.assertTrue(set(scene["intersections"]).intersection(paths[end]))

    def test_robot_and_task_bounds(self):
        stack = Mock()
        for count, tasks in ((0, 100), (101, 100), (100, 0), (100, 501)):
            with self.assertRaises(ValueError):
                FastRun(stack, count, tasks, None)

    def test_busy_route_keeps_the_same_task_queued(self):
        stack = Mock()
        stack.api.side_effect = [RuntimeError("409 No free QR route"), {}]
        run = FastRun(stack, 1, 1, Mock())
        run.operator = "test"
        run.registry["FAST001"] = 8
        job = Job(42, "package", "FAST001")
        run.assign(job, 10)
        self.assertFalse(job.assigned)
        self.assertEqual(job.retry_at, 11.5)
        run.assign(job, 11.5)
        self.assertTrue(job.assigned)
        self.assertEqual(run.assigned_counts[job.code], 1)
        self.assertEqual(stack.api.call_args_list[0], stack.api.call_args_list[1])

    def test_pose_interpolates_during_travel_and_holds_when_paused(self):
        emit, bus = Mock(), Mock()
        run = FastRun(Mock(), 1, 1, emit)
        code = "FAST001"
        robot = Robot(code, 29, "E", 85, Mock(), Mock(), fast=True)
        run.revision, robot.map, robot.connected = 6, {"mapRevision": 6}, True
        robot.state = "TRAVELLING"
        robot.mission = {"waypoints": [run.markers[29], run.markers[220]]}
        robot.index = 1
        robot.travel_seconds, robot.segment_elapsed = 0.8, 0.3
        run.robots[code] = robot

        run.snapshot(bus)
        pose = bus.publish.call_args.args[2]
        self.assertEqual((pose["x"], pose["y"], pose["mapRevision"]), (10.75, 2, 6))
        self.assertEqual(robot.position, 29)

        robot.state = "PAUSED"
        run.snapshot()
        paused_pose = emit.call_args.args[1][0][0]
        self.assertEqual(paused_pose[2:4], (10.75, 2))


class FastWindowTests(unittest.TestCase):
    def test_without_admin_neither_action_starts(self):
        try:
            root = tk.Tk()
        except tk.TclError:
            self.skipTest("Tk desktop display is unavailable")
        try:
            root.withdraw()
            view = FastWindow(root, lambda: False)
            with patch.object(view, "launch") as launch:
                view.start()
                view.reset()
                launch.assert_not_called()
            view.draw()
            self.assertGreater(len(view.canvas.find_all()), 100)
        finally:
            root.destroy()


if __name__ == "__main__":
    unittest.main()
