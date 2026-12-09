import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";

async function setup(page: Page, role = "Warehouse Operator", beforeNavigate?: () => Promise<void>) {
    const user = { userId: 1, fullName: role, roles: [role] };
    await page.addInitScript(user => {
        localStorage.setItem("smartfleet_access_token", "test-only");
        localStorage.setItem("smartfleet_user", JSON.stringify(user));
        localStorage.setItem("smartfleet-theme", "dark");
    }, user);
    const mission = { missionId: 101, taskId: 5, robotCode: "R01", missionStatus: "AT_PICKUP", assignmentStatus: "ACTIVE",
        pickupArUcoId: 2, deliveryArUcoId: 7, lastReachedArUcoId: 2, nextWaypointIndex: 2, mapRevision: 5,
        pickupVerified: false, deliveryVerified: false, packageRequired: true, pickupVerificationCode: "P1", deliveryVerificationCode: "D1", maxQrAttempts: 3,
        pickupQrAttempts: 0, deliveryQrAttempts: 0, held: false, stationPresenceFresh: true, canVerifyPickup: true, canVerifyDelivery: true, attempts: [], verifications: [],
        waypoints: [0, 2, 7].map((arucoId, i) => ({ arucoId, row: 2, col: i + 2, stage: i === 1 ? "PICKUP" : "DELIVERY" })) };
    const inbox: { notificationId: number; isRead: boolean; title: string; message: string; severity: string; createdAt: string; relatedMissionId?: number }[] = [];
    const state = { inbox, failRead: false, failScene: false, failFleet: false, loseResponse: false, sessionRequests: 0, posts: [] as any[] };
    const robots = ["R01", "R02"].map((robotCode, i) => ({ robotId: i + 1, robotCode, model: i ? "JetRacer" : "TurtleBot3",
        batteryPercent: 85, operationalStatus: i ? "AVAILABLE" : "BUSY", connectionStatus: "ONLINE", openIncidents: [] }));
    const missions = [mission];
    await page.route("https://localhost:7166/**", async route => {
        const req = route.request(), path = new URL(req.url()).pathname;
        if (path.endsWith("/users/me")) return route.fulfill({ json: user });
        if (path === "/api/v1/notifications/inbox") return route.fulfill({ json: { items: inbox, unreadCount: inbox.length } });
        if (path === "/api/v1/simulation") return route.fulfill({ status: state.failScene ? 503 : 200, json: { enabled: true, mapCompatible: true, streamReady: true } });
        if (path.endsWith("/simulation/session")) { state.sessionRequests++; return route.fulfill({ json: { viewerPath: "/simulation-viewer.html" } }); }
        if (path === "/api/v1/missions/101") return route.fulfill({ json: mission });
        if (path === "/api/v1/missions") return route.fulfill({ status: state.failRead ? 503 : 200, json: state.failRead ? { message: "Mission state unavailable" } : missions });
        if (path.endsWith("/verifications")) {
            const body = req.postDataJSON(); state.posts.push(body);
            if (state.loseResponse) return route.abort("failed");
            if (mission.packageRequired && body.scannedPackageCode !== "BOX-1") {
                mission.pickupQrAttempts++;
                return route.fulfill({ status: 422, json: { result: "PACKAGE_CODE_MISMATCH" } });
            }
            if (body.stage === "PICKUP") { mission.pickupVerified = true; mission.missionStatus = "NAVIGATING_TO_DELIVERY"; }
            else { mission.deliveryVerified = true; mission.missionStatus = "COMPLETED"; mission.assignmentStatus = "COMPLETED"; }
            return route.fulfill({ json: { accepted: true } });
        }
        if (path === "/api/v1/warehouse-catalog") return route.fulfill({ json: { warehouses: [], zones: [], stations: [
            { stationId: 1, code: "P1", name: "Transfer point QR2", qrCodePayload: "QR2", type: "TRANSFER", arucoId: 2 },
            { stationId: 2, code: "D1", name: "Transfer point QR7", qrCodePayload: "QR7", type: "TRANSFER", arucoId: 7 } ] } });
        if (path.endsWith("/navigation/map")) return route.fulfill({ json: { revision: 5, rows: 18, columns: 28,
            cells: Array.from({ length: 18 }, (_, row) => Array.from({ length: 28 }, (_, col) => {
                const point = mission.waypoints.find(w => w.row === row && w.col === col);
                return point ? { type: "qr", arucoId: point.arucoId, label: `QR${point.arucoId}` } : { type: "floor" };
            })), links: [] } });
        if (path === "/api/v1/robots") return route.fulfill({ status: state.failFleet ? 503 : 200, json: robots });
        return route.fulfill({ json: path.endsWith("/positions") ? { R01: 2 } : path.endsWith("/simulation/poses") ? { mapRevision: 5, poses: [], serverTimeUtc: new Date().toISOString() } : [] });
    });
    await page.route("**/simulation-viewer.html?*", route => route.fulfill({ contentType: "text/html", body: '<body style="background:#142b3b;color:white">Test world<canvas width="600" height="400"></canvas><script>parent.postMessage({type:"smartfleet-simulation-ready"},location.origin)</script>' }));
    await beforeNavigate?.();
    await page.goto("/simulation");
    return { mission, state, robots, missions };
}

