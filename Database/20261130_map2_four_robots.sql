-- Add Map 2's two simulation-only identities. Never repurpose an existing device.
BEGIN;
SELECT "ActiveRequestId" FROM "MapSwitchControl" WHERE "Id"=1 FOR UPDATE;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM "TaskAssignments" WHERE "AssignmentStatus"='ACTIVE')
 OR EXISTS(SELECT 1 FROM "MapSwitchControl" WHERE "ActiveRequestId" IS NOT NULL)
 THEN RAISE EXCEPTION 'Finish/recover active work before commissioning additional simulations'; END IF;
 IF NOT EXISTS(SELECT 1 FROM "MapDeploymentProfiles" WHERE "Key"='map2')
 THEN RAISE EXCEPTION 'Commission the independent Map 2 warehouse first'; END IF;
 IF EXISTS(SELECT 1 FROM "Robots" r WHERE (upper(r."RobotCode") IN ('R04','R05') OR lower(r."MqttClientIdentifier") IN ('smartfleet-r04','smartfleet-r05'))
 AND (r."RobotType"<>'SIMULATION' OR r."RobotCode" NOT IN ('R04','R05') OR r."MqttClientIdentifier"<>('smartfleet-'||r."RobotCode") OR
 r."WarehouseID"<>(SELECT m."WarehouseID" FROM "MapDeploymentProfiles" p JOIN "MapConfigurations" m ON m."MapID"=p."MapID" WHERE p."Key"='map2')))
 THEN RAISE EXCEPTION 'R04/R05 or their MQTT identities already belong to a different registered device'; END IF;
END $$;
INSERT INTO "Robots"("WarehouseID","RobotCode","RobotType","Model","ControlSoftware","MqttClientIdentifier",
 "ConnectionStatus","OperationalStatus","BatteryPercent","MaxPayloadWeightKg","TotalOperatingMinutes","IsActive","CreatedAt","RegistryRevision")
SELECT m."WarehouseID",v.code,'SIMULATION',r."Model",r."ControlSoftware",'smartfleet-'||v.code,
 'OFFLINE','AVAILABLE',NULL,r."MaxPayloadWeightKg",0,p."IsSelected",now(),1
FROM "MapDeploymentProfiles" p JOIN "MapConfigurations" m ON m."MapID"=p."MapID"
CROSS JOIN (VALUES ('R04'),('R05')) v(code)
JOIN "Robots" r ON r."RobotCode"='R01' AND r."RobotType"='SIMULATION'
WHERE p."Key"='map2' AND NOT EXISTS(SELECT 1 FROM "Robots" x WHERE lower(x."RobotCode")=lower(v.code));
COMMIT;
