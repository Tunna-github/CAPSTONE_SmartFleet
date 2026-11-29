import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Opt-in read-only smoke test on the deployed localhost app. Login creates user
// sessions, but this test never confirms goods, assigns tasks or publishes MQTT.
test("@live all station accounts log in with isolated permissions and four browsers share realtime", async ({ browser, request }, info) => {
    test.skip(process.env.SMARTFLEET_LIVE_OPERATOR_TEST !== "1", "Requires explicit localhost deployment and private credentials outside Git");
    test.setTimeout(180000);
    const folder = process.env.SMARTFLEET_OPERATOR_ACCOUNT_DIR!;
    if (!folder) throw new Error("Set SMARTFLEET_OPERATOR_ACCOUNT_DIR to the private credential directory");
    const accounts = [2, 1].flatMap(id => JSON.parse(readFileSync(join(folder, `new-credentials-warehouse-${id}.json`), "utf8")).created
        .map((a: any) => ({ ...a, warehouseId: id })));
    expect(accounts).toHaveLength(17);
    const sessions: any[] = [];
    for (const account of accounts) {
        const res = await request.post("http://localhost:8080/api/v1/auth/login", { data: { usernameOrEmail: account.username, password: account.password } });
        expect(res.status(), `Login ${account.username}`).toBe(200);
        const session = await res.json(); const headers = { Authorization: `Bearer ${session.accessToken}` };
        const mine = await request.get("http://localhost:8080/api/v1/operator-stations/me", { headers });
        expect(mine.status()).toBe(200); const rows = await mine.json();
        expect(rows).toHaveLength(1); expect(rows[0].stationId).toBe(account.stationId); expect(rows[0].warehouseId).toBe(account.warehouseId);
        const missions = await request.get("http://localhost:8080/api/v1/missions", { headers }); expect(missions.status()).toBe(200);
        for (const m of await missions.json()) {
            if (m.canVerifyPickup) expect([m.warehouseId, m.pickupStationId]).toEqual([account.warehouseId, account.stationId]);
            if (m.canVerifyDelivery) expect([m.warehouseId, m.deliveryStationId]).toEqual([account.warehouseId, account.stationId]);
        }
        expect((await request.get("http://localhost:8080/api/v1/operator-stations", { headers })).status()).toBe(403);
        sessions.push({ account, session });
    }
    const contexts = [];
    try {
        for (const warehouse of [2, 1]) for (const qr of [6, 7]) {
            const data = sessions.find(s => s.account.warehouseId === warehouse && s.account.arucoId === qr)!;
            const context = await browser.newContext(); contexts.push(context);
            await context.addInitScript(session => {
                localStorage.setItem("smartfleet_access_token", session.accessToken);
                localStorage.setItem("smartfleet_user", JSON.stringify(session.user));
            }, data.session);
            const page = await context.newPage();
            await page.goto("http://localhost:8080/dashboard/my-stations", { waitUntil: "domcontentloaded" });
            await expect(page.getByRole("heading", { name: "My stations · Trạm của tôi" })).toBeVisible();
            await expect(page.getByText(data.account.username, { exact: false }).first()).toBeVisible();
            await expect(page.getByText("Realtime: CONNECTED", { exact: false })).toBeVisible({ timeout: 30000 });
            await expect(page.getByText("transfer(s) waiting for your confirmation", { exact: false })).toBeVisible({ timeout: 30000 });
            await page.screenshot({ path: info.outputPath(`warehouse-${warehouse}-qr-${qr}.png`), fullPage: true });
        }
        const fleetSnapshots = await Promise.all(contexts.map(async context => {
            const page = context.pages()[0];
            return page.evaluate(async () => {
                const r = await fetch("/api/v1/robots", { headers: { Authorization: `Bearer ${localStorage.getItem("smartfleet_access_token")}` } });
                if (!r.ok) throw new Error(`Fleet snapshot ${r.status}`);
                return (await r.json()).map((r: any) => ({ code: r.robotCode, warehouse: r.warehouseId, active: r.hasActiveAssignment })).sort((a: any,b: any) => a.code.localeCompare(b.code));
            });
        }));
        for (const snapshot of fleetSnapshots) expect(snapshot).toEqual(fleetSnapshots[0]);
    } finally { await Promise.all(contexts.map(c => c.close())); }
});
