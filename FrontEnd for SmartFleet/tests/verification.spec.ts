import { test, expect, type Page } from "@playwright/test";

const stationQrPng = "iVBORw0KGgoAAAANSUhEUgAAAJEAAACRAQAAAADro2eOAAAA1ElEQVR4nO3VMW7DMBAEwBVUsOQT7ifKxwSQgD5m/eSecCULIRuQjmE7aVJoncbXccrF7RH8NRVv+08LABOr8QIgiayQOyvSTlJla39W4x4wrUFvmyel9fyuIT5neqb1PYjV0s/dONFe0o/ibYriWLLMWNE+AmhL3jxpLGYHMDsvWE1k3Lwt+TAAxamxQK/L7A35eNiNU21MFLa+cNTY9U6OXs6ustFLGHceprJxXw7DxHumCgtYQ6YrrRcHuZrKbv/WZ96osu87OYpDjb3i7r6Nf7MvRgjEbE9gWPcAAAAASUVORK5CYII=";

async function setup(page: Page, role = "Warehouse Operator", open = true) {
    const user = { userId: 1, fullName: "Verification Tester", username: "test", email: "test@example.invalid", roles: [role] };
    await page.addInitScript(user => { localStorage.setItem("smartfleet_access_token", "test-only"); localStorage.setItem("smartfleet_user", JSON.stringify(user)); }, user);
    const mission = { missionId: 101, assignmentId: 102, taskId: 103, robotCode: "R01", mapRevision: 5,
        startArUcoId: 0, pickupArUcoId: 1, deliveryArUcoId: 2, pickupWaypointIndex: 1, nextWaypointIndex: 2,
        lastReachedArUcoId: 1, pickupReached: true, deliveryReached: false,
        missionStatus: "AT_PICKUP", assignmentStatus: "ACTIVE", pickupVerified: false, deliveryVerified: false,
        packageRequired: true, pickupVerificationCode: "P1", deliveryVerificationCode: "D1", maxQrAttempts: 3, pickupQrAttempts: 0, deliveryQrAttempts: 0,
        held: false, stationPresenceFresh: true, canVerifyPickup: true, canVerifyDelivery: true, attempts: [] as any[], verifications: [] as any[],
        waypoints: [0,1,2].map((arucoId,i) => ({ arucoId, row: 0, col: i, stage: i===1 ? "PICKUP" : i===2 ? "DELIVERY" : "TO_PICKUP" })) };
    const posts: any[] = [];
    await page.route("https://localhost:7166/**", async route => {
        const req = route.request(), path = new URL(req.url()).pathname;
        if (path.endsWith("/users/me")) return route.fulfill({ json: user });
        if (path === "/api/v1/missions") return route.fulfill({ json: [mission] });
        if (path.endsWith("/verifications") && req.method()==="POST") {
            const body = req.postDataJSON(); posts.push(body);
            if (body.type === "QRCODE" && body.scannedQr === "WRONG") {
                mission.pickupQrAttempts++; return route.fulfill({ status: 422, json: { accepted: false, result: "QR_OR_PACKAGE_MISMATCH" } });
            }
            mission.pickupVerified = true; mission.missionStatus = "NAVIGATING_TO_DELIVERY";
            return route.fulfill({ json: { accepted: true, result: "VERIFIED" } });
        }
        return route.fulfill({ json: path.endsWith("/positions") || path.endsWith("/localizations") ? {} : [] });
    });
    await page.goto(role === "Administrator" ? "/admin/qr-missions" : "/dashboard/qr-missions", { waitUntil: "domcontentloaded" });
    if (open) await openMission(page);
    return { mission, posts };
}

async function openMission(page: Page) {
    await page.getByRole("button", { name: "View details for mission M101" }).click();
}

test("Operator must confirm goods and scan station/package before pickup can continue", async ({ page }) => {
    const { posts } = await setup(page);
    const form = page.getByRole("form", { name: "PICKUP verification" });
    const button = form.getByRole("button", { name: "Confirm pickup" });
    await expect(button).toBeDisabled();
    await form.getByLabel("Station QR payload").fill("STATION:P1");
    await form.getByLabel("Package code").fill("BOX-1");
    await expect(button).toBeDisabled();
    await form.getByRole("checkbox").check(); await button.click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0].physicalTransferConfirmed).toBe(true);
    expect(posts[0].requestId).toMatch(/^[0-9a-f-]{36}$/);
    await expect(page.getByRole("dialog").getByText("Navigating to delivery", { exact: true })).toBeVisible();
});

test("Wrong QR leaves robot waiting; manual confirmation requires a reason", async ({ page }) => {
    const { posts } = await setup(page);
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await form.getByLabel("Station QR payload").fill("WRONG"); await form.getByLabel("Package code").fill("BOX-1");
    await form.getByRole("checkbox").check(); await form.getByRole("button", { name: "Confirm pickup" }).click();
    await expect(form.getByRole("alert")).toContainText("station QR or package does not match");
    await expect(page.getByRole("dialog").getByText("At pickup", { exact: true })).toBeVisible();
    await form.getByLabel("Verification method").selectOption("MANUAL");
    await expect(form.getByRole("button", { name: "Confirm pickup" })).toBeDisabled();
    await form.getByLabel("Manual verification reason").fill("Scanner damaged; goods checked physically.");
    await form.getByRole("button", { name: "Confirm pickup" }).click();
    await expect.poll(() => posts.length).toBe(2);
    expect(posts[1].type).toBe("MANUAL"); expect(posts[1].requestId).not.toBe(posts[0].requestId);
});

test("Admin can inspect persisted mission but cannot confirm the transfer", async ({ page }) => {
    await setup(page,"Administrator");
    await expect(page.getByText("Waiting for Warehouse Operator to verify pickup.", { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "Confirm pickup" })).toHaveCount(0);
});

