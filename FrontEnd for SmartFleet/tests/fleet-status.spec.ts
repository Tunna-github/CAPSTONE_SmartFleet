import { expect, test, type Page } from "@playwright/test";
import type { RobotInfo } from "../src/api/modules/robots";

async function setup(page: Page) {
    const user = { userId: 1, fullName: "Fleet Administrator", roles: ["Administrator"] };
    const robots: RobotInfo[] = Array.from({ length: 10 }, (_, index) => ({
        robotId: index + 1,
        robotCode: `R${String(index + 1).padStart(2, "0")}`,
        model: index === 0 ? "JetRacer" : "TurtleBot3",
        connectionStatus: index % 2 === 0 ? "ONLINE" : "OFFLINE",
        operationalStatus: index === 1 ? "BUSY" : "AVAILABLE",
        isActive: true,
        hasActiveAssignment: index === 1,
        hasActiveMaintenance: false,
        batteryPercent: index === 0 ? 84.7 : null,
        openIncidents: [],
    }));
    robots[0].openIncidents.push({ incidentId: 17, robotId: 1, incidentType: "OBSTACLE", severity: "HIGH",
        description: "Obstacle reported in lane 4.", createdAt: "2026-11-30T10:00:00Z" });
    const state = { failure: false, writes: [] as unknown[] };
    await page.addInitScript(user => {
        localStorage.setItem("smartfleet_access_token", "test-only");
        localStorage.setItem("smartfleet_user", JSON.stringify(user));
        localStorage.setItem("smartfleet-theme", "dark");
    }, user);
    await page.route("https://localhost:7166/**", async route => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (path.endsWith("/users/me")) return route.fulfill({ json: user });
        if (path === "/api/v1/notifications/inbox") return route.fulfill({ json: { items: [], unreadCount: 0 } });
        if (path === "/api/v1/robots") return state.failure
            ? route.fulfill({ status: 503, json: { message: "Fleet could not be refreshed." } })
            : route.fulfill({ json: robots });
        if (path === "/api/v1/robots/1/operational-status" && request.method() === "PATCH") {
            const body = request.postDataJSON();
            state.writes.push(body);
            robots[0].operationalStatus = body.operationalStatus;
            return route.fulfill({ json: {} });
        }
        if (path === "/api/v1/robots/1/incidents/17/resolve" && request.method() === "POST") {
            state.writes.push(request.postDataJSON());
            robots[0].openIncidents = [];
            return route.fulfill({ json: {} });
        }
        if (path.startsWith("/hubs")) return route.fulfill({ status: 503, json: {} });
        return route.fulfill({ json: [] });
    });
    return state;
}

test("Admin can find robots and perform maintenance actions in the robot details", async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 950 });
    const state = await setup(page);
    await page.goto("/dashboard/robots");
    const roster = page.getByRole("region", { name: "Robots", exact: true });
    await expect(roster.getByText("1–8 of 10 robots", { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("fleet-status-desktop.png") });
    await roster.getByRole("button", { name: "Next" }).click();
    await expect(roster.getByText("9–10 of 10 robots", { exact: true })).toBeVisible();
    await roster.getByRole("searchbox").fill("JetRacer");
    await expect(roster.getByText("1 robot", { exact: true })).toBeVisible();
    await roster.getByLabel("Filter fleet").selectOption("incidents");
    await roster.getByRole("button", { name: "View R01 details" }).click();

    const details = page.getByRole("dialog", { name: "R01", exact: true });
    await expect(details.getByText("Obstacle reported in lane 4.")).toBeVisible();
    const incident = details.getByRole("form", { name: "Resolve incident #17" });
    await expect(incident.getByRole("button")).toBeDisabled();
    await incident.getByLabel("Resolution note").fill("Lane cleared and robot inspected.");
    await incident.getByRole("button", { name: "Resolve incident" }).click();
    await expect(details.getByText("Incident #17 was resolved.")).toBeVisible();
    const status = details.getByRole("form", { name: "Change operating status" });
    await status.getByLabel("Action").selectOption("MAINTENANCE");
    await status.getByLabel("Reason").fill("Inspect the motor mounting.");
    await status.getByRole("button", { name: "Start repair" }).click();
    await expect(details.getByText("Operating status updated for R01.")).toBeVisible();
    expect(state.writes).toEqual([
        { resolutionNote: "Lane cleared and robot inspected." },
        { operationalStatus: "MAINTENANCE", reason: "Inspect the motor mounting." },
    ]);
    await details.getByRole("button", { name: "Close" }).click();
    await expect(roster.getByText("No robots match these filters.")).toBeVisible();
    await roster.getByRole("searchbox").fill("");
    await roster.getByLabel("Filter fleet").selectOption("all");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Collapse navigation" }).click();
    await expect.poll(() => page.locator(".admin-fleet").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await page.getByRole("button", { name: "Switch to Light", exact: true }).click();
    await roster.getByRole("button", { name: "View R02 details" }).click();
    const busy = page.getByRole("dialog", { name: "R02", exact: true });
    await expect(busy.getByText(/has work in progress/)).toBeVisible();
    await expect(busy.getByRole("form", { name: "Change operating status" })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("fleet-status-mobile.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(busy).toBeHidden();
});

test("Fleet load failure is distinct from an empty fleet and retry recovers", async ({ page }) => {
    const state = await setup(page);
    state.failure = true;
    await page.goto("/dashboard/robots");
    await expect(page.getByText("Fleet data is unavailable.", { exact: true })).toBeVisible();
    await expect(page.getByText("No registered robots.", { exact: true })).toHaveCount(0);
    state.failure = false;
    const refresh = page.getByRole("button", { name: "Refresh fleet", exact: true });
    await refresh.click();
    await expect(page.getByRole("button", { name: "View R01 details" })).toBeVisible();
    state.failure = true;
    await refresh.click();
    await expect(page.getByRole("alert")).toContainText("Showing the last fleet snapshot.");
    await expect(page.getByRole("button", { name: "View R01 details" })).toBeVisible();
});
