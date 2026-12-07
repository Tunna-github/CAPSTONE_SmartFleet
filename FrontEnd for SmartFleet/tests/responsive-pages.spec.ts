import { test, expect } from "@playwright/test";

const screens = [
    { role: "Warehouse Operator", paths: ["/dashboard", "/dashboard/tasks", "/dashboard/my-stations", "/simulation", "/dashboard/robots", "/dashboard/navigation", "/dashboard/qr-missions", "/dashboard/analytics", "/profile"] },
    { role: "Administrator", paths: ["/admin", "/admin/users", "/admin/robots", "/admin/maps", "/admin/station-operators", "/admin/navigation", "/admin/analytics", "/simulation", "/warehouse-stations"] },
    { role: "Maintenance Technician", paths: ["/dashboard/maintenance", "/warehouse-stations", "/simulation", "/missions/1"] },
];

for (const { role, paths } of screens) {
    test(role + " pages fit a narrow viewport and keep overflow in local controls", async ({ page }) => {
        test.setTimeout(60000);
        await page.setViewportSize({ width: 320, height: 768 });
        const user = { userId: 1, username: "operator", fullName: "Mobile test", roles: [role] };
        await page.addInitScript(value => {
            localStorage.setItem("smartfleet_access_token", "test");
            localStorage.setItem("smartfleet_user", JSON.stringify(value));
        }, user);
        await page.route("https://localhost:7166/**", route => {
            const path = new URL(route.request().url()).pathname;
            if (path.startsWith("/hubs/")) return route.fulfill({ status: 503 });
            if (path === "/api/v1/missions/1") return route.fulfill({ status: 404, json: { message: "Mission not found." } });
            if (path.endsWith("/users/me")) return route.fulfill({ json: user });
            if (path.endsWith("/notifications/inbox")) return route.fulfill({ json: { items: [], unreadCount: 0 } });
            if (path.endsWith("/warehouse-catalog")) return route.fulfill({ json: { warehouses: [], zones: [], stations: [], robots: [] } });
            if (path.endsWith("/robot-registry")) return route.fulfill({ json: { warehouses: [], robots: [] } });
            if (path.endsWith("/positions")) return route.fulfill({ json: {} });
            if (path.includes("/analytics") || path.endsWith("/map")) return route.fulfill({ status: 503 });
            if (path.endsWith("/robots")) return route.fulfill({ json: [{ robotId: 1, robotCode: "R01", model: "Warehouse ground vehicle", batteryPercent: 83,
                connectionStatus: "ONLINE", operationalStatus: "AVAILABLE", openIncidents: [{ incidentId: 1, incidentType: "MISSION_STALLED", description: "Checkpoint confirmation timed out while the robot had permission to move." }] }] });
            return route.fulfill({ json: [] });
        });
        const pageErrors: string[] = [];
        page.on("pageerror", error => pageErrors.push(error.message));
        for (const path of paths) {
            await page.goto(path);
            await expect(page).toHaveURL(new RegExp(path + "$"));
            await expect(page.getByRole("heading", { level: 1 }), path).toBeVisible();
            const overflows = await page.locator(".sf-app-shell > div.relative").evaluate(shell =>
                [...shell.children].flatMap(slot => [...slot.children]).filter(el => (el as HTMLElement).offsetWidth > 0)
                    .map(el => Math.round(el.scrollWidth - el.clientWidth)));
            expect(overflows.length, path).toBeGreaterThan(0);
            expect(Math.max(...overflows), path).toBeLessThanOrEqual(2);
        }
        expect(pageErrors).toEqual([]);
    });
}
