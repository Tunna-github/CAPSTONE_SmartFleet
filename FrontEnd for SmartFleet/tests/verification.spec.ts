import { test, expect, type Page } from "@playwright/test";

const packageQrPng = "iVBORw0KGgoAAAANSUhEUgAAAJEAAACRAQAAAADro2eOAAAA1ElEQVR4nO3WsQ2DMBQE0EMUv/QIfxOyGBKWWAxv4hFcUqBcZBMlUtKk8CkN7nhyw3H/C/DrRFz2TysABh6wDYCJbCFTmWGJpMrqY5ndUoGLjWqr+Smt5seVX5n2tNqDmt9nNzpaO/UFPzve0c6ujcRwXhEZJiy0VJasMvg+lCXvtzKqjNH3KUQny0iVrdm2wFa4bCJ79gAIK0V27smVtoXDVXbOZcaE2Smytl+i2z0cWmvRvedSZEyMr53T21p+rc+zq6ztybHO5fsbdbZf/y0uo94eySLidqn1URkAAAAASUVORK5CYII=";

async function setup(page: Page, role = "Warehouse Operator", open = true, packageRequired = true) {
    const user = { userId: 1, fullName: "Verification Tester", username: "test", email: "test@example.invalid", roles: [role] };
    await page.addInitScript(user => { localStorage.setItem("smartfleet_access_token", "test-only"); localStorage.setItem("smartfleet_user", JSON.stringify(user)); }, user);
    const mission = { missionId: 101, assignmentId: 102, taskId: 103, robotCode: "R01", mapRevision: 5,
        startArUcoId: 0, pickupArUcoId: 1, deliveryArUcoId: 2, pickupWaypointIndex: 1, nextWaypointIndex: 2,
        lastReachedArUcoId: 1, pickupReached: true, deliveryReached: false,
        missionStatus: "AT_PICKUP", assignmentStatus: "ACTIVE", pickupVerified: false, deliveryVerified: false,
        packageRequired, pickupVerificationCode: "P1", deliveryVerificationCode: "D1", maxQrAttempts: 3, pickupQrAttempts: 0, deliveryQrAttempts: 0,
        held: false, stationPresenceFresh: true, canVerifyPickup: true, canVerifyDelivery: true, attempts: [] as any[], verifications: [] as any[],
        waypoints: [0,1,2].map((arucoId,i) => ({ arucoId, row: 0, col: i, stage: i===1 ? "PICKUP" : i===2 ? "DELIVERY" : "TO_PICKUP" })) };
    const posts: any[] = [];
    await page.route("https://localhost:7166/**", async route => {
        const req = route.request(), path = new URL(req.url()).pathname;
        if (path.endsWith("/users/me")) return route.fulfill({ json: user });
        if (path === "/api/v1/transport-tasks") return route.fulfill({ json: [{
            taskId: 103, taskTrackingCode: "T103", taskStatus: "EXECUTING", packageCode: "BOX-1", priorityLevel: 2,
            pickupStationName: "Pickup", deliveryStationName: "Delivery",
        }] });
        if (path === "/api/v1/missions") return route.fulfill({ json: [mission] });
        if (path.endsWith("/verifications") && req.method()==="POST") {
            const body = req.postDataJSON(); posts.push(body);
            if (mission.packageRequired && body.scannedPackageCode !== "BOX-1") {
                mission.pickupQrAttempts++; return route.fulfill({ status: 422, json: { accepted: false, result: "PACKAGE_CODE_MISMATCH" } });
            }
            if (body.stage === "DELIVERY") mission.deliveryVerified = true;
            else { mission.pickupVerified = true; mission.missionStatus = "NAVIGATING_TO_DELIVERY"; }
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

test("Operator can type the package code and must confirm the physical transfer", async ({ page }) => {
    const { posts } = await setup(page);
    const form = page.getByRole("form", { name: "PICKUP verification" });
    const button = form.getByRole("button", { name: "Confirm pickup" });
    await expect(button).toBeDisabled();
    await expect(form.getByLabel("Station QR payload")).toHaveCount(0);
    await form.getByLabel("Package code").fill("BOX-1");
    await expect(button).toBeDisabled();
    await form.getByRole("checkbox").check(); await button.click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ physicalTransferConfirmed: true, scannedPackageCode: "BOX-1", scannedQr: null });
    expect(posts[0].requestId).toMatch(/^[0-9a-f-]{36}$/);
    await expect(page.getByRole("dialog").getByText("Navigating to delivery", { exact: true })).toBeVisible();
});

test("Wrong package code leaves the robot waiting and cannot be bypassed with a reason", async ({ page }) => {
    const { posts } = await setup(page);
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await form.getByLabel("Package code").fill("QR1");
    await form.getByRole("checkbox").check(); await form.getByRole("button", { name: "Confirm pickup" }).click();
    await expect(form.getByRole("alert")).toContainText("package code does not match");
    await expect(page.getByRole("dialog").getByText("At pickup", { exact: true })).toBeVisible();
    await expect(form.getByLabel("Verification method")).toHaveCount(0);
    await form.getByLabel("Package code").fill("BOX-1");
    await form.getByRole("button", { name: "Confirm pickup" }).click();
    await expect.poll(() => posts.length).toBe(2);
    expect(posts[1].type).toBe("QRCODE"); expect(posts[1].requestId).not.toBe(posts[0].requestId);
});

test("Admin can inspect persisted mission but cannot confirm the transfer", async ({ page }) => {
    await setup(page,"Administrator");
    await expect(page.getByText("Waiting for Warehouse Operator to verify pickup.", { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "Confirm pickup" })).toHaveCount(0);
});

test("Namespaced station clearly accepts a short QR without pre-filling physical confirmation", async ({page}) => {
    const {mission,posts}=await setup(page, "Warehouse Operator", false, false);
    mission.pickupArUcoId=6;mission.pickupVerificationCode="WH1:QR6";
    await page.reload({ waitUntil: "domcontentloaded" });
    await openMission(page);
    const form=page.getByRole("form",{name:"PICKUP verification"});
    await expect(form.getByLabel("Accepted station QR")).toContainText("QR6");
    await expect(form.getByLabel("Accepted station QR")).toContainText("WH1:QR6");
    const input=form.getByLabel("Station QR payload");
    await expect(input).toHaveValue("");await expect(input).toHaveAttribute("placeholder","QR6");
    await input.fill("QR6");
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

test("A generated package label confirms pickup immediately when scanned", async ({ page }) => {
    const { posts } = await setup(page, "Warehouse Operator", false);
    await page.goto("/dashboard/tasks");
    await page.getByRole("button", { name: "Show package QR for T103" }).click();
    const label = page.getByRole("dialog", { name: "Package QR" });
    await expect(label.getByText("BOX-1", { exact: true })).toBeVisible();
    const downloadDone = page.waitForEvent("download");
    await label.getByRole("button", { name: "Download PNG" }).click();
    const download = await downloadDone;
    expect(download.suggestedFilename()).toBe("T103-package-qr.png");
    const file = await download.path();
    await page.goto("/dashboard/qr-missions");
    await openMission(page);
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await form.getByLabel("Scan package QR photo").setInputFiles(file);
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ stage: "PICKUP", scannedQr: null, scannedPackageCode: "BOX-1", physicalTransferConfirmed: true });
    await expect(page.getByRole("dialog").getByText("Navigating to delivery", { exact: true })).toBeVisible();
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
    }, packageQrPng);
    const { posts } = await setup(page);
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await form.getByRole("button", { name: "Scan package QR with camera" }).click();
    await expect(form.getByLabel("package QR camera preview")).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => (window as Window & { stationCamera?: MediaStreamTrack }).stationCamera?.readyState)).toBe("ended");
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ scannedPackageCode: "BOX-1", physicalTransferConfirmed: true });
});

