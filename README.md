# CAPSTONE_SmartFleet

SmartFleet coordinates warehouse transport tasks and robot fleets. The Webots
controller is a simulation adapter; `Robot code` contains JetRacer/ROS Melodic
prototype scripts. Neither the simulated run nor a legacy CIRCLE/line-follow
test constitutes pickup/delivery verification for production.

The physical robot platform is **ROS Melodic (ROS 1)**, as selected on
29 November 2026. The JetRacer adapter reuses its existing `rospy`, camera,
odometry, IMU and LiDAR nodes; MQTT connects the adapter to SmartFleet. Webots
uses a separate simulation adapter with the same mission/verification protocol.
Current project documentation and the proposal in `src/imports` use this
platform baseline. Older review artifacts describe their dated source snapshots;
the platform decision in [the handoff guide](docs/handoff-2026-11-29.md) supersedes
their platform recommendations.

The opt-in [physical demo adapter](docs/physical-mission-demo.md) follows the same
backend waypoint, verification and intersection protocol for task-selected straight
missions. The marker/line demo does not require metric camera/encoder calibration:
it follows tape, stops on the expected ArUco and waits for transfer verification,
then remains connected for the next task. Metric pose visualization is a separate
optional mode. Physical acceptance is still pending.

## Local setup

For the full fleet database on an independent PostgreSQL instance per computer, use
the [one-command SQL import and Docker startup](docs/local-database.md).

For the two-robot Python MQTT demo on port 8096 and Fast Simulation on port 8097,
see the [MQTT simulator handoff guide](Robot%20code/mqtt_simulator/README.md).
Each demo creates its own PostgreSQL database and runs without Webots.

For station-specific Operator accounts on both warehouses/maps, see
[multi-Operator deployment and testing](docs/station-operators.md). Each transfer
station has its own responsible account; verification is enforced by the backend
using the mission's frozen StationId. Generic Operators have no implicit override.

For the current R03 physical demo on Map 1, start with the Vietnamese
[home test and handoff guide](docs/physical-demo-home-test.md). It covers the
saved Aiven/Docker configuration, hotspot MQTT, ROS/Jupyter startup, QR6 → QR7,
Pause/Resume, recovery and known limits. Use that configuration when resuming
the physical demo below; the simulation setup commands are for other presets.

For the separated-lane 3×3 layout with four charging bays and mandatory safe
return after delivery, use `python tools/setup_demo.py --charging-layout` before
`docker compose up -d --build`. Existing installations must finish/recover active
work before this explicit physical scene upgrade. See
[dual-lane charging](docs/dual-lane-charging.md) for the workflow, map editor,
recovery and acceptance tests.

For a portable isolated demo with PostgreSQL, MQTT, two Webots robots, live 2D
tracking and shared 3D viewing, run `python tools/setup_demo.py` then
`docker compose up -d --build`. Open http://localhost:8080. See
[simulation deployment](docs/simulation-deployment.md) for accounts, LAN viewing,
deployment and map/world commissioning constraints.

Use .NET 10, Node.js and npm, PostgreSQL, and an MQTT broker. Install frontend
dependencies with `npm ci` inside `FrontEnd for SmartFleet`. The frontend uses
port 8443; the HTTPS backend profile uses 7166.

`SmartFleetBE/appsettings.json` is private local configuration. Start with
`SmartFleetBE/appsettings.example.json` and supply a database connection and JWT
key with User Secrets or environment variables. Never commit real credentials.
JWT keys must be at least 32 UTF-8 bytes. For example, from `SmartFleetBE`:

```powershell
dotnet user-secrets set ConnectionStrings:DefaultConnection "<your PostgreSQL connection string>"
dotnet user-secrets set Jwt:Key ([Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(48)))
dotnet run --launch-profile https
```

The SQL sample is an anonymized reference snapshot, with disabled users and
commands. Never import it into an existing operational database. For an existing
database, review and apply the additive patches in order:

1. `Database/20261123_task_interventions.sql`
2. `Database/20261124_outbox_safety_commands.sql`
3. `Database/20261124_auth_uniqueness.sql`
4. `Database/20261124_mission_verification.sql`
5. `Database/20261126_station_management.sql`
6. `Database/20261126_robot_registry.sql`
7. `Database/20261126_transfer_stations.sql`
8. `Database/20261127_charging_jobs.sql`

