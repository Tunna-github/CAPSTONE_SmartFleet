"""Hybrid map safety tests; PostgreSQL cases use only an explicitly named disposable container."""
import copy
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import unittest
from unittest.mock import patch

ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/'tools'))
from map_switch_runtime import backend_volumes, clean_virtual_state, starting_layout, validate_navigation
from select_aiven_map import select_sql


class RuntimeTests(unittest.TestCase):
    def test_map2_starts_all_four_robots_at_distinct_charging_bays(self):
        sys.path.insert(0, str(ROOT/'simulation/controllers/smartfleet_observer'))
        from demo_layout import placements
        manifest = json.loads((ROOT/'simulation/config/dual-lane-manifest.json').read_text())
        layout = starting_layout(manifest, {'revision': 9}, {}, 1, 'map2')
        self.assertEqual({'R01':67, 'R02':68, 'R04':69, 'R05':70},
                         {r['robotCode']:r['arucoId'] for r in layout['request']['robots']})
        self.assertEqual(4, len(placements(layout, manifest)))
        del layout['placementKind']
        with self.assertRaises(ValueError):
            placements(layout, manifest)
        with self.assertRaises(RuntimeError):
            starting_layout(manifest, {'revision': 9},
                            {'qr-demo-state.json':{'robotPositions':{'R06':68}}}, 1, 'map2')

    def test_physical_checkpoint_and_configuration_survive_virtual_cleanup(self):
        data={'navigation-state.json':{'robotOccupancies':{'R01':{'currentArUcoId':0},'R03':{'currentArUcoId':6}},
            'pendingPlacements':{'R01':0,'R03':6},
            'robotConfigs':{'R03':{'normalSpeed':0.1}},'intersectionLocks':[]},
            'qr-demo-state.json':{'robotPositions':{'R01':0,'R03':6},'taskRoutes':{'26':{'pickupArUcoId':6}}}}
        before=copy.deepcopy(data); result=clean_virtual_state(data)
        self.assertEqual(before,data)
        self.assertEqual({'R03':{'currentArUcoId':6}},result['navigation-state.json']['robotOccupancies'])
        self.assertEqual({'R03':6},result['navigation-state.json']['pendingPlacements'])
        self.assertEqual({'R03':6},result['qr-demo-state.json']['robotPositions'])
        self.assertEqual(before['navigation-state.json']['robotConfigs'],result['navigation-state.json']['robotConfigs'])
        self.assertEqual(before['qr-demo-state.json']['taskRoutes'],result['qr-demo-state.json']['taskRoutes'])

    def test_retained_locks_and_corridor_claims_fail_closed(self):
        for state in [{'intersectionLocks':[{'blocked':True}]},
                      {'intersectionLocks':[{'grantedRobotCode':'R03'}]},
                      {'robotOccupancies':{'R03':{'currentArUcoId':6,'nextArUcoId':7}}},
                      {'robotOccupancies':{'R01':{'currentArUcoId':6,'nextArUcoId':7}}}]:
            with self.assertRaises(RuntimeError): validate_navigation(state)

    def test_registered_physical_corridor_is_preserved_and_both_endpoints_reserved(self):
        state={'navigation-state.json':{'robotOccupancies':{'R03':{'currentArUcoId':6,'nextArUcoId':7}}}}
        cleaned=clean_virtual_state(state,['R03'])
        self.assertEqual(state,cleaned)
        manifest=json.loads((ROOT/'simulation/config/scene-manifest.json').read_text())
        layout=starting_layout(manifest,{'revision':5},cleaned,2,'map1')
        self.assertFalse({6,7}&{r['arucoId'] for r in layout['request']['robots']})

    def test_returning_to_map1_reuses_its_retained_volume_and_never_shares_map2(self):
        cfg={'AIVEN_BACKEND_VOLUME':'map2-state','AIVEN_MAP1_BACKEND_VOLUME':'physical-map1-state'}
        with patch('map_switch_runtime.docker') as docker:
            values,target=backend_volumes(cfg,'map2','map1','unique-run')
        self.assertEqual('physical-map1-state',target)
        self.assertEqual('map2-state',values['AIVEN_MAP2_BACKEND_VOLUME'])
        docker.assert_called_once_with('volume','inspect','physical-map1-state')
        with self.assertRaises(RuntimeError):
            backend_volumes({'AIVEN_BACKEND_VOLUME':'same-state','AIVEN_MAP1_BACKEND_VOLUME':'same-state'},'map2','map1','new')

    def test_virtual_start_positions_avoid_physical_checkpoint_and_reserved_nodes(self):
        manifest=json.loads((ROOT/'simulation/config/scene-manifest.json').read_text())
        state={'navigation-state.json':{'robotOccupancies':{'R03':{'currentArUcoId':0}}},
               'qr-demo-state.json':{'robotPositions':{'R06':2}}}
        result=starting_layout(manifest,{'revision':5},state,2,'map1')
        ids=[r['arucoId'] for r in result['request']['robots']]
        self.assertEqual(2,len(set(ids)))
        self.assertFalse(set(ids)&({0,2}|set(manifest['intersections'])))
        self.assertEqual(2,result['warehouseId'])


