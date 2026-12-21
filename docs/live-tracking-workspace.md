# Live tracking and handover

Open **Live tracking & handover** in the sidebar. The fleet map opens in 2D for every role at `/simulation`.

- The map shows robot positions, the routes planned by the backend and the corridors currently reserved for movement. **Intersection traffic** opens the crossing permissions and recent grant, entry and exit history.
- Select a robot on the map, in the robot list or with the **Robot** selector to inspect its active mission. The mission panel shows the next planned checkpoint, confirmed checkpoints and any changes to the route.
- **Open tracking in new tab** lets a second operator follow the same fleet. Live updates use SignalR. The map labels stale positions and keeps camera-confirmed checkpoints distinct from physical pose estimates.

## Operator workflow

1. Create a transport task with pickup and delivery stations and a package code. Assign a robot or let the configured AUTO dispatcher assign one.
2. Open tracking to follow the selected robot's route. A reserved corridor shows where the backend has granted movement. Crossing permissions and waiting robots are shown separately.
3. At pickup or delivery, the station Operator checks the goods and scans or types the task's package code. The robot must be stopped at the assigned ArUco marker. Historical tasks without a package code use the verification label saved with the mission.
4. The map and the mission panel update as checkpoints are confirmed. A route update changes the planned checkpoints while the panel continues to show the same active mission. Open **View mission & verification history** to review completed transfers.

The handover draft is retained when the operator opens another page within SmartFleet. On return, the app refreshes mission state before enabling confirmation. The backend rechecks the robot's position, safety holds and station authorization when the operator submits.

## Validation

From the frontend directory run the following commands.

```powershell
npx tsc --noEmit
npm run test:web -- --workers=3
npm run build
```

The browser suite covers the default map, retained handover drafts, route updates, pickup and delivery, permissions and responsive layouts. From the repository root, run the live read-only browser check against a configured demo stack.

```powershell
node tools/check_simulation_browser.mjs http://localhost:8080 --robot-code=R02
```

The live check opens two browser sessions on the same fleet and records the 2D map and SignalR activity.