The second patch allows multiple safety controls per assignment while retaining
uniqueness of its original mission command. It changes indexes, not task rows.
`tests/postgres_outbox_regression.sql` verifies the actual indexes using a temporary
table and rolls back the test.

Enable `Mqtt:EnableWorkers` only against the intended broker. Enable
`Navigation:Enabled` only with a compatible robot adapter. QR route execution
uses `DemoRoute:Enabled` and is restricted to Development or the isolated Simulation environment. Select
`Navigation:WarehouseId` explicitly if more than one warehouse is active.
See `docs/aruco-auto-localization.md` and `docs/warehouse-map-storage.md` for
camera/marker commissioning and map storage.

In **Warehouse & Stations**, Admin commissions each operational StationId against
one physical ArUco checkpoint. Operator selects warehouse, pickup and delivery
stations; the backend resolves navigation markers from these database mappings.
Legacy requests supplying marker IDs must match the selected stations. Unmapped
legacy stations cannot dispatch until commissioned; operational upgrades never guess mappings. The isolated, unmodified SIM demo preset has a one-time explicit P1 → QR2 / D1 → QR7 upgrade, so Operators can create tasks immediately without an Admin account switch. See the [demo upgrade safeguards](docs/simulation-deployment.md#ready-to-use-stations-on-older-demo-volumes).
See [FE-02 setup and acceptance](docs/warehouse-station-management.md).

Admin can register/configure devices in **Robot Registry**. New devices remain
OFFLINE with unknown battery until real telemetry arrives; registration does not
spawn Webots robots or bypass assignment eligibility. Admin/Operator have database
analytics, filtered reports and dashboard summaries. See
[robot registration and analytics](docs/robot-registration-analytics.md) for
permissions, metric definitions, migration and verification commands.

Heartbeat timeout is configured by `Dispatch:PresenceTimeoutSeconds` (default
45). Missing mission-start acknowledgement uses
`Dispatch:AssignmentAckTimeoutSeconds` (default 30). Below 20% battery prevents
new assignments; below 10% during a task fails/holds it and queues a durable stop.
Failures retain the ACTIVE assignment until Maintenance physically recovers the
load. These timeouts are prototype defaults and must be confirmed for acceptance.

## Validation

```powershell
dotnet test tests/SmartFleetBE.Tests/SmartFleetBE.Tests.csproj
python -m unittest discover -s tests -p "test_*.py" -v
cd "FrontEnd for SmartFleet"
npx tsc --noEmit
npm run build
npm run test:web
```

Backend unit tests use EF InMemory, so they do not prove PostgreSQL constraints.
`MissionVerificationTests` can also run against PostgreSQL by setting
`SMARTFLEET_TEST_PG` to a private test connection string and filtering that class.
They create/drop schemas named `fe07_test_<generated GUID>` and never change
operational tables. The account must be allowed to create schemas. Do not put
the connection string in source, command arguments, or test output.
Playwright tests mock API responses, so they do not prove robot hardware or the
entire API/database/MQTT workflow. Use isolated integration data for those checks.
The 152 planned Report 5 cases require their own requirement mapping and evidence.

## Pickup/delivery verification (FE07)

BA references: Report 1 page 7 (FE07), Report 3 page 7 (Operator UC06) and
BR28-31/87-89, Report 4 page 11 (waypoints, verification and scan events).
Operator confirms the physical transfer; navigation ArUco detection alone never
counts as loading/unloading or completes a mission.

Apply patch 4 before running this backend/controller version. Configure pickup and
delivery ArUco checkpoints outside reserved intersections in **Warehouse & Stations**.
New transport tasks require a package code. Use **Transport tasks → View package QR**
to display the label or download it as a PNG. The code and route are saved with the
mission at assignment.

At `AT_PICKUP` and `AT_DELIVERY`, the responsible station Operator can scan the
package QR using a camera, upload an image, or type the exact package code. Camera
access requires HTTPS or localhost. Confirm the physical transfer before submitting.
Completion requires both verifications and the robot's final completion event.
Existing missions without a package code can still use their saved station QR
or manual confirmation with a reason.

`GET /api/v1/missions` and `GET /api/v1/missions/{id}` read persisted progress and
history. Operator submits `POST /api/v1/missions/{id}/verifications` with
`requestId` (UUID), `stage` (`PICKUP`/`DELIVERY`), `type` (`QRCODE`/`MANUAL`),
`physicalTransferConfirmed`, and `scannedPackageCode` for package verification.
`scannedQr` and the `MANUAL` method with a reason apply to legacy missions without a package code.
Retry a lost response with the **same UUID and body**. Mismatch returns 422 and
records the attempt; phase/hold/freshness/retry-limit conflicts return 409.
Default `Verification:MaxQrAttempts` is 3 (configurable 1-20); this is an explicit
prototype policy because BA names the retry rule without setting its number.

`MissionExecutions` stores the frozen route/expectations/cursor;
`MissionWaypoints` stores ordered arrivals; `RobotQrScanEvents` separates
navigation scans from pickup/delivery scans. `VerificationAttempts` is append-only;
`DeliveryVerifications` stores each final accepted stage. Status/audit history
records the operator, time and robot state. A wrong scan never frees a load.

The controller polls with a fresh camera-confirmed stopped-robot report. Reports
older than 15 seconds, reports from before this backend process, offline/faulted
robots and safety-held tasks cannot authorize a transfer. A backend restart keeps
the DB history; a changed navigation epoch or controller reconnect still stops
active navigation for Maintenance recovery. Persistence does not authorize blind
automatic motion after a restart. Legacy missions without a frozen route require
recovery/requeue; historical COMPLETED rows are preserved without fabricating proof.

Deploy the matching `Webots_Full_Mission_Controller` driver/module/calibration into
the Webots project and reload the world. The legacy JetRacer CIRCLE adapter does
not implement this handshake and still needs its separate hardware integration.

Live tracking, persistent Webots viewer and pickup/delivery handover workflow: [workspace guide](docs/live-tracking-workspace.md).

Task endpoints: both selectors show all saved QR points. The SIM preset enables QR0, QR2–QR8 for both pickup and delivery via TRANSFER stations; QR1 remains visible and transit-only. P1/QR2 and D1/QR7 are examples, not exclusive choices. See [FE-02 scope clarification](docs/warehouse-station-management.md#scope-clarification-any-eligible-qr-can-be-a-task-endpoint).

## Bàn giao ngày 29/11/2026

Xem [thay đổi trong ngày và hướng dẫn cập nhật/chuyển máy chủ](docs/handoff-2026-11-29.md): operator theo trạm cho hai map, nhiều màn hình LAN, demo hybrid và bàn giao khóa điều phối Aiven. Chỉ một backend được điều phối tại một thời điểm; các operator dùng chung địa chỉ web máy chủ.

## Cấu hình demo hỗn hợp

Map 1 có ba chế độ **Simulation only / Physical only / Hybrid**, tối đa hai robot ảo R01/R02 và đăng ký xe thật riêng. Map 2 chỉ mô phỏng, có R01/R02/R04/R05 và bốn bay sạc. Vị trí JetRacer lấy từ camera thật và giữ tại Map 1 khi chuyển world. Xem [hướng dẫn demo hỗn hợp](docs/hybrid-demo-setup.md) và [nâng cấp chuyển map ngày 30/11](docs/hybrid-map-switch-2026-11-30.md).

Xem [hướng dẫn cập nhật và demo thu hồi robot tại giao lộ](docs/crossing-recovery-demo.md) để kiểm tra R06 gặp lỗi khi giữ QR1 và R03 tiếp tục task sau khi Maintenance xác nhận thu hồi.

## Pin và thời gian dự kiến

[Hướng dẫn energy planning](docs/energy-planning.md): pin Webots giảm theo encoder/thời gian, pin vật lý lấy telemetry thật, ước lượng tuyến/thời gian/pin dự trữ trước dispatch và cảnh báo Maintenance sạc thủ công. Tính năng bật bằng overlay `compose.energy.yaml` sau migration bổ sung; chưa tự bật trên Aiven đang do laptop khác điều phối.
