import copy
import importlib.util
import json
import math
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('demo_layout', ROOT/'simulation/controllers/smartfleet_observer/demo_layout.py')
layout = importlib.util.module_from_spec(spec)
spec.loader.exec_module(layout)


class LayoutTests(unittest.TestCase):
    def setUp(self):
        self.manifest = json.loads((ROOT/'simulation/config/scene-manifest.json').read_text())
        self.envelope = {'sceneId': self.manifest['sceneId'], 'worldSha256': self.manifest['worldSha256'],
            'mapRevision': 5, 'request': {'expectedMapRevision': 5, 'robots': [
                {'robotCode': 'R01', 'enabled': True, 'arucoId': 4, 'headingDeg': -90},
                {'robotCode': 'R02', 'enabled': False, 'arucoId': None, 'headingDeg': 0}]}}

    def test_qr4_virtual_pose_is_from_commissioned_geometry_and_disabled_robot_absent(self):
        pose = layout.placements(self.envelope, self.manifest)
        self.assertIsNone(pose['R02'])
        x, y, yaw = pose['R01']
        anchor = next(a for a in self.manifest['anchors'] if a['arucoId'] == 4)
        self.assertAlmostEqual(anchor['worldX'], x + .075 * math.cos(yaw))
        self.assertAlmostEqual(anchor['worldY'], y + .075 * math.sin(yaw))

    def test_reject_physical_identity_duplicate_and_world_mismatch(self):
        for mutate in (
            lambda d: d.update(worldSha256='wrong'),
            lambda d: d['request']['robots'][0].update(robotCode='R03'),
            lambda d: d['request']['robots'][1].update(enabled=True, arucoId=4),
            lambda d: d['request']['robots'][0].update(arucoId=1),
        ):
            bad = copy.deepcopy(self.envelope); mutate(bad)
            with self.assertRaises(ValueError): layout.placements(bad, self.manifest)

    def test_zero_simulations_removes_both_virtual_bodies(self):
        self.envelope['request']['robots'][0]['enabled'] = False
        self.assertEqual({'R01': None, 'R02': None}, layout.placements(self.envelope, self.manifest))


if __name__ == '__main__': unittest.main()
