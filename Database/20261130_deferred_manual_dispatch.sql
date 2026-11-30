BEGIN;
CREATE TABLE IF NOT EXISTS "DeferredManualAssignments" (
    "TaskId" bigint PRIMARY KEY REFERENCES "TransportTasks"("TaskID") ON DELETE CASCADE,
    "RequestId" uuid NOT NULL,
    "RobotId" integer NOT NULL REFERENCES "Robots"("RobotID"),
    "RequestedBy" integer NOT NULL REFERENCES "Users"("UserID"),
    "PickupStationId" integer NOT NULL,
    "DeliveryStationId" integer NOT NULL,
    "QueuedAt" timestamptz,
    "RequestedAt" timestamptz NOT NULL
);
COMMIT;
