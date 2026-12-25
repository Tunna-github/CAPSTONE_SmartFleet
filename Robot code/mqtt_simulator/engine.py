"""Virtual checkpoint controller for the isolated SmartFleet MQTT demo."""
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
import sys
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from Webots_Full_Mission_Controller.simulation_battery import SimulatedBattery, is_charging_checkpoint


HEADINGS = {"N": 0, "E": -90, "S": 180, "W": 90}
IDENTITIES = ("R01", "R02")
COMMAND_KEYS = ("taskId", "assignmentId", "missionId")
SUBSCRIPTIONS = ("command", "status-ack", "qr-progress-ack", "localization-map",
                 "navigation-ack", "nav-control", "battery-config")


@dataclass
class Pending:
    topic: str
    body: dict
    sent: float
    deadline: float


class Robot:
    def __init__(self, code, start, heading, battery, send, log, *, fast=False, travel_duration=None):
        allowed_fast = fast and code.startswith("FAST") and code[4:].isdigit() and 1 <= int(code[4:]) <= 100
        if (code not in IDENTITIES and not allowed_fast) or heading not in HEADINGS or not 0 <= battery <= 100:
            raise ValueError("Invalid demo robot, heading or battery.")
        self.code, self.position, self.heading = code, start, HEADINGS[heading]
        self.battery = SimulatedBattery(None, code, battery)
        self.battery_updated_at = None
        self.delivery_checkpoint = None
        self.send, self.log = send, log
        self.session = str(uuid4())
        self.travel_seconds = 0.65 if fast else 2
        self.travel_duration = travel_duration
        self.route_review = fast
        self.route_changes = 0
        self.segment_elapsed = 0
        self.segment_distance = 0
        self.last_motion_at = None
        self.telemetry_seconds = 4 if fast else 1.5
        self.map = self.mission = self.pending = self.directive = self.intersection = None
        self.nav_epoch, self.nav_sequence = None, -1
        self.state = "LOCALIZING"
        self.index = 0
        self.connected = False
        self.ready = False
        self.can_charge_in_place = False
        self.lidar = "CLEAR"
        self.map_request = None
        self.next_heartbeat = self.next_lidar = self.next_action = 0
        self.last_completed_task = None
        self.progress_fault = None
        self.ack_fault = None
        self.control_replies = {}
        self.pause_context = self.paused_state = None
        self.paused_pending = None

    def report(self, topic, **body):
        self.send(self.code, topic, body)
        if topic not in ("telemetry", "lidar"):
            self.log(self.code, "→ " + topic + " " + str(body.get("event", body.get("arucoId", ""))))

    def request(self, now, topic, event=None, **body):
        if event:
            body["event"] = event
        body["eventId"] = str(uuid4())
        self.pending = Pending(topic, body, now, now + 15)
        self.report(topic, **body)

    def identity(self):
        return {key: self.mission[key] for key in COMMAND_KEYS}

    def status(self, now, event, **fields):
        self.request(now, "status", event, **{**self.identity(), **fields})

    def checkpoint(self, now, event):
        self.request(now, "qr-progress", event, missionId=self.mission["missionId"],
                     waypointIndex=self.index, arucoId=self.position, mapRevision=self.map["mapRevision"],
                     robotStopped=True, headingDeg=self.heading, routeVersion=self.mission.get("routeVersion", 0))

    def leave_checkpoint(self, now):
        if self.route_review and not self.mission["waypoints"][self.index].get("isIntersection"):
            self.directive = None
            self.state, self.next_action = "REVIEW_ROUTE", now
        else:
            self.begin_segment(now)

    def set_connection(self, connected):
        was_connected = self.connected
        self.connected = connected
        self.ready = False
        if not connected:
            self.battery_updated_at = None
            self.directive = self.pending = self.pause_context = None
            self.state = "OFFLINE"
        elif not was_connected and self.mission:
            self.fail("MQTT reconnect during mission; recovery required")
        elif not was_connected:
            self.state = "LOCALIZING"
            self.map_request = None
            self.next_action = 0

    def restart(self):
        self.session = str(uuid4())
        self.battery_updated_at = None
        if self.mission:
            self.fail("Simulated controller restart during mission; recovery required")
        else:
            self.state, self.ready, self.next_action = "LOCALIZING", False, 0
            self.pending = self.directive = self.map_request = None

    def fail(self, reason):
        if self.connected and self.mission:
            self.report("status", **self.identity(), event="MISSION_FAILED", eventId=str(uuid4()), reason=reason)
        self.log(self.code, reason)
        self.pending = self.directive = self.pause_context = self.paused_pending = None
        self.state, self.ready = "RECOVERY_HOLD", False

    def lose_localization(self):
        if self.connected and self.map:
            self.report("qr-progress", event="LOCALIZATION_LOST", eventId=str(uuid4()),
                        missionId=0, arucoId=self.position, mapRevision=self.map["mapRevision"])
        self.fail("Simulated checkpoint lost")

    def relocalize(self, checkpoint, heading):
        if self.state not in ("RECOVERY_HOLD", "LOCALIZING", "IDLE"):
            raise ValueError("Relocalization requires a stopped robot.")
        if self.mission:
            raise ValueError("Wait for SmartFleet to acknowledge the recovery stop before relocalizing.")
        if self.map and checkpoint not in {m["arucoId"] for m in self.map["markers"]}:
            raise ValueError("Checkpoint does not belong to the active map.")
        self.position, self.heading = checkpoint, HEADINGS[heading]
        self.delivery_checkpoint = None
        self.mission = self.pending = self.directive = self.intersection = self.map_request = None
        self.ready, self.state, self.next_action = False, "LOCALIZING", 0

    def has_permission(self, target):
        d = self.directive or {}
        try:
            expiry = datetime.fromisoformat(d["expiresAtUtc"].replace("Z", "+00:00"))
            speed = float(d["maxLinearSpeed"])
        except (AttributeError, KeyError, TypeError, ValueError):
            return False
        if self.intersection is None and self.mission and self.mission.get("routeVersion", 0) > 0:
            if d.get("fromArUcoId") != self.position or d.get("toArUcoId") != target["arucoId"]:
                return False
        crossing = target["arucoId"] if target.get("isIntersection") else self.intersection
        return (self.lidar == "CLEAR" and expiry.tzinfo is not None and expiry > datetime.now(timezone.utc)
                and 0 < speed <= 5 and d.get("mode") in ("GO", "SLOW")
                and d.get("intersectionArUcoId") == crossing
                and (crossing is None or (d["mode"] == "GO" and d.get("intersectionGranted") is True)))

    def stopped_idle(self):
        return (self.connected and self.ready and self.state == "IDLE"
                and self.mission is None and self.intersection is None)

    def at_charging_checkpoint(self):
        if not self.stopped_idle() or not self.can_charge_in_place or not self.map:
            return False
        marker = next((m for m in self.map["markers"] if m["arucoId"] == self.position), None)
        return is_charging_checkpoint(marker, self.delivery_checkpoint == (self.map["mapRevision"], self.position))

    def tick(self, now):
        if not self.connected:
            return
        if self.battery_updated_at is not None:
            self.battery.update(now - self.battery_updated_at, 0, charging=self.at_charging_checkpoint())
        self.battery_updated_at = now
        if now >= self.next_heartbeat:
            self.report("telemetry", batteryPercent=round(self.battery.percent, 2), heading=self.heading,
                        localizationStatus="LOCALIZED" if self.ready else "LOCALIZING",
                        simulationBatteryModelRevision=self.battery.model_revision, simulationRechargeId=self.battery.recharge_id)
            self.next_heartbeat = now + self.telemetry_seconds
        if now >= self.next_lidar:
            self.report("lidar", status=self.lidar, distanceCm=12 if self.lidar == "CRITICAL" else None,
                        simulated=True, source="WEBOTS_PILOT_ONLY")
            self.next_lidar = now + 1.5
        if self.pending:
            pending = self.pending
            if now >= pending.deadline:
                self.fail("Timed out waiting for " + pending.body.get("event", pending.topic))
            elif now - pending.sent >= 2:
                pending.sent = now
                self.report(pending.topic, **pending.body)
            return
        if now < self.next_action:
            return
        if self.state == "LOCALIZING":
            self.map_request = str(uuid4())
            self.report("qr-progress", event="LOCALIZATION_CONFIG", eventId=self.map_request, missionId=0, arucoId=0)
            self.next_action = now + 3
        elif self.state == "IDLE":
            self.request(now, "qr-progress", "READY", missionId=0, arucoId=self.position,
                         mapRevision=self.map["mapRevision"], waypointIndex=0, headingDeg=self.heading,
                         localizationSource="ARUCO_IMU", reprojectionErrorPx=0.1, stableFrames=5)
        elif self.state == "WAIT_VERIFICATION":
            self.checkpoint(now, "VERIFICATION_STATUS")
        elif self.state == "REVIEW_ROUTE":
            self.checkpoint(now, "ROUTE_REVIEW")
        elif self.state in ("WAIT_PERMISSION", "TRAVELLING"):
            self.advance_segment(now)

    def advance_segment(self, now):
        target = self.mission["waypoints"][self.index]
        if not self.has_permission(target):
            self.last_motion_at = None
            self.state, self.next_action = "WAIT_PERMISSION", now + 0.25
            return
        if self.state == "WAIT_PERMISSION":
            if target.get("isIntersection") and self.intersection is None:
                self.request(now, "navigation", "ENTER", intersectionArUcoId=target["arucoId"])
            else:
                self.start_travelling(now)
            return
        elapsed = min(self.travel_seconds - self.segment_elapsed, now - self.last_motion_at, 0.2)
        self.segment_elapsed += elapsed
        self.last_motion_at = now
        self.battery.update(0, self.segment_distance * elapsed / self.travel_seconds)
        if self.battery.percent <= 0:
            self.fail("Simulated battery depleted; Maintenance recovery required")
            return
        if self.segment_elapsed < self.travel_seconds:
            return
        if self.progress_fault == "MISSED_CHECKPOINT":
            self.progress_fault = None
            self.lose_localization()
            return
        self.position = target["arucoId"]
        self.heading = HEADINGS.get(target.get("travelDirection"), self.heading)
        if self.intersection is not None and self.position != self.intersection:
            self.request(now, "navigation", "EXIT", intersectionArUcoId=self.intersection,
                         currentArUcoId=self.position)
        else:
            self.checkpoint(now, "WAYPOINT_REACHED")

    def begin_segment(self, now):
        self.index += 1
        points = self.mission["waypoints"]
        origin, target = points[self.index - 1:self.index + 1]
        self.segment_distance = (abs(origin["row"] - target["row"]) + abs(origin["col"] - target["col"])) * self.map["metersPerGridCell"]
        self.segment_elapsed = 0
        self.last_motion_at = None
        if self.travel_duration:
            self.travel_seconds = self.travel_duration(self.position, target["arucoId"])
        self.state = "WAIT_PERMISSION"
        if self.intersection is not None:
            return
        self.directive = None
        if target.get("isIntersection"):
            self.request(now, "navigation", "APPROACH", intersectionArUcoId=target["arucoId"],
                         currentArUcoId=self.position)
        else:
            self.request(now, "scan", currentArUcoId=self.position, nextArUcoId=target["arucoId"],
                         followingArUcoId=points[self.index + 1]["arucoId"] if self.index + 1 < len(points) else None)

    def start_travelling(self, now):
        self.state = "TRAVELLING"
        self.last_motion_at = now
        self.next_action = now

    def receive(self, now, topic, data):
        if topic == "localization-map" and self.state == "LOCALIZING" and data.get("eventId") == self.map_request:
            self.map = data["map"]
            if self.position not in {m["arucoId"] for m in self.map["markers"]}:
                self.fail("Starting checkpoint is not on the active backend map.")
            else:
                self.state, self.next_action = "IDLE", now
        elif topic == "battery-config" and self.map and data.get("mapRevision") == self.map["mapRevision"]:
            try:
                if self.battery.configure(data, self.map["mapRevision"], self.stopped_idle()):
                    self.next_heartbeat = now
            except (ValueError, TypeError) as ex:
                self.log(self.code, "Rejected battery configuration: " + str(ex))
        elif topic == "nav-control":
            epoch, sequence = data.get("epoch"), data.get("sequence")
            if data.get("robotCode") != self.code or not isinstance(epoch, str) or not epoch or type(sequence) is not int:
                return
            if self.nav_epoch == epoch and sequence <= self.nav_sequence:
                return
            if self.nav_epoch not in (None, epoch) and self.mission and self.state != "RECOVERY_HOLD":
                self.fail("Navigation coordinator restarted; recovery required")
            else:
                self.directive = data
            self.nav_epoch, self.nav_sequence = epoch, sequence
        elif topic == "command":
            self.log(self.code, "← command " + str(data.get("command")))
            self.command(now, data)
        elif topic in ("status-ack", "qr-progress-ack", "navigation-ack") and self.pending:
            pending = self.pending
            expected = "navigation-ack" if pending.topic == "scan" else pending.topic + "-ack"
            if topic == expected and data.get("eventId") == pending.body["eventId"]:
                if self.ack_fault == "DROP" and self.mission:
                    self.ack_fault = None
                    self.log(self.code, "Simulated loss of one application ACK; QoS retry pending.")
                    return
                if self.ack_fault == "DUPLICATE" and self.mission:
                    self.ack_fault = None
                    self.report(pending.topic, **pending.body)
                self.acknowledge(now, pending, data)

    def command(self, now, data):
        kind = data.get("command")
        if kind == "EXECUTE_TASK":
            if not self.stopped_idle() or self.battery.percent <= 0:
                return
            points = data.get("waypoints", [])
            if not points or points[0]["arucoId"] != self.position or data["mapRevision"] != self.map["mapRevision"]:
                self.log(self.code, "Rejected route: start checkpoint or map revision mismatch")
                return
            self.delivery_checkpoint = None
            self.mission, self.index, self.ready, self.state = data, 0, False, "STARTING"
            self.status(now, "MISSION_STARTED")
        elif kind in ("PAUSE_TASK", "CANCEL_STOP", "FORCE_CANCEL", "RESUME_TASK"):
            self.intervene(now, kind, data)
        elif kind in ("RETURN_HOME", "CHARGE_ROUTE", "CHARGE_STOP"):
            self.log(self.code, "Charging movement is disabled in this isolated Map 1 demo.")

    def intervene(self, now, kind, data):
        command_id = data["commandId"]
        if command_id in self.control_replies:
            reply = self.control_replies[command_id]
            if (kind == "FORCE_CANCEL" and self.mission and self.pending is None and
                    all(data.get(key) == self.mission[key] for key in COMMAND_KEYS)):
                self.pending = Pending("status", reply, now, now + 15)
            self.report("status", **reply)
            return
        if not self.mission or any(data.get(k) != self.mission[k] for k in COMMAND_KEYS):
            return
        fields = dict(commandId=command_id, currentArUcoId=None if self.state == "TRAVELLING" else self.position)
        if kind == "RESUME_TASK":
            if self.pending and self.pending.body.get("commandId") == command_id:
                return
            route = data.get("route") or {}
            if not self.pause_context or self.lidar != "CLEAR" or self.state != "PAUSED" or any(
                route.get(key) != self.pause_context[key] for key in ("resumeToken", "controllerSessionId", "mapRevision")
            ):
                event = "CONTROL_RESUME_REJECTED"
                fields["reason"] = "RESUME_UNSAFE" if self.pause_context else "RESUME_CONTEXT_LOST"
            else:
                self.status(now, "CONTROL_RESUMED", **fields, resumeContext=self.pause_context)
                return
        else:
            paused_pending = self.pending
            self.pending = None
            self.last_motion_at = None
            event = "CONTROL_STOPPED"
            if kind == "PAUSE_TASK" and self.state in ("STARTING", "WAIT_VERIFICATION", "WAIT_PERMISSION", "TRAVELLING", "REVIEW_ROUTE"):
                self.paused_state = self.state
                self.paused_pending = paused_pending
                self.pause_context = dict(controllerSessionId=self.session, resumeToken=str(uuid4()),
                                          mapRevision=self.map["mapRevision"],
                                          nextWaypointIndex=self.index + (self.state == "WAIT_VERIFICATION"),
                                          phase=self.state)
                fields["resumeContext"] = self.pause_context
            else:
                self.pause_context = self.paused_pending = None
            self.state = "PAUSED" if kind == "PAUSE_TASK" else "RECOVERY_HOLD"
        body = dict(**self.identity(), **fields, event=event, eventId=str(uuid4()))
        self.control_replies[command_id] = body
        if kind == "FORCE_CANCEL":
            self.pending = Pending("status", body, now, now + 15)
        self.report("status", **body)

    def acknowledge(self, now, pending, data):
        self.pending = None
        event = pending.body.get("event", "SCAN")
        self.log(self.code, "← " + event + " " + str(data.get("action") or data.get("reason") or data.get("accepted")))
        if event == "CONTROL_STOPPED":
            if data.get("accepted") is True:
                self.mission = self.intersection = None
            return
        if data.get("accepted") is not True:
            reason = str(data.get("reason", ""))
            if event in ("WAYPOINT_REACHED", "VERIFICATION_STATUS", "ROUTE_REVIEW") and "held for safety" in reason:
                # The backend pause can take effect before its MQTT command arrives.
                self.directive, self.next_action = None, now + 15
            else:
                self.fail(event + " rejected: " + reason)
        elif event == "READY":
            self.ready, self.next_action = True, now + 5
            self.can_charge_in_place = data.get("canChargeInPlace") is True
        elif event == "MISSION_STARTED":
            self.checkpoint(now, "WAYPOINT_REACHED")
        elif event in ("SCAN", "APPROACH"):
            self.state, self.next_action = "WAIT_PERMISSION", now
        elif event == "ENTER":
            self.intersection = pending.body["intersectionArUcoId"]
            self.start_travelling(now)
        elif event == "EXIT":
            self.intersection = None
            self.checkpoint(now, "WAYPOINT_REACHED")
        elif event == "WAYPOINT_REACHED":
            if self.index in (self.mission["pickupWaypointIndex"], len(self.mission["waypoints"]) - 1):
                self.state, self.next_action = "WAIT_VERIFICATION", now
            else:
                self.leave_checkpoint(now)
        elif event == "VERIFICATION_STATUS":
            action = data.get("action")
            if action == "CONTINUE" and self.index == self.mission["pickupWaypointIndex"]:
                self.leave_checkpoint(now)
            elif action == "COMPLETE" and self.index == len(self.mission["waypoints"]) - 1:
                self.status(now, "MISSION_COMPLETED")
            else:
                self.next_action = now + 1.5
        elif event == "ROUTE_REVIEW":
            action = data.get("action")
            if action == "WAIT_ROUTE":
                self.next_action = now + 1
                return
            if action == "REPLACE_ROUTE":
                route = data.get("route") or {}
                points = route.get("waypoints", [])
                if (any(route.get(key) != self.mission[key] for key in COMMAND_KEYS) or
                        route.get("mapRevision") != self.mission["mapRevision"] or
                        route.get("routeVersion") != self.mission.get("routeVersion", 0) + 1 or
                        route.get("rerouteAnchor") != self.index or len(points) <= self.index + 1 or
                        points[:self.index + 1] != self.mission["waypoints"][:self.index + 1] or
                        route.get("pickupArUcoId") != self.mission.get("pickupArUcoId") or
                        points[-1]["arucoId"] != self.mission["waypoints"][-1]["arucoId"]):
                    self.fail("Route replacement did not match the active mission and checkpoint")
                    return
                self.mission = route
                self.route_changes += 1
            elif action != "CONTINUE":
                self.fail("Route review was not acknowledged")
                return
            self.begin_segment(now)
        elif event == "MISSION_COMPLETED":
            self.last_completed_task = self.mission["taskId"]
            self.delivery_checkpoint = (self.map["mapRevision"], self.position)
            self.mission, self.state, self.next_action = None, "IDLE", now
            self.next_heartbeat = now
        elif event == "CONTROL_RESUMED":
            self.control_replies[pending.body["commandId"]] = pending.body
            self.state, self.pause_context, self.next_action = self.paused_state, None, now
            if self.state == "TRAVELLING":
                self.state = "WAIT_PERMISSION"
            if self.paused_pending:
                self.pending, self.paused_pending = self.paused_pending, None
                self.pending.sent, self.pending.deadline = now - 2, now + 15
