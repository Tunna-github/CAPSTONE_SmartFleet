"""Deterministic discrete-time traffic benchmark using the 8097 warehouse."""
import argparse
from collections import Counter
from dataclasses import dataclass
from heapq import heappop, heappush
import json
from pathlib import Path
from statistics import mean
import time

from fast_layout import MAX_ACTIVE_MISSIONS, SCHEDULE, central_closure, robot_bays, warehouse_layout
from fast_run import FastRun, Stack, fast_stack_lock


@dataclass
class RobotRun:
    position: int
    goal: int
    path: tuple
    arrival: int = 0
    waiting: int = 0
    distance: int = 0
    completed: int = 0
    next_point: int | None = None
    reroutes: int = 0
    last_change: int = -100
    blocked_since: int | None = None


class Warehouse:
    def __init__(self):
        layout, _ = warehouse_layout()
        self.points = {p["arucoId"]: (p["row"], p["col"]) for p in layout["anchors"]}
        self.links = {p: [] for p in self.points}
        for a, b in layout["corridors"]:
            self.links[a].append(b)
            if not layout["directedLinks"]:
                self.links[b].append(a)
        self.intersections = set(layout["intersections"])

    def distance(self, origin, destination):
        a, b = self.points[origin], self.points[destination]
        return abs(a[0] - b[0]) + abs(a[1] - b[1])

    def edge_cost(self, a, b, closed, locked, queues):
        return (self.distance(a, b) + (35 if frozenset((a, b)) in closed else 0) +
                (4 if b in locked else 0) + 4 * queues.get(b, 0))

    def path(self, start, goal, closed, locked, queues):
        frontier = [(self.distance(start, goal), 0, (start,))]
        costs = {}
        while frontier:
            _, cost, path = heappop(frontier)
            node = path[-1]
            if costs.get(node, float("inf")) <= cost:
                continue
            costs[node] = cost
            if node == goal:
                return cost, path
            for next_node in self.links[node]:
                if next_node in locked or frozenset((node, next_node)) in closed:
                    continue
                new_cost = cost + self.edge_cost(node, next_node, closed, locked, queues)
                heappush(frontier, (new_cost + self.distance(next_node, goal), new_cost, path + (next_node,)))
        return float("inf"), ()


def cycles(waiting_for):
    result = set()
    visited = set()
    for root in waiting_for:
        chain = {}
        entry = root
        while entry in waiting_for and entry not in visited:
            visited.add(entry)
            chain[entry] = len(chain)
            entry = waiting_for[entry]
        if entry in chain:
            result.add(frozenset(list(chain)[chain[entry]:]))
    return result


def run(warehouse, count, rerouting, scenario, timeout=None):
    timeout = timeout or max(450, count * 15)
    robots = []
    for index in range(count):
        start, end = robot_bays(index)
        _, path = warehouse.path(start, end, set(), set(), Counter())
        robots.append(RobotRun(start, end, path))
    incident_edges = central_closure() if scenario == "closure" else set()
    active_cycles = set()
    deadlocks = 0
    real_changes = 0
    admitted = set()
    pending = list(range(count))
    for second in range(1, timeout + 1):
        # Incident starts after all initial routes have been frozen.
        closed = incident_edges if 2 <= second < 140 else set()
        for robot in robots:
            if robot.next_point is not None and robot.arrival == second:
                robot.position = robot.next_point
                robot.next_point = None
                robot.path = robot.path[1:]
                if robot.position == robot.goal:
                    robot.completed = second + 2  # fixed simulated delivery handover
        if all(r.completed > 0 for r in robots):
            break
        admitted.difference_update(i for i, robot in enumerate(robots) if 0 < robot.completed <= second)
        active_groups = {SCHEDULE[i][0] for i in admitted}
        for i in pending[:]:
            if len(admitted) >= MAX_ACTIVE_MISSIONS:
                break
            group = SCHEDULE[i][0]
            if group in active_groups:
                continue
            admitted.add(i)
            active_groups.add(group)
            pending.remove(i)
        # Both directions share one segment. Its source and destination remain
        # reserved until the cart confirms arrival.
        occupied = {r.position: i for i, r in enumerate(robots)}
        occupied.update({r.next_point: i for i, r in enumerate(robots) if r.next_point is not None})
        queues = Counter(robots[i].path[1] for i in admitted if robots[i].next_point is None
                         and len(robots[i].path) > 1 and robots[i].path[1] in warehouse.intersections)
        waiting_for = {}
        for i, r in enumerate(robots):
            if i not in admitted or r.completed or r.next_point is not None or len(r.path) < 2:
                continue
            target = r.path[1]
            blocked = target in occupied or frozenset((r.position, target)) in closed
            r.blocked_since = (r.blocked_since or second) if blocked else None
            if rerouting and (second - r.last_change >= 8) and len(r.path) > 2 and r.position not in warehouse.intersections:
                if not blocked or second - r.blocked_since >= 2:
                    locked = set(occupied) - {r.position}
                    if blocked or any(point in locked or queues[point] for point in r.path[1:5]) or closed:
                        old_cost = sum(warehouse.edge_cost(a, b, closed, locked, queues)
                                       for a, b in zip(r.path, r.path[1:]))
                        if r.blocked_since is not None and second - r.blocked_since >= 2:
                            old_cost += 8
                        cost, path = warehouse.path(r.position, r.goal, closed, locked, queues)
                        if path and path != r.path and old_cost - cost >= max(2, old_cost * .15):
                            r.path, r.last_change = path, second
                            r.reroutes += 1
                            real_changes += 1
                            target = path[1]
            if target in occupied or frozenset((r.position, target)) in closed:
                r.waiting += 1
                if target in occupied and robots[occupied[target]].next_point is None and not robots[occupied[target]].completed:
                    waiting_for[i] = occupied[target]
                continue
            occupied[target] = i
            r.next_point = target
            distance = warehouse.distance(r.position, target)
            r.distance += distance
            r.arrival = second + distance
        current_cycles = cycles(waiting_for)
        deadlocks += len(current_cycles - active_cycles)
        active_cycles = current_cycles
    completion = [r.completed for r in robots if 0 < r.completed <= timeout]
    horizon = max(completion) if len(completion) == count else timeout
    return {
        "robots": count, "scenario": scenario, "rerouting": rerouting, "completed": len(completion),
        "meanWaitSeconds": round(mean(r.waiting for r in robots), 2),
        "meanCompletionSeconds": round(mean(completion), 2) if completion else None,
        "distanceMeters": sum(r.distance for r in robots) * .5,
        "throughputTasksPerMinute": round(len(completion) * 60 / horizon, 2),
        "deadlockEpisodes": deadlocks, "reroutes": real_changes
    }