test("Physical odometry animates each robot independently and returns to the camera checkpoint", async ({ page }) => {
    const sockets = new Set<WebSocketRoute>();
    let connections = 0;
    const { mission, missions } = await setup(page, "Warehouse Operator", async () => {
        await page.route("**/hubs/robots/negotiate?*", route => route.fulfill({ json: {
            negotiateVersion: 1, connectionId: "distance", connectionToken: "distance",
            availableTransports: [{ transport: "WebSockets", transferFormats: ["Text"] }],
        } }));
        await page.routeWebSocket(/wss:\/\/localhost:7166\/hubs\/robots\?/, socket => {
            socket.onClose(() => sockets.delete(socket));
            socket.onMessage(message => {
                if (typeof message === "string" && message.includes('"protocol"')) {
                    socket.send("{}\x1e"); sockets.add(socket); connections++;
                }
            });
        });
    });
    mission.missionStatus = "NAVIGATING_TO_DELIVERY";
    const second = { ...mission, missionId: 102, robotCode: "R02", nextWaypointIndex: 1, lastReachedArUcoId: 0 };
    missions.push(second);
    await page.getByRole("button", { name: "Fleet map 2D", exact: true }).click();
    await expect.poll(() => sockets.size).toBeGreaterThanOrEqual(2);
    const r1 = page.locator('g[data-robot-code="R01"]');
    const r2 = page.locator('g[data-robot-code="R02"]');
    const send = (code: string, missionId: number, sequence: number, distanceM: number, opts: {
        clear?: boolean; sessionId?: string; phase?: string; age?: number
    } = {}) => {
        const secondRobot = code === "R02";
        const segment = opts.clear ? null : { missionId, mapRevision: 5, waypointIndex: secondRobot ? 1 : 2,
            fromArUcoId: secondRobot ? 0 : 2, toArUcoId: secondRobot ? 2 : 7,
            distanceM, lengthM: .85, phase: opts.phase ?? "MOVING" };
        const stamp = new Date(Date.now() - (opts.age ?? 0)).toISOString();
        for (const socket of sockets) socket.send(JSON.stringify({ type: 1, target: "RobotTelemetryUpdated", arguments: [{
            robotCode: code, encoderDistanceM: 12, receivedAt: stamp,
            odometryTracking: { sessionId: opts.sessionId ?? code, sequence, capturedAtUtc: stamp, segment },
        }] }) + "\x1e");
    };
    await expect(async () => {
        send("R01", 101, 3, .425);
        send("R02", 102, 3, .17);
        await expect(r1.locator("title")).toContainText("Estimated progress 50%", { timeout: 600 });
        await expect(r2.locator("title")).toContainText("Estimated progress 20%", { timeout: 600 });
    }).toPass({ timeout: 6000 });
    await expect(r1).toHaveCSS("transition-duration", "0.85s");
    send("R01", 101, 4, .45, { phase: "HOLD" });
    await expect(r1).toHaveCSS("transition-duration", "0s");
    send("R01", 101, 2, .8);
    await expect(r1.locator("title")).toContainText("Estimated progress 53%");
    await expect(r2.locator("title")).toContainText("Estimated progress 20%");
    send("R01", 101, 5, .95);
    await expect(r1.locator("title")).toContainText("Awaiting checkpoint confirmation");
    await expect(r1.locator("title")).toContainText("Last confirmed QR2");
    const previousConnections = connections;
    await page.reload();
    await page.getByRole("button", { name: "Fleet map 2D", exact: true }).click();
    await expect.poll(() => connections).toBeGreaterThan(previousConnections + 1);
    let sequence = 5;
    await expect(async () => {
        send("R01", 101, ++sequence, .60);
        await expect(r1.locator("title")).toContainText("Estimated progress 71%", { timeout: 500 });
    }).toPass({ timeout: 6500 });
    const beforeReconnect = connections;
    for (const socket of [...sockets]) socket.close({ code: 1012, reason: "Reconnect test" });
    await expect.poll(() => connections).toBeGreaterThan(beforeReconnect);
    await expect(async () => {
        send("R01", 101, ++sequence, .62);
        await expect(r1.locator("title")).toContainText("Estimated progress 73%", { timeout: 500 });
    }).toPass({ timeout: 6500 });
    send("R01", 101, ++sequence, 0, { clear: true });
    await expect(r1.locator("title")).toContainText(/camera-confirmed|checkpoint/i);
    await expect(r1.locator("title")).not.toContainText("Odometry estimate");
});

