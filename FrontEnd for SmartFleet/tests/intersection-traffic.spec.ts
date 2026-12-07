import { expect, test } from "@playwright/test";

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
        if (path.endsWith("/warehouse-catalog")) return route.fulfill({ json: { warehouses: [], zones: [], stations: [] } });
        if (path.endsWith("/notifications/inbox")) return route.fulfill({ json: { items: [], unreadCount: 0 } });
        if (path.startsWith("/hubs/")) return route.fulfill({ status: 503 });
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
    await expect(map.locator("[data-traffic-lane]")).toHaveCount(4);
    await expect(map.locator('[data-traffic-direction="QR34 → QR11"]')).toHaveCount(0);
    await expect(map.locator('[data-approach="true"]')).toHaveCount(2);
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
    const cycle = rotation.getByRole("listitem");
    await expect(cycle).toHaveCount(3);
    await expect(cycle.nth(0)).toContainText("ID 19");
    await expect(cycle.nth(1)).toContainText("ID 52");
    await expect(cycle.nth(2)).toContainText("ID 7");
    await expect(rotation.getByText(/next robot/i)).toHaveCount(0);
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
