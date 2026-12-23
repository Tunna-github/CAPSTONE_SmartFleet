"""Battery model shared by the SmartFleet simulators."""
import json
import math
import os
import uuid


def is_charging_checkpoint(marker, verified_delivery=False):
    return bool(marker and not marker.get('isIntersection') and
                (verified_delivery or marker.get('operationalRole') in ('WAITING', 'CHARGING')))


class SimulatedBattery:
    CHARGE_PERCENT_PER_MINUTE = 12.0

    def __init__(self, path, robot_code, initial=85.0):
        self.path = path
        self.robot_code = robot_code
        self.percent = float(initial)
        self.percent_per_meter = .35
        self.idle_percent_per_minute = .03
        self.model_revision = 0
        self.map_revision = None
        self.applied_recharges = []
        self.previous = None
        self.saved_at = None
        self.distance_m = 0.0
        if path is not None and os.path.exists(path):
            with open(path) as f:
                saved = json.load(f)
            if saved['robotCode'] != robot_code:
                raise ValueError('Battery journal belongs to another virtual robot')
            self.percent = float(saved['percent'])
            self.model_revision = int(saved['modelRevision'])
            self.map_revision = saved.get('mapRevision')
            self.percent_per_meter = float(saved['percentPerMeter'])
            self.idle_percent_per_minute = float(saved['idlePercentPerMinute'])
            self.applied_recharges = saved.get('appliedRecharges', [])
        if not all(math.isfinite(v) for v in (self.percent, self.percent_per_meter, self.idle_percent_per_minute)) or not 0 <= self.percent <= 100:
            raise ValueError('Invalid battery journal; refusing to reset it silently')
        if path is not None and not os.path.exists(path):
            self.save()

    @property
    def recharge_id(self):
        return self.applied_recharges[-1] if self.applied_recharges else None

    def save(self):
        if self.path is None:
            return
        parent = os.path.dirname(self.path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        data = {'robotCode': self.robot_code, 'percent': self.percent, 'modelRevision': self.model_revision,
                'mapRevision': self.map_revision, 'percentPerMeter': self.percent_per_meter,
                'idlePercentPerMinute': self.idle_percent_per_minute, 'appliedRecharges': self.applied_recharges[-32:]}
        temp = self.path + '.tmp'
        with open(temp, 'w') as f:
            json.dump(data, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp, self.path)

    def update(self, seconds, distance, *, charging=False):
        self.distance_m += distance
        moving = distance > .002 * seconds
        rate = self.CHARGE_PERCENT_PER_MINUTE if charging and not moving else -self.idle_percent_per_minute
        self.percent = min(100., max(0., self.percent + seconds / 60 * rate - distance * self.percent_per_meter))

    def step(self, sim_time, left_encoder, right_encoder, radius=.033, *, charging=False):
        current = (sim_time, left_encoder, right_encoder)
        if not all(math.isfinite(v) for v in current):
            raise ValueError('Invalid simulated encoder/time sample')
        if self.previous is not None:
            dt = sim_time - self.previous[0]
            if dt < 0:
                raise ValueError('Simulation time moved backwards; restart controller to reset encoder origin')
            distance = (abs(left_encoder-self.previous[1])+abs(right_encoder-self.previous[2]))*.5*radius
            self.update(dt, distance, charging=charging)
        self.previous = current
        if self.saved_at is None or sim_time-self.saved_at >= 5:
            self.save()
            self.saved_at = sim_time
        return self.percent

    def configure(self, data, map_revision, stopped_idle):
        if data.get('robotCode') != self.robot_code or data.get('mapRevision') != map_revision:
            raise ValueError('Battery configuration robot/map mismatch')
        revision = data.get('modelRevision')
        rate = data.get('percentPerMeter')
        idle = data.get('idlePercentPerMinute')
        if type(revision) is not int or revision < 0 or not isinstance(rate, (int, float)) or not isinstance(idle, (int, float)) or not math.isfinite(rate) or not math.isfinite(idle) or not 0 < rate <= 100 or not 0 <= idle <= 100:
            raise ValueError('Invalid simulated energy model')
        if self.map_revision == map_revision and revision < self.model_revision:
            return False
        self.model_revision, self.map_revision = revision, map_revision
        self.percent_per_meter, self.idle_percent_per_minute = rate, idle
        request_id = data.get('rechargeRequestId')
        applied = False
        if request_id and str(uuid.UUID(request_id)) not in self.applied_recharges:
            target = data.get('rechargeTargetPercent')
            if not isinstance(target, (int, float)) or not math.isfinite(target) or not 20 <= target <= 100:
                raise ValueError('Invalid simulated recharge target')
            if stopped_idle:
                self.percent = float(target)
                self.applied_recharges.append(str(uuid.UUID(request_id)))
                self.applied_recharges = self.applied_recharges[-32:]
                applied = True
        self.save()  # persist before telemetry can acknowledge a recharge
        return applied
