from collections import deque
import tkinter as tk
import unittest
from unittest.mock import Mock, patch

from engine import Robot
from fast_layout import CENTRAL_CROSSING, MAX_ACTIVE_MISSIONS, SCHEDULE, central_closure
from fast_run import MAX_ROBOTS, FastRun, Job, robot_bays, warehouse_layout
from fast_window import FastWindow


class FastLayoutTests(unittest.TestCase):
    def test_layout_matches_v2_and_keeps_all_100_robots_off_main_lanes(self):
        scene, layout = warehouse_layout()
        self.assertEqual((layout["rows"], layout["columns"]), (18, 28))
        self.assertTrue(scene["directedLinks"])
        self.assertEqual(layout["cells"][11][13]["displayName"], CENTRAL_CROSSING)
        markers = {a["arucoId"]: a for a in scene["anchors"]}
        self.assertEqual(len(markers), len(scene["anchors"]))
        self.assertLess(max(markers), 1000)
        self.assertEqual(len(scene["intersections"]), 16)
        self.assertEqual(sum(a["operationalRole"] == "CHARGING" for a in markers.values()), 3)
        self.assertEqual(set(markers), {c["arucoId"] for row in layout["cells"] for c in row if c["type"] == "qr"})
        bays = {qr for _, pair in SCHEDULE for qr in pair}
        self.assertEqual(len(bays), 200)
        self.assertLess(max(bays), 250)
        self.assertTrue(all(markers[qr]["operationalRole"] == "TRANSFER"
                            and markers[qr]["row"] not in (3, 7, 11, 15) for qr in bays))
        edges = {tuple(edge) for edge in scene["corridors"]}
        by_point = {(a["row"], a["col"]): qr for qr, a in markers.items()}
        for dock_row, lane_row in ((1, 3), (16, 15)):
            for col in range(28):
                dock = by_point[dock_row, col]
                road = by_point[lane_row, col]
                self.assertEqual({b for a, b in edges if a == dock}, {road})
                self.assertEqual({a for a, b in edges if b == dock}, {road})
        roads = {qr for qr, a in markers.items() if a["operationalRole"] == "NAVIGATION"}
        for a, b in edges:
            self.assertFalse(a in roads and b in roads and (b, a) in edges)
            self.assertFalse(a in scene["intersections"] and b in scene["intersections"])
        for reverse in (False, True):
            neighbors = {qr: [] for qr in markers}
            for u, v in edges:
                a, b = (v, u) if reverse else (u, v)
                neighbors[a].append(b)
            seen, pending = {1}, deque([1])
            while pending:
                for node in neighbors[pending.popleft()]:
                    if node not in seen:
                        seen.add(node)
                        pending.append(node)
            self.assertEqual(seen, markers.keys())

    def test_both_waves_reach_each_bay_with_other_robots_parked(self):
        from benchmark_routes import Warehouse
        warehouse = Warehouse()
        starts = {start for _, (start, _) in SCHEDULE}
        ends = set()
        for _, (start, end) in SCHEDULE:
            _, route = warehouse.path(start, end, set(), (starts | ends) - {start}, {})
            self.assertTrue(route, (start, end))
            starts.remove(start)
            ends.add(end)
        for _, (start, end) in reversed(SCHEDULE):
            _, route = warehouse.path(end, start, set(), (starts | ends) - {end}, {})
            self.assertTrue(route, (end, start))
            ends.remove(end)
            starts.add(start)

    def test_central_closure_leaves_a_directed_detour(self):
        from benchmark_routes import Warehouse
        warehouse = Warehouse()
        blocked = central_closure()
        affected = 0
        for start, end in (pair for _, pair in SCHEDULE):
            _, original = warehouse.path(start, end, set(), set(), {})
            if not blocked.intersection(frozenset(edge) for edge in zip(original, original[1:])):
                continue
            affected += 1
            _, detour = warehouse.path(start, end, blocked, set(), {})
            self.assertEqual((detour[0], detour[-1]), (start, end))
            self.assertFalse(blocked.intersection(frozenset(edge) for edge in zip(detour, detour[1:])))
        self.assertGreater(affected, 0)

    def test_admission_limit_leaves_room_on_the_shortest_road_circuit(self):
        scene, _ = warehouse_layout()
        roads = {a["arucoId"]: [] for a in scene["anchors"] if a["operationalRole"] == "NAVIGATION"}
        for start, end in scene["corridors"]:
            if start in roads and end in roads:
                roads[start].append(end)
        for start in roads:
            pending = deque([(start, 0)])
            seen = {start}
            while pending:
                current, distance = pending.popleft()
                for end in roads[current]:
                    if end == start:
                        self.assertGreater(distance + 1, MAX_ACTIVE_MISSIONS)
                    if end not in seen:
                        seen.add(end)
                        pending.append((end, distance + 1))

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
        start, _ = robot_bays(0)
        first_road = next(b for a, b in warehouse_layout()[0]["corridors"] if a == start
                          and run.markers[b]["operationalRole"] == "NAVIGATION")
        robot = Robot(code, start, "N", 85, Mock(), Mock(), fast=True)
        run.revision, robot.map, robot.connected = 6, {"mapRevision": 6}, True
        robot.state = "TRAVELLING"
        robot.mission = {"waypoints": [run.markers[start], run.markers[first_road]]}
        robot.index = 1
        robot.travel_seconds, robot.segment_elapsed = 0.8, 0.3
        run.robots[code] = robot

        run.snapshot(bus)
        pose = bus.publish.call_args.args[2]
        self.assertEqual((pose["x"], pose["y"], pose["mapRevision"]), (3, 3.625, 6))
        self.assertEqual(robot.position, start)

        robot.state = "PAUSED"
        run.snapshot()
        paused_pose = emit.call_args.args[1][0][0]
        self.assertEqual(paused_pose[2:4], (3, 3.625))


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
