-- Additive station authorization. No existing accounts, task data or history is rewritten.
-- Existing generic Operators have no station verification rights until explicitly assigned.
BEGIN;
CREATE TABLE IF NOT EXISTS public."OperatorStationAssignments" (
    "StationId" integer PRIMARY KEY REFERENCES public."Stations"("StationID") ON DELETE RESTRICT,
    "UserId" integer NOT NULL REFERENCES public."Users"("UserID") ON DELETE RESTRICT,
    "CanPickup" boolean NOT NULL,
    "CanDelivery" boolean NOT NULL,
    "IsActive" boolean NOT NULL DEFAULT true,
    "Revision" integer NOT NULL DEFAULT 1 CHECK ("Revision" > 0),
    "AssignedBy" integer NOT NULL REFERENCES public."Users"("UserID") ON DELETE RESTRICT,
    "UpdatedAt" timestamp with time zone NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "IX_OperatorStationAssignments_UserId" ON public."OperatorStationAssignments"("UserId");
COMMIT;