test("Namespaced station clearly accepts a short QR without pre-filling physical confirmation", async ({page}) => {
    const {mission,posts}=await setup(page);
    mission.pickupArUcoId=6;mission.pickupVerificationCode="WH1:QR6";
    await page.reload({ waitUntil: "domcontentloaded" });
    await openMission(page);
    const form=page.getByRole("form",{name:"PICKUP verification"});
    await expect(form.getByLabel("Accepted station QR")).toContainText("QR6");
    await expect(form.getByLabel("Accepted station QR")).toContainText("WH1:QR6");
    const input=form.getByLabel("Station QR payload");
    await expect(input).toHaveValue("");await expect(input).toHaveAttribute("placeholder","QR6");
    await input.fill("QR6");await form.getByLabel("Package code").fill("BOX-1");
    await expect(form.getByRole("button",{name:"Confirm pickup"})).toBeDisabled();
    await form.getByRole("checkbox").check();await form.getByRole("button",{name:"Confirm pickup"}).click();
    await expect.poll(()=>posts.length).toBe(1);expect(posts[0].scannedQr).toBe("QR6");
});

test("Marker line demo with unknown heading keeps the mission and verification screen usable", async ({page}) => {
    await setup(page, "Warehouse Operator", false);
    await page.route("https://localhost:7166/api/v1/demo-routing/robots/positions",r=>r.fulfill({json:{R01:1}}));
    await page.route("https://localhost:7166/api/v1/demo-routing/robots/localizations",r=>r.fulfill({json:{
        R01:{arucoId:1,headingDeg:null,mapRevision:5,source:"ARUCO_LINE_DEMO"}
    }}));
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByText("Live checkpoint snapshot", { exact: true }).click();
    await expect(page.getByText("Camera checkpoint · heading not measured",{exact:false})).toBeVisible();
    await openMission(page);
    await expect(page.getByRole("form",{name:"PICKUP verification"})).toBeVisible();
    await expect(page.getByText("Heading 0.0°",{exact:false})).toHaveCount(0);
});

test("Station and package QR photos fill the correct fields and still require physical confirmation", async ({ page }) => {
    const { posts } = await setup(page);
    const form = page.getByRole("form", { name: "PICKUP verification" });
    const station = Buffer.from(stationQrPng, "base64");
    const box = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAJEAAACRAQAAAADro2eOAAAA1ElEQVR4nO3WsQ2DMBQE0EMUv/QIfxOyGBKWWAxv4hFcUqBcZBMlUtKk8CkN7nhyw3H/C/DrRFz2TysABh6wDYCJbCFTmWGJpMrqY5ndUoGLjWqr+Smt5seVX5n2tNqDmt9nNzpaO/UFPzve0c6ujcRwXhEZJiy0VJasMvg+lCXvtzKqjNH3KUQny0iVrdm2wFa4bCJ79gAIK0V27smVtoXDVXbOZcaE2Smytl+i2z0cWmvRvedSZEyMr53T21p+rc+zq6ztybHO5fsbdbZf/y0uo94eySLidqn1URkAAAAASUVORK5CYII=", "base64");
    await form.getByLabel("Scan station QR photo").setInputFiles({ name: "P1.png", mimeType: "image/png", buffer: station });
    await form.getByLabel("Scan package QR photo").setInputFiles({ name: "BOX-1.png", mimeType: "image/png", buffer: box });
    await expect(form.getByLabel("Station QR payload")).toHaveValue("P1");
    await expect(form.getByLabel("Package code")).toHaveValue("BOX-1");
    await expect(form.getByRole("button", { name: "Confirm pickup" })).toBeDisabled();
    expect(posts).toHaveLength(0);
    await form.getByRole("checkbox").check();
    await form.getByRole("button", { name: "Confirm pickup" }).click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ scannedQr: "P1", scannedPackageCode: "BOX-1" });
});

test("Live QR camera reads a frame and releases the camera after a successful scan", async ({ page }) => {
    await page.addInitScript(png => {
        const testWindow = window as Window & { stationCamera?: MediaStreamTrack };
        Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: async () => {
            const image = new Image();
            image.src = "data:image/png;base64," + png;
            await image.decode();
            const canvas = document.createElement("canvas");
            canvas.width = image.width;
            canvas.height = image.height;
            const context = canvas.getContext("2d")!;
            context.drawImage(image, 0, 0);
            const stream = canvas.captureStream(10);
            testWindow.stationCamera = stream.getVideoTracks()[0];
            const timer = window.setInterval(() => {
                if (testWindow.stationCamera?.readyState === "ended") window.clearInterval(timer);
                else context.drawImage(image, 0, 0);
            }, 100);
            return stream;
        } });
    }, stationQrPng);
    const { posts } = await setup(page);
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await form.getByRole("button", { name: "Scan station QR with camera" }).click();
    await expect(form.getByLabel("Station QR payload")).toHaveValue("P1");
    await expect(form.getByLabel("station QR camera preview")).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => (window as Window & { stationCamera?: MediaStreamTrack }).stationCamera?.readyState)).toBe("ended");
    expect(posts).toHaveLength(0);
});

test("LAN HTTP without crypto.randomUUID can submit an idempotent UUID v4 verification", async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true }));
    const { posts } = await setup(page);
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await form.getByLabel("Station QR payload").fill("P1");
    await form.getByLabel("Package code").fill("BOX-1");
    await form.getByRole("checkbox").check();
    await form.getByRole("button", { name: "Confirm pickup" }).click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0].requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    await expect(page.getByRole("dialog").getByText("Navigating to delivery", { exact: true })).toBeVisible();
});
