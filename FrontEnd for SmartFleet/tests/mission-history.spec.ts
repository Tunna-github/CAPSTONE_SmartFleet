import { expect, test } from "@playwright/test";

test("Mission history filters the server snapshot and preserves route order and audit evidence", async ({ page }, info) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    const user = { userId: 7, fullName: "History Operator", roles: ["Warehouse Operator"] };
    await page.addInitScript(u => {
        localStorage.setItem("smartfleet_access_token", "test-only");
        localStorage.setItem("smartfleet_user", JSON.stringify(u));
        localStorage.setItem("smartfleet-theme", "light");
    }, user);
    const failure = {
        missionId: 121, taskId: 45, robotCode: "R03", mapRevision: 6, assignmentStatus: "ENDED", missionStatus: "FAILED",
        pickupArUcoId: 4, deliveryArUcoId: 7, pickupWaypointIndex: 1, nextWaypointIndex: 3, lastReachedArUcoId: 1,
        pickupVerified: true, deliveryVerified: false, packageRequired: true,
        waypoints: [{ arucoId: 1, stage: "TO_PICKUP" }, { arucoId: 4, stage: "PICKUP" },
            { arucoId: 1, stage: "TO_DELIVERY" }, { arucoId: 7, stage: "DELIVERY" }],
        failureReason: "Lost the delivery checkpoint",
        attempts: [{ id: 1, stage: "PICKUP", type: "QRCODE", accepted: false, result: "QR_OR_PACKAGE_MISMATCH",
            userId: 7, createdAt: "2026-12-07T02:01:00Z" }],
        verifications: [{ verificationStage: "PICKUP", verificationType: "MANUAL", verifiedBy: 7, isVerified: true,
            verifiedAt: "2026-12-07T02:02:00Z", note: "Barcode damaged; checked the package." }],
        statusHistory: [{ newStatus: "FAILED", reason: "Lost the delivery checkpoint", source: "ROBOT_AGENT", changedAt: "2026-12-07T02:08:00Z" },
            { newStatus: "NAVIGATING_TO_PICKUP", source: "ROBOT_AGENT", changedAt: "2026-12-07T02:00:00Z" }],
    };
    const finished = Array.from({ length: 10 }, (_, i) => ({
        ...failure, missionId: i + 100, taskId: i + 10, robotCode: "R01", missionStatus: "COMPLETED",
        failureReason: null, deliveryVerified: true,
        statusHistory: [{ newStatus: "NAVIGATING_TO_PICKUP", source: "ROBOT_AGENT", changedAt: "2026-12-06T02:00:00Z" },
            { newStatus: "COMPLETED", source: "ROBOT_AGENT", changedAt: "2026-12-06T02:04:10Z" }],
    }));
    const writes: string[] = [];
    await page.route("https://localhost:7166/**", route => {
        const request = route.request(), path = new URL(request.url()).pathname;
        if (request.method() === "POST" && path.startsWith("/api")) writes.push(path);
        const responses: Record<string, unknown> = {
            "/api/v1/users/me": user, "/api/v1/missions": [...finished, failure],
            "/api/v1/energy-planning/missions/121": { enabled: true, available: true,
                forecast: { originalEstimate: { expectedConsumptionPercent: 4.5 },
                    actual: { startPercent: 80, endPercent: 76, observedDropPercent: 4 } } },
            "/api/v1/warehouse-catalog": { warehouses: [], zones: [], stations: [] },
            "/api/v1/transport-tasks": [{ taskId: 45, taskTrackingCode: "TASK-45", dispatchMode: "MANUAL", packageCode: "BOX-45", taskStatus: "FAILED" }],
            "/api/v1/notifications/inbox": { items: [], unreadCount: 0 },
        };
        return route.fulfill({ json: responses[path] ?? [] });
    });
    await page.goto("/dashboard/qr-missions");
    const rows = page.getByRole("row");
    await expect(rows).toHaveCount(11);
    await expect(rows.nth(1)).toContainText("M121");
    await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect(rows).toHaveCount(2);
    await page.getByLabel("From").fill("2026-12-07");
    await page.getByRole("combobox", { name: "Status", exact: true }).selectOption("FAILED");
    await page.getByRole("searchbox").fill("BOX-45");
    await expect(rows).toHaveCount(2);
    await expect(rows.last()).toContainText("MANUAL");
    await page.screenshot({ path: info.outputPath("mission-history-light.png"), animations: "disabled" });
    await page.getByRole("button", { name: "View details for mission M121" }).click();
    const details = page.getByRole("dialog");
    const route = details.getByRole("region", { name: "Recorded route" }).getByRole("listitem");
    await expect(route).toHaveCount(4);
    await expect(route.nth(0)).toContainText("QR1");
    await expect(route.nth(2)).toContainText("QR1");
    await expect(route.nth(2)).toContainText("Last confirmed");
    await expect(route.nth(3)).toContainText("Pending");
    await expect(details.getByRole("region", { name: "Mission overview" })).toContainText("Lost the delivery checkpoint");
    await expect(details.getByLabel("Planned and observed mission energy")).toContainText("Planned consumption 4.5 pp");
    await expect(details.getByLabel("Planned and observed mission energy")).toContainText("Observed battery drop 4.0 pp");
    await expect(details.getByRole("region", { name: "Execution timeline" }).getByRole("listitem").first()).toContainText("Navigating to pickup");
    await expect(details.getByRole("region", { name: "Verification and audit" })).toContainText("Barcode damaged");
    await expect(details.getByRole("region", { name: "Verification and audit" })).toContainText("Qr or package mismatch");
    await expect(details.getByRole("form")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(details).toHaveCount(0);
    await page.getByRole("button", { name: "Switch to Dark" }).click();
    await page.getByRole("button", { name: "View details for mission M121" }).click();
    await page.screenshot({ path: info.outputPath("mission-detail-dark.png"), animations: "disabled" });
    expect(writes).toEqual([]);
});
