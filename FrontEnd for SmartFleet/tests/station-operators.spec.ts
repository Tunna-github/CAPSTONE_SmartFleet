import { test, expect, type Page } from "@playwright/test";

async function setup(page: Page, owner: "pickup" | "delivery" | "other-map", state: { stage: string; pickup: boolean }, includePermissions = true) {
    const user = { userId: owner === "pickup" ? 1 : owner === "delivery" ? 2 : 3,
        username: owner, fullName: owner, roles: ["Warehouse Operator"] };
    await page.addInitScript(user => {
        localStorage.setItem("smartfleet_access_token", "test-only"); localStorage.setItem("smartfleet_user", JSON.stringify(user));
    }, user);
    const mine = { stationId: owner === "pickup" ? 21 : owner === "delivery" ? 15 : 8, userId: user.userId,
        username: owner, fullName: owner, userActive: true, canPickup: true, canDelivery: true, isActive: true, revision: 1,
        warehouseId: owner === "other-map" ? 1 : 2, warehouseName: owner === "other-map" ? "Map 2" : "Map 1",
        stationName: owner === "delivery" ? "Delivery station" : "Pickup station", stationCode: owner, stationType: "TRANSFER",
        stationActive: true, arucoId: owner === "delivery" ? 7 : 6 };
    await page.route("https://localhost:7166/**", async route => {
        const req = route.request(), path = new URL(req.url()).pathname;
        if (path.endsWith("/users/me")) return route.fulfill({ json: user });
        if (path === "/api/v1/operator-stations/me") return route.fulfill({ json: [mine] });
        if (path === "/api/v1/missions") return route.fulfill({ json: [{
            warehouseId: 2, pickupStationId: 21, deliveryStationId: 15,
            ...(includePermissions ? { canVerifyPickup: owner === "pickup", canVerifyDelivery: owner === "delivery" } : {}),
            missionId: 101, assignmentId: 50, taskId: 26, robotCode: "R03", mapRevision: 5, missionStatus: state.stage,
            assignmentStatus: "ACTIVE", pickupArUcoId: 6, deliveryArUcoId: 7, pickupVerified: state.pickup, deliveryVerified: false,
            packageRequired: false, pickupVerificationCode: "WH1:QR6", deliveryVerificationCode: "WH1:QR7", maxQrAttempts: 3,
            pickupQrAttempts: 0, deliveryQrAttempts: 0, held: false, stationPresenceFresh: true, attempts: [], verifications: [],
            nextWaypointIndex: 1, lastReachedArUcoId: 6, waypoints: [] }] });
        if (path.endsWith("/verifications")) {
            const body = req.postDataJSON();
            if (body.stage === "PICKUP" && owner !== "pickup" || body.stage === "DELIVERY" && owner !== "delivery")
                return route.fulfill({ status: 403, json: { message: "Not your station" } });
            state.pickup = true; state.stage = "NAVIGATING_TO_DELIVERY";
            return route.fulfill({ json: { accepted: true } });
        }
        return route.fulfill({ json: path.includes("negotiate") ? {} : [] });
    });
    await page.goto("/dashboard/my-stations", { waitUntil: "domcontentloaded" });
}

test("Separate browsers see one mission but only their station can confirm, including same QR on another map", async ({ browser }) => {
    const a = await browser.newContext(), b = await browser.newContext(), c = await browser.newContext();
    try {
        const state = { stage: "AT_PICKUP", pickup: false };
        const pickup = await a.newPage(), delivery = await b.newPage(), other = await c.newPage();
        await Promise.all([setup(pickup,"pickup",state), setup(delivery,"delivery",state), setup(other,"other-map",state)]);
        const form = pickup.getByRole("form", { name: "PICKUP verification" });
        await expect(form).toBeVisible();
        await expect(delivery.getByRole("form")).toHaveCount(0);
        await expect(other.getByText("No active robot mission for this station.")).toBeVisible();
        await form.getByLabel("Station QR payload").fill("QR6"); await form.getByRole("checkbox").check();
        await form.getByRole("button", { name: "Confirm pickup" }).click();
        await expect(pickup.getByText("NAVIGATING_TO_DELIVERY", { exact: false })).toBeVisible();
        await expect(delivery.getByText("NAVIGATING_TO_DELIVERY", { exact: false })).toBeVisible();
        state.stage = "AT_DELIVERY";
        await expect(delivery.getByRole("form", { name: "DELIVERY verification" })).toBeVisible();
        await expect(pickup.getByRole("form")).toHaveCount(0);
        await expect(other.getByRole("form")).toHaveCount(0);
    } finally { await Promise.all([a.close(),b.close(),c.close()]); }
});

