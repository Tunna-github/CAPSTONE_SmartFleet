-- Idle simulation setup shares the existing scene/dispatch gate. No physical poses are written.
BEGIN;
ALTER TABLE "MapSwitchRequests" ADD COLUMN IF NOT EXISTS "Kind" varchar(40) NOT NULL DEFAULT 'MAP_SWITCH';
ALTER TABLE "MapSwitchRequests" ADD COLUMN IF NOT EXISTS "PayloadJson" text;
CREATE TABLE IF NOT EXISTS "SimulationDemoLayouts" (
 "MapKey" varchar(16) PRIMARY KEY CHECK ("MapKey" IN ('map1','map2')),
 "Revision" integer NOT NULL CHECK ("Revision">0),
 "RequestId" uuid NOT NULL REFERENCES "MapSwitchRequests"("Id"),
 "LayoutJson" text NOT NULL,
 "UpdatedBy" integer NOT NULL REFERENCES "Users"("UserID"),
 "UpdatedAt" timestamptz NOT NULL,
 "AppliedAt" timestamptz
);
ALTER TABLE "SimulationDemoLayouts" ADD COLUMN IF NOT EXISTS "StoppedAt" timestamptz;
COMMIT;
