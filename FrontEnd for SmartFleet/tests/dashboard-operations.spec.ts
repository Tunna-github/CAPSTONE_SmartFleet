import { test, expect } from "@playwright/test";

test("Dashboard aligns the configured map, actual traffic, handover and fleet status", async ({ page }, testInfo) => {
    const user = { userId: 1, fullName: "Demo Operator", roles: ["Warehouse Operator"] };
    const now = new Date().toISOString();
    await page.addInitScript(user => {
        localStorage.setItem("smartfleet_access_token", "test-only");
        localStorage.setItem("smartfleet_user", JSON.stringify(user));
        localStorage.setItem("smartfleet-theme", "light");
    }, user);
    const cells = Array.from({ length: 18 }, (_, y) => Array.from({ length: 28 }, (_, x) => {
        if (x < 1 || x > 5 || x % 2 === 0 || y < 1 || y > 5 || y % 2 === 0) return { type: "wall" };
        const arucoId = (y - 1) / 2 * 3 + (x - 1) / 2;
        return { type: "qr", label: `QR${arucoId}`, arucoId, isIntersection: arucoId === 4,
            displayName: arucoId === 3 ? "Cold Storage" : arucoId === 5 ? "Dispatch" : null };
    }));
    const links = [[0, 1], [1, 2], [3, 4], [4, 5], [6, 7], [7, 8], [0, 3], [3, 6], [1, 4], [4, 7], [2, 5], [5, 8], [4, 3]]
        .map(pair => pair.map(id => `QR${id}`));
    const mission = { taskId: 5, missionId: 101, robotCode: "R01", mapRevision: 6, assignmentStatus: "ACTIVE",
        missionStatus: "AT_PICKUP", pickupArUcoId: 3, deliveryArUcoId: 5, pickupVerified: false, lastReachedArUcoId: 3,
        packageRequired: true, nextWaypointIndex: 1, stationPresenceFresh: true, canVerifyPickup: true,
        waypoints: [{ arucoId: 3, row: 3, col: 1 }, { arucoId: 4, row: 3, col: 3 }, { arucoId: 5, row: 3, col: 5 }],
        statusHistory: [{ newStatus: "AT_PICKUP", changedAt: now }] };
    const completed = { ...mission, missionId: 98, missionStatus: "COMPLETED", assignmentStatus: "COMPLETED",
        statusHistory: [{ newStatus: "COMPLETED", changedAt: now }] };
    const robot = (code: string, id: number, online: boolean) => ({ robotId: id, robotCode: code, model: "JetRacer", batteryPercent: 82,
        connectionStatus: online ? "ONLINE" : "OFFLINE", operationalStatus: online ? "BUSY" : "AVAILABLE", isActive: true, openIncidents: [] });
    const traffic = { mapRevision: 6, corridors: [{ fromArUcoId: 3, toArUcoId: 4, robotCode: "R01" }],
        intersections: [{ intersectionArUcoId: 4, activeRobotCode: "R01", activeRobotEntered: false, waitingRobotCodes: ["R03"],
            approachingRobots: [{ robotCode: "R03", currentArUcoId: 1, nextArUcoId: 4 }], history: [] }] };
    const changes: string[] = [];
    await page.route("https://localhost:7166/**", route => {
        const req = route.request(), url = new URL(req.url());
        if (req.method() !== "GET" && req.method() !== "OPTIONS") changes.push(url.pathname);
        const response: Record<string, unknown> = {
            "/api/v1/users/me": user,
            "/api/v1/navigation/map": { revision: 6, rows: 18, columns: 28, cells, links, directedLinks: true },
            "/api/v1/navigation/traffic": traffic,
            "/api/v1/missions": url.searchParams.has("activeOnly") ? [mission] : [mission, completed],
            "/api/v1/robots": [robot("R01", 1, true), robot("R02", 2, false), robot("R03", 3, true)],
            "/api/v1/warehouse-catalog": { warehouses: [], zones: [], stations: [] },
            "/api/v1/transport-tasks": [{ taskId: 5, taskTrackingCode: "T005", dispatchMode: "MANUAL", packageCode: "BOX-5", taskStatus: "EXECUTING", assignedAt: now }],
            "/api/v1/demo-routing/robots/last-checkpoints": { mapRevision: 6, positions: { R01: 3, R02: 6 }, localizations: {} },
            "/api/v1/simulation/poses": { mapRevision: 6, poses: [], serverTimeUtc: now },
            "/api/v1/analytics": { tasks: { liveExecuting: 1, liveQueue: 2, completedInPeriod: 1 }, fleet: {}, daily: [] },
            "/api/v1/notifications/inbox": { items: [], unreadCount: 0 },
        };
        return route.fulfill({ json: response[url.pathname] ?? [] });
    });
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto("/dashboard");
    const map = page.getByRole("region", { name: "Warehouse live map" });
    const missions = page.getByRole("region", { name: "Active missions" });
    const intersections = page.getByRole("region", { name: "Intersection traffic" });
    await expect(map.locator("[data-corridor]")).toHaveCount(12);
    await expect(map.getByRole("button", { name: "QR3 · Cold Storage" })).toBeVisible();
    const online = map.locator("[data-robot-code=R01]");
    await expect(online).toHaveAttribute("data-online", "true");
    await expect(online).toHaveAttribute("data-position", "checkpoint");
    await expect(online.locator(".ops-robot-online")).toBeVisible();
    await expect(online.locator(".ops-robot-checkpoint")).toBeVisible();
    await expect(map.locator("[data-robot-code=R02]")).toHaveAttribute("data-state", "stale");
    await expect(map.locator("[data-robot-code=R02] .ops-robot-online")).toHaveCount(0);
    await expect(missions).toContainText("MANUAL");
    await expect(missions).toContainText("BOX-5");
    await expect(intersections).toContainText("R01 has permission");
    await expect(intersections).toContainText("Waiting queue · R03");
    await expect(intersections).not.toContainText("R01 inside");
    await expect(page.getByRole("region", { name: "Pending handover" })).toContainText("Confirm in handover workspace");
    await expect(page.getByRole("region", { name: "Recent operational events" })).toContainText("Mission #98");
    await expect(page.getByRole("region", { name: "Recent operational events" })).toContainText("Task assigned");
    await expect(page.getByRole("row").filter({ hasText: "R02" })).toContainText("Offline");
    expect((await map.boundingBox())!.x).toBeLessThan((await missions.boundingBox())!.x);
    await page.screenshot({ path: testInfo.outputPath("dashboard-1366-light.png") });
    await map.getByRole("button", { name: "QR3 · Cold Storage" }).click();
    await expect(map.locator(".ops-map-inspect")).toContainText("Cold Storage");
    await map.getByRole("button", { name: "Zoom in map" }).click();
    await expect(map.getByLabel("Map zoom")).toHaveText("125%");
    await map.getByRole("button", { name: "Fit map" }).click();
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.getByRole("button", { name: "Switch to Dark", exact: true }).click();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await page.screenshot({ path: testInfo.outputPath("dashboard-1920-dark.png"), animations: "disabled" });
    expect(changes.filter(path => !path.endsWith("/negotiate"))).toEqual([]);
});
