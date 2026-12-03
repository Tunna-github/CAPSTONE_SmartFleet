-- Additive planning/provenance data; existing robot battery and mission history retained.
BEGIN;
CREATE TABLE IF NOT EXISTS "RobotEnergyStates" (
 "RobotId" integer PRIMARY KEY REFERENCES "Robots"("RobotID"),
 "ProfileJson" text, "ProfileRevision" integer NOT NULL DEFAULT 0,
 "BatteryPercent" numeric, "BatteryObservedAt" timestamptz,
 "Source" varchar(24) NOT NULL DEFAULT 'UNKNOWN', "SimulationModelRevision" integer, "SimulationRealtimeFactor" double precision,
 "RechargeRequestId" uuid, "RechargeTargetPercent" numeric,
 "RechargeRequestedAt" timestamptz, "RechargeAcknowledgedAt" timestamptz,
 "UpdatedBy" integer REFERENCES "Users"("UserID"), "UpdatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "MissionEnergyEstimates" (
 "MissionId" bigint PRIMARY KEY REFERENCES "Missions"("MissionID"),
 "EstimateJson" text NOT NULL, "ProfileJson" text NOT NULL,
 "CreatedAt" timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS "SimulationRechargeRequests" (
 "Id" uuid PRIMARY KEY, "RobotId" integer NOT NULL REFERENCES "Robots"("RobotID"),
 "RequestedBy" integer NOT NULL REFERENCES "Users"("UserID"), "RequestHash" varchar(64) NOT NULL,
 "RequestedAt" timestamptz NOT NULL, "AcknowledgedAt" timestamptz
);
COMMIT;
