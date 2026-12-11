"""Read-only distance for the live map. Never publishes commands or waypoints."""
import math


def length_or(value, fallback):
    return value if type(value) in (int, float) and .1 <= value <= 20 else fallback


class OdometryTracking:
    def __init__(self, profile):
        config = profile.get('odometryTracking', {})
        config = config if isinstance(config, dict) else {}
        self.enabled = config.get('enabled', True) is True
        self.length = length_or(config.get('segmentLengthM'), .85)
        overrides = config.get('segmentLengthsM')
        self.overrides = overrides if isinstance(overrides, dict) else {}
        self.key = self.previous = None
        self.distance = 0.
        self.broken = False
        self.phase = 'HOLD'
        self.sequence = 0

    def observe(self, agent, odom):
        route, index = agent.route, agent.index
        key = None
        if (agent.connected and route and agent.map and agent.state not in ('FAILED', 'RECOVERY_HOLD')
                and route['mapRevision'] == agent.map['mapRevision'] and 0 < index < len(route['waypoints'])):
            origin, target = route['waypoints'][index-1:index+1]
            if origin['arucoId'] == agent.current and origin['arucoId'] != target['arucoId']:
                key = (route['missionId'], route['mapRevision'], index, origin['arucoId'], target['arucoId'])
        if key != self.key:
            self.key, self.previous = key, None
            self.distance, self.broken = 0., False
        if key is None or self.broken:
            return

        moving = agent.state == 'MOVING'
        self.phase = 'MOVING' if moving else 'HOLD'
        if not odom:
            if moving:
                self.broken = True
            self.previous = None
            return
        previous = self.previous
        self.previous = odom
        if previous is None:
            return
        elapsed = odom['stamp'] - previous['stamp']
        delta = math.hypot(odom['x']-previous['x'], odom['y']-previous['y'])
        # Bound displacement by elapsed time; exclude encoder jitter at rest.
        if (elapsed < 0 or odom.get('frame') != previous.get('frame') or (elapsed == 0 and delta > 0)
                or delta > .01 + .35*min(.6, elapsed)):
            self.broken = True
        elif moving and elapsed > .6:
            self.broken = True
        elif moving and elapsed > 0 and max(abs(odom['v']), abs(previous['v'])) >= .015:
            self.distance += delta

    def packet(self, session, captured_at):
        self.sequence += 1
        segment = None
        if self.key is not None and self.previous is not None and not self.broken:
            mission, revision, index, origin, target = self.key
            length = length_or(self.overrides.get('{}->{}'.format(origin, target)), self.length)
            segment = dict(missionId=mission, mapRevision=revision, waypointIndex=index, fromArUcoId=origin,
                           toArUcoId=target, distanceM=round(self.distance, 4), lengthM=length, phase=self.phase)
        return dict(sessionId=session, sequence=self.sequence, capturedAtUtc=captured_at, segment=segment)