class LiveBenchmark(FastRun):
    """Measure the actual MQTT adapter against a disposable 8097 database."""

    def __init__(self, stack, count):
        super().__init__(stack, count, count, self.print_progress)
        self.last_tick = None
        self.positions, self.created, self.completion = {}, {}, {}
        self.waiting = Counter()
        self.distance = 0
        self.deadlocks = 0
        self.cycle_observed_since = {}
        self.warehouse = Warehouse()

    @staticmethod
    def print_progress(kind, value):
        if kind == "log":
            print(value, flush=True)

    def snapshot(self, bus=None):
        now = time.monotonic()
        dt = now - self.last_tick if self.last_tick is not None else 0
        self.last_tick = now
        stopped = {code: robot for code, robot in self.robots.items()
                   if robot.state in ("WAIT_PERMISSION", "REVIEW_ROUTE")}
        owners = {r.position: code for code, r in stopped.items()}
        waits_for = {}
        for code, robot in self.robots.items():
            previous = self.positions.get(code, robot.position)
            self.distance += self.warehouse.distance(previous, robot.position) * .5
            self.positions[code] = robot.position
            if code not in stopped or not robot.mission:
                continue
            index = robot.index + (robot.state == "REVIEW_ROUTE")
            points = robot.mission["waypoints"]
            if index >= len(points) or robot.has_permission(points[index]):
                continue
            self.waiting[code] += dt
            other = owners.get(points[index]["arucoId"])
            if other and other != code:
                waits_for[code] = other
        live_cycles = cycles(waits_for)
        self.cycle_observed_since = {cycle: self.cycle_observed_since.get(cycle, now) for cycle in live_cycles}
        for cycle, first_seen in self.cycle_observed_since.items():
            if now - first_seen >= 2:
                self.deadlocks += 1
                self.cycle_observed_since[cycle] = float("inf")
        for job in self.jobs.values():
            self.created.setdefault(job.task_id, now)
            if job.reported and self.robots[job.code].last_completed_task == job.task_id:
                self.completion.setdefault(job.task_id, now - self.created[job.task_id])
        super().snapshot(bus)

    def result(self):
        duration = (self.finished_at or time.monotonic()) - self.started
        return {
            "robots": self.count, "scenario": "mqtt-congestion", "rerouting": self.stack.rerouting,
            "completed": self.completed, "failed": self.failed,
            "meanWaitSeconds": round(sum(self.waiting.values()) / self.count, 2),
            "meanCompletionSeconds": round(mean(self.completion.values()), 2) if self.completion else None,
            "distanceMeters": round(self.distance, 2),
            "throughputTasksPerMinute": round(self.completed * 60 / duration, 2),
            "deadlockEpisodes": self.deadlocks,
            "reroutes": sum(r.route_changes for r in self.robots.values()),
        }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--json", type=Path, help="Save the metrics to a JSON file.")
    parser.add_argument("--live", action="store_true", help="Run through MQTT and archive the 8097 demo database between trials.")
    parser.add_argument("--robots", nargs="+", choices=(10, 25, 50, 100), type=int, default=(10, 25, 50, 100))
    args = parser.parse_args()
    if args.live:
        results = []
        with fast_stack_lock():
            for count in args.robots:
                for mode in (False, True):
                    stack = Stack(rerouting=mode)
                    print("Archived 8097 database:", stack.reset(), flush=True)
                    trial = LiveBenchmark(stack, count)
                    trial.run()
                    result = trial.result()
                    results.append(result)
                    print(json.dumps(result), flush=True)
                    if args.json:
                        args.json.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
    else:
        warehouse = Warehouse()
        results = [run(warehouse, count, mode, scenario)
                   for scenario in ("congestion", "closure") for count in args.robots for mode in (False, True)]
    output = json.dumps(results, indent=2)
    if args.json:
        args.json.write_text(output + "\n", encoding="utf-8")
    else:
        print(output)
