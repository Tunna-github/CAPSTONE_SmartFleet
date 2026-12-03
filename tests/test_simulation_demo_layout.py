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

    def test_map2_places_four_commissioned_robots_and_has_four_distinct_charging_bays(self):
        manifest=json.loads((ROOT/'simulation/config/dual-lane-manifest.json').read_text())
        envelope={'sceneId':manifest['sceneId'],'worldSha256':manifest['worldSha256'],'mapRevision':5,
                  'request':{'expectedMapRevision':5,'robots':[{'robotCode':c,'enabled':True,'arucoId':q,'headingDeg':0}
                    for c,q in zip(('R01','R02','R04','R05'),(0,2,3,4))]}}
        result=layout.placements(envelope,manifest)
        self.assertEqual({'R01','R02','R04','R05'},set(result))
        self.assertEqual(4,len(set(result.values())))
        self.assertEqual(4,len({b['arucoId'] for b in manifest['chargingBays']}))
        bad=copy.deepcopy(envelope);bad['request']['robots'][3]['robotCode']='R03'
        with self.assertRaises(ValueError):layout.placements(bad,manifest)
        bad=copy.deepcopy(envelope);bad['request']['robots'][3]['arucoId']=0
        with self.assertRaises(ValueError):layout.placements(bad,manifest)


if __name__ == '__main__': unittest.main()