test("Missing authorization flags fail closed even for an Operator", async ({ page }) => {
    const state = { stage: "AT_PICKUP", pickup: false }; await setup(page,"pickup",state,false);
    await expect(page.getByText("Only the Operator assigned to this station can confirm.", { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "Confirm pickup" })).toHaveCount(0);
});

test("Admin selects either map and assigns the exact StationId with a revision and reason", async ({ page }) => {
    const user = { userId: 9, fullName: "Admin", roles: ["Administrator"] };
    await page.addInitScript(user => {
        localStorage.setItem("smartfleet_access_token", "test-only"); localStorage.setItem("smartfleet_user", JSON.stringify(user));
    }, user);
    const users = [user, { userId: 1, username: "map1-op", fullName: "Map 1 operator", roles: ["Warehouse Operator"], isActive: true },
        { userId: 2, username: "map2-op", fullName: "Map 2 operator", roles: ["Warehouse Operator"], isActive: true }];
    const assignments = [{ stationId: 21, userId: 1, username: "map1-op", canPickup: true, canDelivery: true, isActive: true, revision: 3 },
        { stationId: 8, userId: 2, username: "map2-op", canPickup: true, canDelivery: true, isActive: true, revision: 4 }];
    const writes: any[] = [];
    await page.route("https://localhost:7166/**", async route => {
        const req = route.request(), path = new URL(req.url()).pathname;
        if (path.endsWith("/users/me")) return route.fulfill({ json: user });
        if (path === "/api/v1/users") return route.fulfill({ json: users });
        if (path === "/api/v1/warehouse-catalog") return route.fulfill({ json: { navigationWarehouseId: 2, zones: [],
            warehouses: [{ warehouseId: 2, name: "Warehouse 1 (Map 1)" }, { warehouseId: 1, name: "Current Warehouse (Map 2)" }],
            stations: [21, 8].map((id, i) => ({ stationId: id, warehouseId: i ? 1 : 2, code: `S${id}`, name: `Station ${id}`,
                type: "TRANSFER", arucoId: 6, isActive: true })) } });
        if (path === "/api/v1/operator-stations") return route.fulfill({ json: assignments });
        if (path.startsWith("/api/v1/operator-stations/") && req.method() === "PUT") {
            writes.push({ path, ...req.postDataJSON() }); return route.fulfill({ json: { message: "Saved" } });
        }
        return route.fulfill({ json: path.includes("negotiate") ? {} : [] });
    });
    await page.goto("/admin/station-operators", { waitUntil: "domcontentloaded" });
    await expect(page.getByText("S21 · map1-op", { exact: true })).toBeVisible();
    await page.getByLabel("Warehouse", { exact: true }).selectOption("1");
    const card = page.getByRole("article", { name: "Operator for S8" });
    await expect(card.getByText("S8 · map2-op", { exact: true })).toBeVisible();
    await expect(page.getByRole("article", { name: "Operator for S21" })).toHaveCount(0);
    await card.getByLabel("Responsible Operator").selectOption("1");
    await expect(card.getByRole("button", { name: "Save responsibility" })).toBeDisabled();
    await card.getByLabel("Reason").fill("Operator covering this station for the next shift.");
    await card.getByRole("button", { name: "Save responsibility" }).click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject({ path: "/api/v1/operator-stations/8", userId: 1, expectedRevision: 4, canPickup: true, canDelivery: true });
});