test("Delivery scan waits for a safe station stop, then confirms without a button", async ({ page }) => {
    const { mission, posts } = await setup(page, "Warehouse Operator", false);
    mission.missionStatus = "AT_DELIVERY";
    mission.pickupVerified = true;
    mission.stationPresenceFresh = false;
    await page.reload({ waitUntil: "domcontentloaded" });
    await openMission(page);
    const form = page.getByRole("form", { name: "DELIVERY verification" });
    const photo = form.getByLabel("Scan package QR photo");
    await expect(photo).toBeDisabled();
    expect(posts).toHaveLength(0);
    mission.stationPresenceFresh = true;
    await page.reload({ waitUntil: "domcontentloaded" });
    await openMission(page);
    await photo.setInputFiles({ name: "label.png", mimeType: "image/png", buffer: Buffer.from(packageQrPng, "base64") });
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toMatchObject({ stage: "DELIVERY", scannedPackageCode: "BOX-1", physicalTransferConfirmed: true });
    await expect(form).toHaveCount(0);
});

test("LAN HTTP without crypto.randomUUID can submit an idempotent UUID v4 verification", async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true }));
    const { posts } = await setup(page);
    const form = page.getByRole("form", { name: "PICKUP verification" });
    await form.getByLabel("Package code").fill("BOX-1");
    await form.getByRole("checkbox").check();
    await form.getByRole("button", { name: "Confirm pickup" }).click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0].requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    await expect(page.getByRole("dialog").getByText("Navigating to delivery", { exact: true })).toBeVisible();
});
