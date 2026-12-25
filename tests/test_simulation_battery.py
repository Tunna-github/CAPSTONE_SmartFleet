import json
import math
from pathlib import Path
import sys
import tempfile
import unittest
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'Webots_Full_Mission_Controller'))
from simulation_battery import SimulatedBattery


class SimulationBatteryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.temp.name)/'battery.json')
        self.battery = SimulatedBattery(self.path, 'R01')

    def tearDown(self):
        self.temp.cleanup()

    def config(self, request=None, target=100):
        return {'robotCode': 'R01', 'mapRevision': 5, 'modelRevision': 1,
                'percentPerMeter': .35, 'idlePercentPerMinute': .03,
                'rechargeRequestId': request, 'rechargeTargetPercent': target}

    def test_forward_and_reverse_use_measured_encoder_travel_not_commands(self):
        self.battery.step(0, 0, 0)
        self.battery.step(10, 1/.033, 1/.033)
        self.battery.step(20, 0, 0)
        self.assertAlmostEqual(2, self.battery.distance_m)
        self.assertAlmostEqual(85-2*.35-20/60*.03, self.battery.percent)

    def test_idle_drain_and_simulation_pause_do_not_depend_on_wall_clock(self):
        self.battery.step(0, 0, 0)
        self.battery.step(60, 0, 0)
        self.assertAlmostEqual(84.97, self.battery.percent)
        self.battery.step(60, 0, 0)
        self.assertAlmostEqual(84.97, self.battery.percent)

    def test_charging_needs_a_stationary_encoder_sample_and_caps_at_full(self):
        self.battery.step(0, 0, 0)
        self.battery.step(30, 0, 0, charging=True)
        self.assertAlmostEqual(91, self.battery.percent)
        self.battery.step(35, 1/.033, 1/.033, charging=True)
        self.assertAlmostEqual(91 - .35 - 5/60*.03, self.battery.percent)
        self.battery.step(120, 1/.033, 1/.033, charging=True)
        self.assertAlmostEqual(100, self.battery.percent)

    def test_restart_keeps_battery_without_refill_or_old_encoder_jump(self):
        self.battery.step(0, 0, 0)
        self.battery.step(10, 10/.033, 10/.033)
        self.battery.save()
        restored = SimulatedBattery(self.path, 'R01')
        self.assertAlmostEqual(self.battery.percent, restored.percent)
        restored.step(0, 12345, 12345)
        self.assertAlmostEqual(self.battery.percent, restored.percent)

    def test_recharge_requires_stopped_idle_and_is_durable_idempotent(self):
        request = str(uuid.uuid4())
        self.assertFalse(self.battery.configure(self.config(request), 5, False))
        self.assertEqual(85, self.battery.percent)
        self.assertTrue(self.battery.configure(self.config(request), 5, True))
        restored = SimulatedBattery(self.path, 'R01')
        restored.step(0, 0, 0); restored.step(60, 1/.033, 1/.033)
        value = restored.percent
        self.assertFalse(restored.configure(self.config(request), 5, True))
        self.assertEqual(value, restored.percent)
        self.assertEqual(request, restored.recharge_id)

    def test_wrong_robot_map_and_invalid_rates_cannot_refill(self):
        for change in ({'robotCode': 'R03'}, {'mapRevision': 99}, {'percentPerMeter': float('nan')}, {'idlePercentPerMinute': -1}):
            body = self.config(str(uuid.uuid4())); body.update(change)
            with self.assertRaises(ValueError): self.battery.configure(body, 5, True)
            self.assertEqual(85, self.battery.percent)

    def test_depletion_is_clamped_and_corrupt_journal_never_silently_refills(self):
        self.battery.step(0, 0, 0); self.battery.step(1, 1000/.033, 1000/.033)
        self.assertEqual(0, self.battery.percent)
        Path(self.path).write_text('{broken')
        with self.assertRaises(ValueError): SimulatedBattery(self.path, 'R01')


if __name__ == '__main__': unittest.main()