test("3D iframe and unfinished handover survive view switches and internal navigation", async ({ page }) => {
    const { state } = await setup(page);
    await page.getByRole("button", { name: "Connect 3D", exact: true }).click();
    const iframe = page.locator('iframe[title="Live Webots 3D simulation"]');
    await expect(iframe).toBeVisible();
    await iframe.evaluate(el => (window as any).keptViewer = el);
    await page.getByLabel("Package code").fill("BOX-1");
    await page.getByRole("button", { name: "Fleet map 2D", exact: true }).click();
    await expect(iframe).toBeHidden();
    await expect(page.getByRole("form", { name: "PICKUP verification" })).toBeVisible();
    await page.getByRole("button", { name: "Transport tasks", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Transport Task Management" })).toBeVisible();
    await expect(iframe).toHaveCount(1);
    await page.getByRole("button", { name: "Live tracking & handover", exact: true }).click();
    await expect(page.getByLabel("Package code")).toHaveValue("BOX-1");
    await page.getByRole("button", { name: "Webots 3D", exact: true }).click();
    await expect(iframe).toBeVisible();
    expect(await iframe.evaluate(el => el === (window as any).keptViewer)).toBe(true);
    expect(state.sessionRequests).toBe(1);
    await expect(page.getByRole("link", { name: "Open tracking in new tab" })).toHaveAttribute("target", "_blank");
    await page.getByRole("button", { name: "Sign Out", exact: true }).click();
    await expect(iframe).toHaveCount(0);
});

test("Expired viewing session reconnects without losing an unfinished transfer or submitting it", async ({ page }) => {
    const { state } = await setup(page);
    await page.getByRole("button", { name: "Connect 3D", exact: true }).click();
    await expect(page.getByText("3D connected", { exact: true })).toBeVisible();
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await form.getByLabel("Package code").fill("BOX-1");
    await form.getByRole("checkbox").check();
    await page.frameLocator('iframe').locator('body').evaluate(() => {
        parent.postMessage({ type: "smartfleet-simulation-error", message: "Viewing session expired", recoverable: true }, location.origin);
    });
    await expect.poll(() => state.sessionRequests).toBe(2);
    await expect(page.getByText("3D connected", { exact: true })).toBeVisible();
    await expect(form.getByLabel("Package code")).toHaveValue("BOX-1");
    await expect(form.getByRole("checkbox")).toBeChecked();
    expect(state.posts).toHaveLength(0);
});

test("Repeated stream failures stop automatic reconnection after three retries", async ({ page }) => {
    const { state } = await setup(page);
    await page.route("**/simulation-viewer.html?*", route => route.fulfill({ contentType: "text/html", body:
        '<script>parent.postMessage({type:"smartfleet-simulation-error",message:"Connection lost",recoverable:true},location.origin)</script>' }));
    await page.getByRole("button", { name: "Connect 3D", exact: true }).click();
    await expect.poll(() => state.sessionRequests, { timeout: 15000 }).toBe(4);
    await expect(page.locator('iframe')).toHaveCount(0);
    await expect(page.getByRole("alert")).toContainText("Connection lost");
    await page.waitForTimeout(1500);
    expect(state.sessionRequests).toBe(4);
    expect(state.posts).toHaveLength(0);
});

test("Operator verifies pickup beside 2D and delivery beside 3D using one package code at both stops", async ({ page }, info) => {
    const { mission, state } = await setup(page);
    await page.getByRole("button", { name: "Fleet map 2D", exact: true }).click();
    expect(await page.getByLabel("Live robot status").evaluate(el => {
        const area = el.getBoundingClientRect();
        return [...el.querySelectorAll("button")].every(card => {
            const bounds = card.getBoundingClientRect();
            return bounds.top >= area.top && bounds.bottom <= area.bottom;
        });
    })).toBe(true);
    const panel = page.getByRole("complementary", { name: "Mission operations" });
    await expect(panel.getByText("QR2 → QR7", { exact: false })).toBeVisible();
    const form = page.getByRole("form", { name: "PICKUP verification" });
    const button = form.getByRole("button", { name: "Confirm pickup", exact: true });
    await expect(form.getByLabel("Station QR payload")).toHaveCount(0);
    await expect(form.getByLabel("Package code")).toBeEmpty();
    await expect(button).toBeDisabled();
    await form.getByLabel("Package code").fill("QR2");
    await expect(button).toBeDisabled(); await form.getByRole("checkbox").check(); await button.click();
    await expect(form.getByRole("alert")).toContainText("package code does not match");
    await form.getByLabel("Package code").fill("BOX-1");
    await page.screenshot({ path: info.outputPath("operations-2d-pickup.png"), fullPage: true });
    await button.click();
    await expect(form).toHaveCount(0); expect(state.posts[1].stage).toBe("PICKUP");
    mission.missionStatus = "AT_DELIVERY"; mission.nextWaypointIndex = 3;
    await page.getByRole("button", { name: "Webots 3D", exact: true }).click();
    await page.getByRole("button", { name: "Connect 3D", exact: true }).click();
    const delivery = page.getByRole("form", { name: "DELIVERY verification" });
    await delivery.getByLabel("Package code").fill("BOX-1");
    await delivery.getByRole("checkbox").check();
    await page.screenshot({ path: info.outputPath("operations-3d-delivery.png"), fullPage: true });
    await delivery.getByRole("button", { name: "Confirm delivery", exact: true }).click();
    await expect(delivery).toHaveCount(0); expect(state.posts[2]).toMatchObject({ stage: "DELIVERY", scannedQr: null, scannedPackageCode: "BOX-1", physicalTransferConfirmed: true });
});

for (const role of ["Administrator", "Maintenance Technician"]) test(`${role} tracks transfers without Operator controls`, async ({ page }) => {
    const { state } = await setup(page, role);
    await expect(page.getByText("Waiting for Warehouse Operator to verify pickup.")).toBeVisible();
    await expect(page.getByRole("form", { name: "PICKUP verification" })).toHaveCount(0);
    expect(state.posts).toHaveLength(0);
});

test("Admin starts with 2D tracking and can find a robot's handover from the fleet table", async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 960 });
    const { state, robots } = await setup(page, "Administrator");
    for (const i of [3, 4, 5, 6, 7, 8, 9, 10]) robots.push({ ...robots[1], robotId: i, robotCode: `R${String(i).padStart(2, "0")}` });
    await page.reload();
    await expect(page.getByRole("button", { name: "Fleet map 2D", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("[data-robot-code=R01]")).toBeVisible();
    const handover = page.getByRole("complementary", { name: "Mission operations" });
    await expect(handover.getByText("Transfer point QR2", { exact: true })).toBeVisible();
    await expect(handover.getByText("Awaiting confirmation", { exact: true })).toBeVisible();
    const fleet = page.getByRole("region", { name: "Fleet status", exact: true });
    await expect(fleet.getByRole("row")).toHaveCount(9);
    await fleet.getByRole("button", { name: "Next", exact: true }).click();
    await expect(fleet.getByText("9–10 of 10 robots")).toBeVisible();
    await fleet.getByRole("searchbox").fill("R02");
    await expect(fleet.getByText("1 robot", { exact: true })).toBeVisible();
    await fleet.getByRole("button", { name: /R02 JetRacer/ }).click();
    await expect(handover.getByText("R02 has no active mission")).toBeVisible();
    await fleet.getByRole("button", { name: "Clear selection" }).click();
    await fleet.getByRole("searchbox").fill("");
    await fleet.getByLabel("Filter by mission").selectOption("transfer");
    await expect(fleet.getByRole("row")).toHaveCount(2);
    await expect(fleet.getByText("Pickup pending")).toBeVisible();
    await page.locator(".tracking-page").evaluate(el => el.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath("tracking-admin-desktop.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Collapse navigation", exact: true }).click();
    await expect.poll(() => page.locator(".tracking-page").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await page.getByRole("button", { name: "Switch to Light", exact: true }).click();
    await expect(page.locator("html")).toHaveClass(/light/);
    await page.screenshot({ path: info.outputPath("tracking-admin-mobile.png"), animations: "disabled" });
    await page.getByRole("button", { name: "Webots 3D", exact: true }).click();
    await page.getByRole("button", { name: "Connect 3D", exact: true }).click();
    await expect(page.getByText("3D connected", { exact: true })).toBeVisible();
    expect(state.sessionRequests).toBe(1);
    expect(state.posts).toHaveLength(0);
});

test("Admin can load fleet status while the 3D status endpoint fails", async ({ page }) => {
    const { state } = await setup(page, "Administrator");
    state.failScene = true;
    await page.reload();
    await expect(page.getByRole("region", { name: "Fleet status", exact: true }).getByText("TurtleBot3")).toBeVisible();
    await page.getByRole("button", { name: "Webots 3D", exact: true }).click();
    await expect(page.getByRole("button", { name: "Connect 3D", exact: true })).toBeDisabled();
    await expect(page.getByText("3D availability could not be refreshed. Retrying automatically.")).toBeVisible();
});

test("Admin sees an unavailable robot list when the fleet request fails", async ({ page }) => {
    const { state } = await setup(page, "Administrator");
    state.failFleet = true;
    await page.reload();
    await expect(page.getByText("Robot list unavailable.", { exact: true })).toBeVisible();
    await expect(page.getByText("No registered robots.", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Awaiting confirmation", { exact: true })).toBeVisible();
});

test("SignalR connection changes leave the pending mission request running", async ({ page }) => {
    const negotiation = Promise.withResolvers<void>();
    const missionResponse = Promise.withResolvers<void>();
    const missionStarted = Promise.withResolvers<void>();
    const cancelled: string[] = [];
    page.on("requestfailed", request => {
        if (new URL(request.url()).pathname === "/api/v1/missions") cancelled.push(request.failure()?.errorText ?? "");
    });

    await setup(page, "Warehouse Operator", async () => {
        await page.route("**/hubs/robots/negotiate?*", async route => {
            await negotiation.promise;
            await route.fulfill({ status: 503, json: {} });
        });
        await page.route(url => url.pathname === "/api/v1/missions", async route => {
            missionStarted.resolve();
            await missionResponse.promise;
            await route.fallback();
        });
    });
    try {
        await missionStarted.promise;
        const disconnected = page.waitForEvent("console", {
            predicate: msg => msg.text().includes("SmartFleet SignalR unavailable; retrying"),
        });
        negotiation.resolve();
        await disconnected;
        await page.evaluate(() => new Promise<void>(resolve => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }));
        missionResponse.resolve();
        await expect(page.getByRole("form", { name: "PICKUP verification" })).toBeVisible();
        expect(cancelled).toEqual([]);
    } finally {
        negotiation.resolve();
        missionResponse.resolve();
    }
});

test("An arrival event refreshes the active workspace immediately through SignalR", async ({ page }) => {
    const sockets: WebSocketRoute[] = [];
    const connected = new Set<WebSocketRoute>();
    const { mission } = await setup(page, "Warehouse Operator", async () => {
        await page.route("**/hubs/robots/negotiate?*", route => route.fulfill({ json: {
            negotiateVersion: 1, connectionId: "demo", connectionToken: "demo",
            availableTransports: [{ transport: "WebSockets", transferFormats: ["Text"] }],
        } }));
        await page.routeWebSocket(/wss:\/\/localhost:7166\/hubs\/robots\?/, socket => {
            sockets.push(socket);
            socket.onMessage(message => {
                if (typeof message === "string" && message.includes('"protocol"')) {
                    socket.send("{}\x1e");
                    connected.add(socket);
                }
            });
        });
        await page.route(url => url.pathname === "/api/v1/missions", async route => {
            expect(route.request().url()).toContain("activeOnly=true");
            await route.fallback();
        });
    });
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await expect(form).toBeVisible();
    mission.missionStatus = "NAVIGATING_TO_PICKUP";
    const emit = (target: string) => {
        for (const socket of sockets.filter(value => connected.has(value)))
            socket.send(JSON.stringify({ type: 1, target, arguments: [{ missionId: 101 }] }) + "\x1e");
    };
    await expect.poll(() => connected.size).toBeGreaterThanOrEqual(2);
    emit("MissionUpdated");
    await expect(form).toHaveCount(0, { timeout: 1500 });
    mission.missionStatus = "AT_PICKUP";
    emit("MissionUpdated");
    await expect(form).toBeVisible({ timeout: 1500 });
});

test("An incoming robot fault appears as a dismissible popup linking to its exact mission", async ({ page }) => {
    const { state } = await setup(page);
    await expect(page.getByText("0 unread notifications")).toBeAttached();
    state.inbox.push({ notificationId: 1, isRead: false, severity: "ERROR", relatedMissionId: 101,
        title: "R01 · T005 · Checkpoint timeout", message: "Last confirmed ArUco QR2 · Next planned QR7.", createdAt: new Date().toISOString() });
    await expect(page.getByRole("alert").filter({ hasText: "R01 · T005 · Checkpoint timeout" })).toContainText("Last confirmed ArUco QR2");
    await page.getByRole("link", { name: "Open mission" }).click();
    await expect(page).toHaveURL(/\/missions\/101$/);
    await expect(page.getByRole("heading", { name: "Mission M101 · Task #5 · R01" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Dismiss alert" })).toHaveCount(0);
});

test("The 2D map distinguishes held corridors from the planned route and shows crossing permissions", async ({ page }) => {
    await setup(page);
    await page.route("**/api/v1/navigation/traffic", route => route.fulfill({ json: {
        mapRevision: 5,
        corridors: [{ robotCode: "R01", fromArUcoId: 0, toArUcoId: 2 }],
        intersections: [{ intersectionArUcoId: 2, activeRobotCode: "R01", activeRobotEntered: false,
            blockedPendingPhysicalClearance: false, waitingRobotCodes: ["R02"] }],
    } }));
    await page.getByRole("button", { name: "Fleet map 2D", exact: true }).click();
    const traffic = page.getByLabel("Traffic permissions and corridor holds");
    await expect(traffic.getByText("R01 holds QR0 → QR2")).toBeVisible();
    await expect(traffic).toContainText("R01 has permission to enter");
    await expect(traffic).toContainText("Waiting: R02");
    await expect(page.locator('svg line[aria-label="R01 holds QR0 → QR2"]')).toHaveCount(1);
    expect(await page.locator('svg polyline[stroke-dasharray="6 4"]').count()).toBeGreaterThan(0);
    await expect(page.locator('svg [data-robot-code="R01"][data-online="true"] .ops-robot-online')).toBeVisible();
});

test("Intersection Traffic retains grant, entry and exit after the crossing becomes empty", async ({ page }) => {
    await setup(page);
    const history = ["GRANT", "ENTER", "EXIT"].map((event, index) => ({
        grantId: "round-robin-demo", event, robotCode: "R06", checkpointArUcoId: [6, 1, 7][index],
        recordedAtUtc: "2026-12-04T03:00:0" + index + "Z",
    }));
    await page.route("**/api/v1/navigation/intersections", route => route.fulfill({ json: [{
        intersectionArUcoId: 1, activeRobotCode: null, activeRobotEntered: false,
        blockedPendingPhysicalClearance: false, lastServedRobotId: 6, history,
        approachingCount: 0, waitingCount: 0, insideCount: 0, waitingRobotCodes: [], approachingRobots: [],
    }] }));
    await page.goto("/dashboard/navigation");
    const passage = page.getByRole("table", { name: "Recorded intersection passages" });
    await expect(passage).toContainText("GRANT · R06");
    await expect(passage).toContainText("ENTER · R06");
    await expect(passage).toContainText("EXIT · R06");
    await expect(passage).toContainText("Exited toward QR7");
});

test("A confirmed checkpoint moves the map marker without waiting for the positions API", async ({ page }) => {
    const sockets = new Set<WebSocketRoute>();
    const { mission } = await setup(page, "Warehouse Operator", async () => {
        await page.route("**/hubs/robots/negotiate?*", route => route.fulfill({ json: {
            negotiateVersion: 1, connectionId: "camera", connectionToken: "camera",
            availableTransports: [{ transport: "WebSockets", transferFormats: ["Text"] }],
        } }));
        await page.routeWebSocket(/wss:\/\/localhost:7166\/hubs\/robots\?/, socket => {
            socket.onMessage(message => {
                if (typeof message === "string" && message.includes('"protocol"')) {
                    socket.send("{}\x1e");
                    sockets.add(socket);
                }
            });
        });
    });
    await page.getByRole("button", { name: "Fleet map 2D", exact: true }).click();
    await expect.poll(() => sockets.size).toBeGreaterThanOrEqual(2);
    const robot = page.locator('g[data-robot-code="R01"]');
    await expect(robot).toBeVisible();
    const markerX = () => robot.evaluate(el => (el as unknown as SVGGraphicsElement).transform.baseVal.getItem(0).matrix.e);
    const before = await markerX();
    const accepted = Date.now();
    const send = (arucoId: number | null, acceptedAt: number, mapRevision: number) => {
        for (const socket of sockets) socket.send(JSON.stringify({ type: 1, target: "RobotCheckpointUpdated",
            arguments: [{ robotCode: "R01", arucoId, mapRevision, acceptedAtUtc: new Date(acceptedAt).toISOString() }] }) + "\x1e");
    };
    send(7, accepted, mission.mapRevision);
    await expect.poll(markerX, { timeout: 1400 })
        .toBeGreaterThan(before);
    const moved = await markerX();
    send(0, accepted - 1, mission.mapRevision);
    send(0, accepted + 1, mission.mapRevision + 1);
    send(null, accepted + 2, mission.mapRevision);
    await expect(robot.locator("title")).toContainText("Last recorded checkpoint");
    expect(await markerX()).toBe(moved);
});

test("Holds, stale presence and lost mission reads lock confirmation; unknown robot does not show another robot's transfer", async ({ page }) => {
    const { mission, state } = await setup(page);
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await form.getByLabel("Package code").fill("BOX-1"); await form.getByRole("checkbox").check();
    const button = form.getByRole("button", { name: "Confirm pickup" });
    await expect(button).toBeEnabled(); mission.held = true;
    await expect(button).toBeDisabled(); mission.held = false; mission.stationPresenceFresh = false;
    await expect(page.getByText("Safety hold active.", { exact: false })).toHaveCount(0);
    await expect(button).toBeDisabled(); mission.stationPresenceFresh = true;
    await expect(button).toBeEnabled(); state.failRead = true;
    await expect(page.getByRole("alert")).toContainText("Mission state unavailable"); await expect(button).toBeDisabled();
    state.failRead = false; await expect(button).toBeEnabled();
    await page.getByLabel("Tracking robot", { exact: true }).selectOption("R02");
    await expect(form).toHaveCount(0); await expect(page.getByText("R02 has no active mission")).toBeVisible(); expect(state.posts).toHaveLength(0);
});

test("Lost package verification response retries the same transfer ID", async ({ page }) => {
    const { state } = await setup(page);
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await form.getByLabel("Package code").fill("BOX-1");
    await form.getByRole("checkbox").check();
    const button = form.getByRole("button", { name: "Confirm pickup" });
    state.loseResponse = true; await button.click(); await expect(form.getByRole("alert")).toBeVisible();
    await expect(button).toBeEnabled(); state.loseResponse = false; await button.click();
    await expect(form).toHaveCount(0); expect(state.posts).toHaveLength(2); expect(state.posts[1].requestId).toBe(state.posts[0].requestId);
});

test("Legacy pickup at QR7 uses a neutral point name and its saved D1 station label", async ({ page }) => {
    const { mission, state } = await setup(page);
    mission.packageRequired = false;
    mission.pickupArUcoId = 7; mission.deliveryArUcoId = 2; mission.pickupVerificationCode = "D1"; mission.deliveryVerificationCode = "P1";
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await expect(form.getByRole("heading", { name: "Confirm pickup · QR7", exact: true })).toBeVisible();
    await expect(form.getByText("Transfer point QR7", { exact: true })).toBeVisible();
    await expect(form.getByLabel("Station verification code")).toContainText("D1");
    await expect(form.getByLabel("Station verification code")).toContainText("saved station code");
    await expect(form.getByLabel("Station QR payload")).toBeEmpty();
    await expect(form.getByRole("button", { name: "Confirm pickup", exact: true })).toBeDisabled();
    await form.getByLabel("Station QR payload").fill("D1");
    await form.getByRole("checkbox").check(); await form.getByRole("button", { name: "Confirm pickup", exact: true }).click();
    await expect.poll(() => state.posts.length).toBe(1);
    expect(state.posts[0]).toMatchObject({ stage: "PICKUP", scannedQr: "D1", physicalTransferConfirmed: true });
});

test("Legacy mission displays its frozen QR7 label and never fills the scan automatically", async ({ page }) => {
    const { mission, state } = await setup(page);
    mission.packageRequired = false;
    mission.pickupArUcoId = 7; mission.deliveryArUcoId = 2;
    mission.pickupVerificationCode = "QR7"; mission.deliveryVerificationCode = "QR2";
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await expect(form.getByRole("heading", { name: "Confirm pickup · QR7", exact: true })).toBeVisible();
    await expect(form.getByLabel("Station verification code")).toContainText("QR7");
    await expect(form.getByLabel("Station verification code")).not.toContainText("D1");
    await expect(form.getByLabel("Station QR payload")).toBeEmpty();
    await form.getByLabel("Station QR payload").fill("QR7");
    const button = form.getByRole("button", { name: "Confirm pickup", exact: true });
    await expect(button).toBeDisabled(); await form.getByRole("checkbox").check(); await button.click();
    await expect.poll(() => state.posts.length).toBe(1); expect(state.posts[0].scannedQr).toBe("QR7");
});

test("Missing frozen verification code never falls back to the mutable station catalog", async ({ page }) => {
    const { mission, state } = await setup(page);
    Object.assign(mission, { packageRequired: false, pickupVerificationCode: null });
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await expect(form.getByRole("status")).toContainText("saved station code");
    await form.getByLabel("Station QR payload").fill("QR2");
    await form.getByRole("checkbox").check();
    await expect(form.getByRole("button", { name: "Confirm pickup", exact: true })).toBeDisabled();
    expect(state.posts).toHaveLength(0);
});

test("Tracking fits narrow screens and remains readable in both themes", async ({ page }, info) => {
    await page.setViewportSize({ width: 390, height: 844 }); await setup(page);
    await page.getByRole("button", { name: "Fleet map 2D", exact: true }).click();
    await expect(page.getByRole("form", { name: "PICKUP verification" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("operations-mobile-dark.png"), fullPage: true });
    await page.getByRole("button", { name: "Switch to Light", exact: true }).click();
    await expect(page.locator("html")).toHaveClass(/light/);
    await page.waitForTimeout(300); // Allow the theme color transition to finish before visual QA.
    await page.screenshot({ path: info.outputPath("operations-mobile-light.png"), fullPage: true });
    await page.getByRole("form", { name: "PICKUP verification" }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("operations-mobile-handover.png"), fullPage: true });
});