@unittest.skipUnless(os.environ.get('SMARTFLEET_MAP_TEST_CONTAINER'),'Requires a disposable PostgreSQL test container')
class PostgresTests(unittest.TestCase):
    def sql(self,text,ok=True):
        name=os.environ['SMARTFLEET_MAP_TEST_CONTAINER']
        if not name.startswith('smartfleet-map-test-'):raise ValueError('Only isolated map test containers are permitted')
        r=subprocess.run(['docker','exec','-i',name,'psql','-U','postgres','-XqAt','-v','ON_ERROR_STOP=1'],
                         input=text.encode(),capture_output=True)
        if ok and r.returncode:raise AssertionError(r.stderr.decode())
        if not ok:self.assertNotEqual(0,r.returncode,r.stdout.decode())
        return r.stdout.decode().strip()

    def setUp(self):
        self.sql('''DROP SCHEMA public CASCADE; CREATE SCHEMA public;
CREATE TABLE "MapSwitchControl"("Id" int,"ActiveRequestId" uuid);
INSERT INTO "MapSwitchControl" VALUES(1,NULL);
CREATE TABLE "TaskAssignments"("AssignmentStatus" text);
CREATE TABLE "Missions"("MissionStatus" text);
CREATE TABLE "TaskInterventions"("State" text,"Paused" bool DEFAULT false,"CommandId" text,"CommandAcknowledged" bool DEFAULT false);
CREATE TABLE "Robots"("RobotID" int GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,"RobotCode" text,"RobotType" text,"WarehouseID" int,"OperationalStatus" text DEFAULT 'AVAILABLE',
"IsActive" bool DEFAULT true,"ConnectionStatus" text DEFAULT 'ONLINE',"LastHeartbeatTime" timestamp DEFAULT now(),"LastTelemetryTime" timestamp DEFAULT now(),
"UpdatedAt" timestamp DEFAULT now(),"RegistryRevision" int DEFAULT 1,"CurrentCoordX" numeric DEFAULT 4,"CurrentCoordY" numeric DEFAULT 9,"BatteryPercent" numeric DEFAULT 72);
CREATE TABLE "MapConfigurations"("MapID" int,"WarehouseID" int);
INSERT INTO "MapConfigurations" VALUES(1,2),(2,1);
CREATE TABLE "MapDeploymentProfiles"("Key" text,"MapID" int,"IsSelected" bool,"StationSnapshotJson" text,"UpdatedAt" timestamp);
INSERT INTO "MapDeploymentProfiles" VALUES('map1',1,true,NULL,now()),('map2',2,false,NULL,now());
CREATE TABLE "Stations"("StationID" int,"ZoneID" int,"StationName" text,"StationType" text,"IsActive" bool,"CoordX" int,"CoordY" int,"QrCodePayload" text);
CREATE TABLE "Zones"("ZoneID" int,"WarehouseID" int);
CREATE TABLE "StationCheckpoints"("StationId" int,"ArucoId" int);
CREATE TABLE "ChargingJobs"("RobotId" int,"StationId" int,"State" text,"StopAcknowledgedAt" timestamp,"Reason" text,"UpdatedAt" timestamp,"Revision" int DEFAULT 1);
CREATE TABLE "StationBerths"("RobotId" int,"StationId" int);
CREATE TABLE "RobotIncidents"("RobotID" int,"IsResolved" bool,"Severity" text);
CREATE TABLE "RobotMaintenanceRecords"("RobotID" int,"MaintenanceStatus" text);
CREATE TABLE "RobotStatusHistories"("RobotID" int,"PreviousOperationalStatus" text,"NewOperationalStatus" text,"Reason" text);
CREATE TABLE "SystemAuditLogs"("UserID" int,"ActionCategory" text,"ActionName" text,"EntityType" text,"EntityID" text,"Description" text);
CREATE TABLE "SimulationDemoLayouts"("MapKey" text,"AppliedAt" timestamp);
INSERT INTO "Robots"("RobotID","RobotCode","RobotType","WarehouseID") VALUES(1,'R01','SIMULATION',2),(2,'R02','SIMULATION',2),(3,'R03','PHYSICAL',2),(4,'TEST01','SIMULATION',1);
INSERT INTO "Robots"("RobotID","RobotCode","RobotType","WarehouseID","IsActive") VALUES(5,'R04','SIMULATION',1,false),(6,'R05','SIMULATION',1,false);
ALTER TABLE "Robots" ADD COLUMN "Model" text DEFAULT 'TurtleBot3', ADD COLUMN "ControlSoftware" text DEFAULT 'WEBOTS_ARUCO_IMU',
 ADD COLUMN "MqttClientIdentifier" text, ADD COLUMN "MaxPayloadWeightKg" numeric DEFAULT 10,
 ADD COLUMN "TotalOperatingMinutes" int DEFAULT 0, ADD COLUMN "CreatedAt" timestamp DEFAULT now();
UPDATE "Robots" SET "MqttClientIdentifier"='smartfleet-'||"RobotCode";
SELECT setval(pg_get_serial_sequence('"Robots"','RobotID'),6);
''')
        source=(ROOT/'SmartFleetBE/Services/MapSwitchService.cs').read_text(encoding='utf-8')
        self.blocked=re.search(r'BlockedSql = """(.*?)""";',source,re.S)[1]

    def switch(self,target='map2',ok=True):
        return self.sql(select_sql(target,[3],99,source_warehouse=2 if target=='map2' else 1,
            target_warehouse=1 if target=='map2' else 2),ok)

    def test_both_directions_preserve_the_entire_physical_and_non_virtual_robot_rows(self):
        physical=self.sql('SELECT row_to_json(r)::text FROM "Robots" r WHERE "RobotID"=3;')
        other=self.sql('SELECT row_to_json(r)::text FROM "Robots" r WHERE "RobotID"=4;')
        for target,warehouse in [('map2',1),('map1',2)]:
            self.assertEqual('',self.sql(self.blocked))
            self.switch(target)
            self.assertEqual(physical,self.sql('SELECT row_to_json(r)::text FROM "Robots" r WHERE "RobotID"=3;'))
            self.assertEqual(other,self.sql('SELECT row_to_json(r)::text FROM "Robots" r WHERE "RobotID"=4;'))
            self.assertEqual('2',self.sql('SELECT count(*) FROM "Robots" WHERE "RobotCode" IN (\'R01\',\'R02\') AND "WarehouseID"='+str(warehouse)+';'))
            self.assertEqual('2',self.sql('SELECT count(*) FROM "Robots" WHERE "RobotCode" IN (\'R04\',\'R05\') AND "WarehouseID"=1 AND "IsActive"='+('true' if target=='map2' else 'false')+';'))

    def test_active_failed_hold_pause_and_pending_stop_block_api_and_transaction(self):
        for statement in ['INSERT INTO "TaskAssignments" VALUES(\'ACTIVE\');',
                          'INSERT INTO "Missions" VALUES(\'AT_PICKUP\');',
                          'INSERT INTO "TaskInterventions"("State","Paused") VALUES(\'NORMAL\',true);',
                          'INSERT INTO "TaskInterventions"("State","CommandId") VALUES(\'CANCEL_STOP_PENDING\',\'stop\');']:
            with self.subTest(statement=statement):
                self.sql(statement); self.assertTrue(self.sql(self.blocked)); self.switch(ok=False)
                self.sql('TRUNCATE "TaskAssignments","Missions","TaskInterventions";')
                self.assertEqual('map1',self.sql('SELECT "Key" FROM "MapDeploymentProfiles" WHERE "IsSelected";'))

    def test_physical_on_map2_or_using_virtual_identity_is_rejected(self):
        for statement in ['UPDATE "Robots" SET "WarehouseID"=1 WHERE "RobotID"=3;',
                          'UPDATE "Robots" SET "RobotType"=\'PHYSICAL\' WHERE "RobotID"=1;']:
            with self.subTest(statement=statement):
                self.sql(statement); self.assertTrue(self.sql(self.blocked)); self.switch(ok=False)
                self.sql('UPDATE "Robots" SET "WarehouseID"=2 WHERE "RobotID"=3; UPDATE "Robots" SET "RobotType"=\'SIMULATION\' WHERE "RobotID"=1;')

    def test_physical_fault_and_charging_reservations_are_never_discarded(self):
        self.sql('UPDATE "Robots" SET "OperationalStatus"=\'ERROR\' WHERE "RobotID"=3;')
        self.assertTrue(self.sql(self.blocked));self.switch(ok=False)
        self.sql('UPDATE "Robots" SET "OperationalStatus"=\'AVAILABLE\'; INSERT INTO "StationBerths" VALUES(3,1);')
        self.assertTrue(self.sql(self.blocked));self.switch(ok=False)
        self.assertEqual('1',self.sql('SELECT count(*) FROM "StationBerths";'))

    def test_ready_virtual_charging_needs_actual_stop_ack_and_only_virtual_berth_is_closed(self):
        self.sql('INSERT INTO "ChargingJobs"("RobotId","StationId","State") VALUES(1,10,\'READY\'); INSERT INTO "StationBerths" VALUES(1,10);')
        self.assertEqual('',self.sql(self.blocked));self.switch(ok=False)
        self.sql('UPDATE "ChargingJobs" SET "State"=\'PAUSED\',"StopAcknowledgedAt"=now();')
        self.switch();self.assertEqual('COMPLETED',self.sql('SELECT "State" FROM "ChargingJobs";'))
        self.assertEqual('0',self.sql('SELECT count(*) FROM "StationBerths";'))

    def test_wrong_request_owner_rolls_back_without_changing_maps(self):
        self.sql('UPDATE "MapSwitchControl" SET "ActiveRequestId"=\'a0a06615-8331-452c-a24b-4100e5fbb7b3\';')
        self.switch(ok=False)
        self.assertEqual('map1',self.sql('SELECT "Key" FROM "MapDeploymentProfiles" WHERE "IsSelected";'))

    def test_four_robot_registration_is_repeatable_and_rejects_repurposing_a_physical_identity(self):
        migration=(ROOT/'Database/20261130_map2_four_robots.sql').read_text()
        before=self.sql('SELECT json_agg(r ORDER BY "RobotID")::text FROM "Robots" r;')
        self.sql(migration);self.sql(migration)
        self.assertEqual(before,self.sql('SELECT json_agg(r ORDER BY "RobotID")::text FROM "Robots" r;'))
        self.sql('UPDATE "Robots" SET "RobotType"=\'PHYSICAL\' WHERE "RobotCode"=\'R04\';')
        self.sql(migration,ok=False)
        self.assertEqual('PHYSICAL',self.sql('SELECT "RobotType" FROM "Robots" WHERE "RobotCode"=\'R04\';'))

    def test_registration_creates_two_map2_robots_with_unknown_battery_until_real_simulator_telemetry(self):
        self.sql('DELETE FROM "Robots" WHERE "RobotCode" IN (\'R04\',\'R05\');')
        self.sql((ROOT/'Database/20261130_map2_four_robots.sql').read_text())
        self.assertEqual('2',self.sql('SELECT count(*) FROM "Robots" WHERE "RobotCode" IN (\'R04\',\'R05\') AND "RobotType"=\'SIMULATION\' AND "WarehouseID"=1 AND NOT "IsActive" AND "BatteryPercent" IS NULL AND "ConnectionStatus"=\'OFFLINE\';'))

    def test_four_virtual_charging_berths_close_only_after_four_actual_stop_acks(self):
        self.sql('INSERT INTO "ChargingJobs"("RobotId","StationId","State","StopAcknowledgedAt") SELECT "RobotID","RobotID"+60,\'PAUSED\',now() FROM "Robots" WHERE "RobotCode" IN (\'R01\',\'R02\',\'R04\',\'R05\'); INSERT INTO "StationBerths" SELECT "RobotId","StationId" FROM "ChargingJobs";')
        self.sql('UPDATE "ChargingJobs" SET "StopAcknowledgedAt"=NULL WHERE "RobotId"=6;')
        self.switch(ok=False);self.assertEqual('4',self.sql('SELECT count(*) FROM "StationBerths";'))
        self.sql('UPDATE "ChargingJobs" SET "StopAcknowledgedAt"=now();')
        self.switch();self.assertEqual('4',self.sql('SELECT count(*) FROM "ChargingJobs" WHERE "State"=\'COMPLETED\';'))
        self.assertEqual('0',self.sql('SELECT count(*) FROM "StationBerths";'))


if __name__=='__main__':unittest.main()
