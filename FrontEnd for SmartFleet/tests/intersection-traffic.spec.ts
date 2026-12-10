import { expect, test, type WebSocketRoute } from "@playwright/test";

test("Traffic displays the real ID cycle, entry, safety lock and recorded audit", async ({ page }, info) => {
    const user = { userId: 7, fullName: "Traffic Operator", roles: ["Warehouse Operator"] };
    await page.addInitScript(u => {
        localStorage.setItem("smartfleet_access_token", "test-only");
        localStorage.setItem("smartfleet_user", JSON.stringify(u));
        localStorage.setItem("smartfleet-theme", "light");
    }, user);
    const now = "2026-12-07T09:00:00Z";
    const report = (robotCode: string, robotId: number, currentArUcoId: number, phase: string) => ({
        robotCode, robotId, currentArUcoId, nextArUcoId: 11, phase, lastReportedAtUtc: now,
    });
    const empty = {
        intersectionArUcoId: 11, activeRobotCode: null as string | null, activeRobotEntered: false,
        blockedPendingPhysicalClearance: false, lastServedRobotId: 19, approachingCount: 0,
        waitingCount: 0, insideCount: 0, totalRelevantCount: 0, waitingRobotCodes: [] as string[],
        approachingRobots: [] as ReturnType<typeof report>[], approachingBySourceArUco: {} as Record<number, number>,
        history: [] as { grantId: string; event: string; robotCode: string; checkpointArUcoId: number; recordedAtUtc: string }[],
    };
    let signal = empty;
    let unavailable = false;
    let revision = 6;
    const hubs = new Set<WebSocketRoute>();
    await page.routeWebSocket(/wss:\/\/localhost:7166\/hubs\/robots/, socket => {
        socket.onMessage(message => {
            if (String(message).includes('"protocol":"json"')) {
                socket.send("{}\x1e");
                hubs.add(socket);
            }
        });
        socket.onClose(() => hubs.delete(socket));
    });
    const mutations: string[] = [];
    const layout = () => {
        const points = [{ row: 3, col: 4, arucoId: 10 }, { row: 5, col: 4, arucoId: 11, isIntersection: true },
            { row: 5, col: 2, arucoId: 22 }, { row: 5, col: 6, arucoId: 34 }, { row: 7, col: 4, arucoId: 40, isIntersection: true }];
        const cells = Array.from({ length: 18 }, (_, row) => Array.from({ length: 28 }, (_, col) => {
            const p = points.find(p => p.row === row && p.col === col);
            return p ? { ...p, type: "qr", label: `QR${p.arucoId}`, displayName: p.arucoId === 10 ? "Receiving" : undefined } : { type: "wall" };
        }));
        return { revision, rows: 18, columns: 28, directedLinks: true, cells,
            links: [["QR10", "QR11"], ["QR11", "QR10"], ["QR22", "QR11"], ["QR11", "QR34"], ["QR11", "QR40"],
                ...(revision > 6 ? [["QR34", "QR11"]] : [])] };
    };
    await page.route("https://localhost:7166/**", route => {
        const req = route.request(), path = new URL(req.url()).pathname;
        if (path.startsWith("/api") && req.method() !== "GET") mutations.push(path);
        if (path.endsWith("/users/me")) return route.fulfill({ json: user });
        if (path === "/api/v1/navigation/map") return route.fulfill({ json: layout() });
        if (path === "/api/v1/navigation/intersections") return route.fulfill(unavailable
            ? { status: 503, json: { message: "Traffic offline" } } : { json: [signal, { ...empty, intersectionArUcoId: 40 }] });
        if (path === "/api/v1/robots") return route.fulfill({ json: [
            { robotCode: "R02", robotId: 19, isActive: true }, { robotCode: "R90", robotId: 7, isActive: true },
            { robotCode: "R01", robotId: 52, isActive: true }, { robotCode: "R98", robotId: 30, isActive: false },
        ] });
        if (path.endsWith("/warehouse-catalog")) return route.fulfill({ json: { warehouses: [], zones: [], stations: [] } });
        if (path.endsWith("/notifications/inbox")) return route.fulfill({ json: { items: [], unreadCount: 0 } });
        if (path.endsWith("/hubs/robots/negotiate")) return route.fulfill({ json: {
            negotiateVersion: 1, connectionId: "traffic-test", connectionToken: "traffic-test",
            availableTransports: [{ transport: "WebSockets", transferFormats: ["Text"] }],
        } });
        return route.fulfill({ json: [] });
    });
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto("/dashboard/navigation");
    const pane = page.getByRole("region", { name: "Crossing QR11" });
    const map = page.getByRole("region", { name: "Warehouse Traffic Map" });
    const rotation = page.getByRole("region", { name: "Round-Robin Passage Order" });
    const queue = page.getByRole("region", { name: "Live Waiting Queue" });
    const history = page.getByRole("region", { name: "Passage History" });
    const refresh = page.getByRole("button", { name: "Refresh traffic" });
    await expect(pane.getByText("Clear", { exact: true })).toBeVisible();
    await expect(rotation).toContainText("No robots currently approaching");
    const cycle = rotation.getByRole("listitem");
    await expect(cycle).toHaveCount(3);
    await expect(cycle.nth(0)).toContainText("ID 52");
    await expect(cycle.nth(1)).toContainText("ID 7");
    await expect(cycle.nth(2)).toContainText("Last granted");
    await expect(rotation.locator('[data-holder="true"]')).toHaveCount(0);
    await expect(queue).toContainText("No robots in this crossing’s traffic queue");
    await expect(map.locator("[data-traffic-lane]")).toHaveCount(4);
    await expect(map.locator('[data-traffic-direction="QR34 → QR11"]')).toHaveCount(0);
    await expect(map.locator('[data-approach="true"]')).toHaveCount(2);
    await expect.poll(() => hubs.size).toBeGreaterThan(0);
    function publishPose(mapRevision: number, y: number, sequence: number) {
        const frame = JSON.stringify({ type: 1, target: "RobotPoseUpdated", arguments: [{
            robotCode: "FAST004", runId: "warehouse-test", sequence, mapRevision, x: 4, y, yaw: 180,
            source: "SIMULATION_GROUND_TRUTH", frame: "GRID_COL_ROW", capturedAtUtc: new Date().toISOString(),
        }] }) + "\x1e";
        for (const hub of hubs) hub.send(frame);
    }
    const moving = map.locator('[data-traffic-robot="FAST004"]');
    publishPose(6, 6, 1);
    await expect(moving).toHaveAttribute("data-position", "live");
    await expect(moving).toHaveAttribute("style", /240px, 360px/);
    publishPose(6, 6.5, 2);
    await expect(moving).toHaveAttribute("style", /240px, 390px/);
    publishPose(5, 4, 3);
    await expect(moving).toHaveAttribute("style", /240px, 390px/);
    await map.getByRole("button", { name: "Select crossing QR40" }).click();
    await expect(page.getByRole("region", { name: "Crossing QR40" })).toBeVisible();
    await map.getByRole("button", { name: "Select crossing QR11" }).click();
    signal = { ...empty, activeRobotCode: "R02", approachingCount: 3, waitingCount: 2, totalRelevantCount: 3,
        waitingRobotCodes: ["R01", "R90"], approachingRobots: [
            report("R90", 7, 22, "WAITING"), report("R02", 19, 10, "GRANTED"), report("R01", 52, 22, "WAITING"),
        ], approachingBySourceArUco: { 10: 1, 22: 2 },
        history: [{ grantId: "1", event: "GRANT", robotCode: "R02", checkpointArUcoId: 10, recordedAtUtc: now }] };
    await refresh.click();
    await expect(pane.getByText("Reserved", { exact: true })).toBeVisible();
    await expect(pane).toContainText("entry not reported");
    await expect(cycle).toHaveCount(3);
    await expect(cycle.nth(0)).toContainText("ID 19");
    await expect(cycle.nth(1)).toContainText("ID 52");
    await expect(cycle.nth(2)).toContainText("ID 7");
    await expect(rotation.getByText(/next robot/i)).toHaveCount(0);
    await expect(rotation.locator('[data-grant-robot="R02"]')).toBeVisible();
    await expect(map.locator('[data-traffic-robot="R02"]')).toHaveAttribute("data-position", "checkpoint");
    await expect(queue.getByRole("row").filter({ hasText: "R90" })).toContainText("Not granted");
    await page.screenshot({ path: info.outputPath("intersection-1366-light.png"), animations: "disabled" });
    signal = { ...signal, activeRobotEntered: true, insideCount: 1 };
    await refresh.click();
    await expect(pane.getByText("Occupied", { exact: true })).toBeVisible();
    await expect(queue.getByRole("row").filter({ hasText: "R02" })).toContainText("Inside");
    signal = { ...signal, blockedPendingPhysicalClearance: true };
    await refresh.click();
    await expect(pane.getByText("Blocked", { exact: true })).toBeVisible();
    await expect(pane).toContainText("Physical clearance required");
    await expect(rotation.locator('[data-holder="true"]')).toHaveCount(0);
    await expect(rotation.locator("[data-grant-robot]")).toHaveCount(0);
    await history.getByRole("combobox", { name: "History event" }).selectOption("EXIT");
    await expect(history).toContainText("No passages match these filters.");
    await history.getByRole("combobox", { name: "History event" }).selectOption("GRANT");
    await expect(history).toContainText("GRANT · R02");
    unavailable = true;
    await refresh.click();
    await expect(page.getByRole("alert")).toContainText("Live permissions are unavailable");
    await expect(rotation).toContainText("Live rotation unavailable");
    await expect(history).toContainText("Last snapshot");
    unavailable = false;
    revision = 7;
    await page.getByRole("button", { name: "Refresh layout" }).click();
    await expect(map.locator('[data-traffic-direction="QR34 → QR11"]')).toHaveCount(1);
    await expect(map.locator("[data-traffic-lane]")).toHaveCount(4);
    await expect(history.getByRole("combobox", { name: "History event" })).toHaveValue("GRANT");
    await expect(pane.getByText("Blocked", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Switch to Dark" }).click();
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.screenshot({ path: info.outputPath("intersection-1920-dark.png"), animations: "disabled" });
    expect(mutations).toEqual([]);
});
