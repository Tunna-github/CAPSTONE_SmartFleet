import { test, expect, type Page } from "@playwright/test";

test("Operator stops a crossing and Maintenance reopens it for the waiting mission", async ({ browser }) => {
  const requestId = "2af19d66-ce99-4880-9115-0d749cf9af57";
  let recovery: { requestId: string; robotCode: string; taskId: number; reason: string } | null = null;
  let reopened = false;
  const writes: string[] = [];

  async function setup(page: Page, role: string) {
    const user = { userId: role === "Warehouse Operator" ? 2 : 3, fullName: "Recovery tester", roles: [role] };
    await page.addInitScript(user => {
      localStorage.setItem("smartfleet_access_token", "test-only");
      localStorage.setItem("smartfleet_user", JSON.stringify(user));
    }, user);
    await page.route("https://localhost:7166/**", route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path.endsWith("/users/me")) return route.fulfill({ json: user });
      if (path.endsWith("/notifications/inbox")) return route.fulfill({ json: { items: [], unreadCount: 0 } });
      if (path.endsWith("/navigation/map")) return route.fulfill({ json: {
        revision: 6, rows: 18, columns: 28, links: [],
        cells: Array.from({ length: 18 }, () => Array.from({ length: 28 }, () =>
          ({ type: "floor", label: null, arucoId: null, isIntersection: false }))),
      } });
      if (path.endsWith("/navigation/intersections")) return route.fulfill({ json: [{
        intersectionArUcoId: 1, activeRobotCode: reopened ? "R03" : "R06",
        heldRobotCode: reopened ? "R03" : "R06", activeRobotEntered: !reopened,
        blockedPendingPhysicalClearance: !!recovery, clearanceToken: "6:hold", recovery,
        approachingCount: 1, waitingCount: reopened ? 0 : 1, insideCount: reopened ? 0 : 1,
        approachingRobots: [{ robotCode: "R03", currentArUcoId: 0, nextArUcoId: 1,
          phase: reopened ? "GRANTED" : "WAITING", lastReportedAtUtc: new Date().toISOString() }],
      }] });
      if (path === "/api/v1/robots") return route.fulfill({ json: [{ robotId: 6, robotCode: "R06" }] });
      if (path === "/api/v1/robots/6/recovery" && req.method() === "GET") return route.fulfill({ json: {
        robotId: 6, robotCode: "R06", mapRevision: 6, operationalStatus: reopened ? "MAINTENANCE" : "ERROR",
        connectionStatus: "ONLINE", assignment: { assignmentId: 35, taskTrackingCode: "T035",
          taskStatus: reopened ? "QUEUED" : "FAILED", assignmentStatus: reopened ? "FAILED" : "ACTIVE" },
        crossings: reopened ? [] : [{ intersectionArUcoId: 1, activeRobotEntered: true, recovery }],
        blockers: reopened ? ["Waiting for fresh camera localization."] : ["QR1 still holds the crossing reservation."],
        corridors: [], incidents: [], charging: [], berths: [], taskRecoveryCompleted: reopened, canRecoverTask: !reopened,
      } });
      if (path === "/api/v1/robots/6/recovery") {
        expect(role).toBe("Maintenance Technician");
        expect(req.postDataJSON()).toMatchObject({ crossingRequestId: requestId, robotStoppedAndIsolated: true,
          crossingArucoId: 1, crossingAndExitsClear: true, loadReturnedToPickup: true });
        writes.push("complete");
        recovery = null;
        reopened = true;
        return route.fulfill({ json: { message: "Crossing reopened." } });
      }
      if (path.endsWith("/recovery")) {
        expect(role).toBe("Warehouse Operator");
        expect(req.postDataJSON()).toEqual({ expectedClearanceToken: "6:hold", reason: "R06 lost the black line." });
        recovery = { requestId, robotCode: "R06", taskId: 35, reason: req.postDataJSON().reason };
        writes.push("request");
        return route.fulfill({ json: { message: "Stop requested. Crossing held for Maintenance recovery." } });
      }
      if (path.startsWith("/hubs/")) return route.fulfill({ status: 503, json: {} });
      return route.fulfill({ json: [] });
    });
    await page.goto("/dashboard/navigation");
  }

  const operator = await browser.newPage();
  const maintenance = await browser.newPage();
  try {
    await setup(operator, "Warehouse Operator");
    await operator.getByRole("button", { name: "Stop & request recovery" }).click();
    await operator.getByLabel("Fault or obstruction").fill("R06 lost the black line.");
    await operator.getByRole("button", { name: "Send stop & recovery request" }).click();
    await expect(operator.getByText("Awaiting Maintenance · R06")).toBeVisible();
    await expect(operator.getByRole("button", { name: "Complete recovery" })).toHaveCount(0);

    await setup(maintenance, "Maintenance Technician");
    await maintenance.getByRole("button", { name: "Open recovery · R06" }).click();
    const reopen = maintenance.getByRole("button", { name: "Complete recovery" });
    await maintenance.getByLabel("Recovery notes").fill("Removed R06 and inspected the crossing.");
    await maintenance.getByLabel(/I isolated the faulty robot/).check();
    await maintenance.getByLabel(/I checked that the crossing/).check();
    await maintenance.getByLabel(/I confirmed the load is removed/).check();
    await expect(reopen).toBeDisabled();
    await maintenance.getByLabel(/I returned the load/).check();
    await reopen.click();
    await expect(maintenance.getByRole("dialog", { name: "Recovery for R06" }).getByRole("status")).toContainText("Crossing reopened.");
    await expect(maintenance.getByRole("button", { name: "Return to service" })).toBeDisabled();
    await maintenance.getByRole("button", { name: "Close recovery" }).click();
    await expect(maintenance.getByText("R03 may enter", { exact: true })).toBeVisible();
    expect(writes).toEqual(["request", "complete"]);
  } finally {
    await operator.close();
    await maintenance.close();
  }
});

for (const role of ["Administrator", "Warehouse Operator"]) {
  test(`${role}: physical clearance requires an inspection and the current crossing token`, async ({ page }) => {
    const user = { userId: 42, fullName: "Traffic tester", roles: [role] };
    const calls: unknown[] = [];
    let crossing = {
      intersectionArUcoId: 1, activeRobotCode: "R06", activeRobotEntered: true,
      blockedPendingPhysicalClearance: false, clearanceToken: "6:current", approachingCount: 1,
      waitingCount: 1, insideCount: 1, approachingRobots: [{
        robotId: 3, robotCode: "R03", currentArUcoId: 0, nextArUcoId: 1, phase: "WAITING", lastReportedAtUtc: new Date().toISOString(),
      }],
    };
    await page.addInitScript(user => {
      localStorage.setItem("smartfleet_access_token", "test-only");
      localStorage.setItem("smartfleet_user", JSON.stringify(user));
    }, user);
    await page.route("https://localhost:7166/**", route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/users/me")) return route.fulfill({ json: user });
      if (path.endsWith("/notifications/inbox")) return route.fulfill({ json: { items: [], unreadCount: 0, testEnabled: false } });
      if (path.endsWith("/navigation/map")) return route.fulfill({ json: {
        revision: 6, rows: 18, columns: 28, links: [],
        cells: Array.from({ length: 18 }, (_, row) => Array.from({ length: 28 }, (_, column) =>
          row === 0 && column === 0 ? { type: "qr", label: "QR1", arucoId: 1, isIntersection: true }
            : { type: "floor", label: null, arucoId: null, isIntersection: false })),
      } });
      if (path.endsWith("/navigation/intersections")) return route.fulfill({ json: [crossing] });
      if (path.endsWith("/navigation/intersections/1/physical-clear")) {
        calls.push(request.postDataJSON());
        crossing = { ...crossing, activeRobotCode: "", activeRobotEntered: false,
          clearanceToken: "", insideCount: 0, waitingCount: 0, approachingCount: 0, approachingRobots: [] };
        return route.fulfill({ json: crossing });
      }
      return route.fulfill({ json: [] });
    });
    await page.goto(role === "Administrator" ? "/admin/navigation" : "/dashboard/navigation");
    await expect(page.getByText("R06 is inside", { exact: true })).toBeVisible();
    const open = page.getByRole("button", { name: "Physical Clear", exact: true });
    if (role !== "Administrator") {
      await expect(open).toHaveCount(0);
      return;
    }

    await open.click();
    const clear = page.getByRole("button", { name: "Clear after inspection" });
    await expect(clear).toBeDisabled();
    const reason = "Both robots stopped; crossing and exits inspected.";
    await page.getByLabel("Inspection reason").fill(reason);
    await expect(clear).toBeDisabled();
    await page.getByRole("checkbox", { name: /I confirmed the affected robots are stopped/ }).check();
    await clear.click();
    await expect(page.getByText(/Crossing QR1 cleared/)).toBeVisible();
    expect(calls).toEqual([{ expectedClearanceToken: "6:current", physicalAreaConfirmedClear: true, reason }]);
    await expect(open).toHaveCount(0);
  });
}

for (const role of ["Warehouse Operator", "Maintenance Technician", "Administrator"]) {
  test(`${role}: sees Pause with appropriate cancellation permissions`, async ({ page }) => {
    const user = { userId: 42, fullName: "Test User", username: "test", email: "test@example.invalid", roles: [role] };
    const calls: { url: string; body: any }[] = [];
    await page.addInitScript(user => {
      localStorage.setItem("smartfleet_access_token", "test-only");
      localStorage.setItem("smartfleet_user", JSON.stringify(user));
    }, user);
    // All backend traffic is intercepted; no credentials, robot commands or real API calls.
    await page.route("https://localhost:7166/**", async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/users/me")) return route.fulfill({ json: user });
      if (path.endsWith("/notifications/inbox")) return route.fulfill({ json: { items: [], unreadCount: 0, testEnabled: false } });
      if (path === "/api/v1/task-interventions" && request.method() === "GET")
        return route.fulfill({ json: [{ taskId: 1, assignmentId: 1, robotId: 1, robotCode: "TEST-R1", taskTrackingCode: "TASK-TEST",
          taskStatus: "EXECUTING", missionStatus: "NAVIGATING_TO_PICKUP", connectionStatus: "ONLINE",
          operationalStatus: "BUSY", intervention: { state: role === "Maintenance Technician" ? "CANCEL_REQUESTED" : "NORMAL", paused: true, commandAcknowledged: false } }] });
      if (path.startsWith("/api/v1/task-interventions/") && request.method() === "POST") {
        calls.push({ url: path, body: request.postDataJSON() });
        return route.fulfill({ json: { message: "Saved; waiting for robot acknowledgement" } });
      }
      if (path.startsWith("/hubs/")) return route.fulfill({ status: 503, json: {} });
      return route.fulfill({ json: [] });
    });
    await page.goto("/profile");
    await page.getByRole("button", { name: "Robot safety / Pause", exact: true }).click();
    await expect(page.getByRole("heading", { name: "TEST-R1", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Pause / Stop", exact: true }).click();
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0].url).toMatch(/\/pause$/);
    expect(calls[0].body.reason).toBeTruthy();
    await expect(page.getByText("Waiting for robot acknowledgement", { exact: true })).toBeVisible();
    if (role === "Warehouse Operator") {
      await expect(page.getByRole("button", { name: "Cancel task & return" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Force cancel", exact: false })).toHaveCount(0);
      await page.getByRole("textbox", { name: "Reason" }).fill("Wrong SKU");
      await page.getByRole("button", { name: "Request Maintenance cancel" }).click();
      await expect.poll(() => calls.length).toBe(2);
      expect(calls[1].url).toMatch(/\/request-cancel$/);
    } else if (role === "Maintenance Technician") {
      const force = page.getByRole("button", { name: "Force cancel", exact: false });
      await expect(force).toBeDisabled();
      await page.getByRole("textbox", { name: "Reason" }).fill("Load removed and robot isolated");
      await page.getByRole("checkbox", { name: "I physically confirmed" }).check();
      await expect(force).toBeDisabled();
      await page.getByRole("checkbox", { name: "I confirmed the load is removed and accounted for.", exact: true }).check();
      await force.click();
      await expect.poll(() => calls.length).toBe(2);
      expect(calls[1].body.physicalSafetyConfirmed).toBe(true);
      expect(calls[1].body.loadRemovedConfirmed).toBe(true);
      await expect(page.getByRole("button", { name: "Cancel task & return" })).toHaveCount(0);
    } else {
      await expect(page.getByRole("button", { name: "Cancel task & return" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Force cancel", exact: false })).toHaveCount(0);
    }
  });
}

for (const role of ["Warehouse Operator","Maintenance Technician","Administrator"]) test(`${role} resumes the same loaded mission after safety confirmation`,async({page})=>{
 const user={userId:1,fullName:"Resume tester",roles:[role]}, calls:any[]=[];
 let paused=true;
 await page.addInitScript(user=>{localStorage.setItem("smartfleet_access_token","test-only");localStorage.setItem("smartfleet_user",JSON.stringify(user));},user);
 await page.route("https://localhost:7166/**",async route=>{
  const req=route.request(),path=new URL(req.url()).pathname;
  if(path.endsWith("/users/me"))return route.fulfill({json:user});
  if(path.endsWith("/notifications/inbox"))return route.fulfill({json:{items:[],unreadCount:0,testEnabled:false}});
  if(path==="/api/v1/task-interventions")return route.fulfill({json:[{taskId:1,assignmentId:7,robotId:1,robotCode:"RESUME-R1",taskTrackingCode:"TEST",taskStatus:"EXECUTING",missionStatus:"NAVIGATING_TO_DELIVERY",pickupVerified:true,connectionStatus:"ONLINE",operationalStatus:"BUSY",intervention:{state:"NORMAL",paused,commandAcknowledged:true,resumeSupported:true}}]});
  if(path.endsWith("/resume")){calls.push(req.postDataJSON());paused=false;return route.fulfill({json:{message:"Same mission resumed"}});}
  if(path.startsWith("/hubs/"))return route.fulfill({status:503,json:{}});
  return route.fulfill({json:[]});
 });
 await page.goto("/profile");await page.getByRole("button",{name:"Robot safety / Pause",exact:true}).click();
 if (role === "Maintenance Technician") {
   await expect(page.getByText(/To end this task, ask a Warehouse Operator/)).toBeVisible();
   await expect(page.getByRole("button", { name: /Force cancel/ })).toHaveCount(0);
 }
 const button=page.getByRole("button",{name:"Resume task",exact:true});await expect(button).toBeDisabled();
 await page.getByRole("textbox",{name:"Reason"}).fill("Path and loaded robot inspected");await expect(button).toBeDisabled();
 await page.getByRole("checkbox",{name:"I checked that the path, robot and current load are safe to continue.",exact:true}).check();await button.click();
 await expect.poll(()=>calls.length).toBe(1);
 expect(calls[0]).toMatchObject({expectedAssignmentId:7,physicalSafetyConfirmed:true,loadRemovedConfirmed:false,loadReturnedToPickupConfirmed:false});
 await expect(page.getByText("Same mission resumed",{exact:true})).toBeVisible();
 await expect(page.getByRole("button",{name:"Resume task",exact:true})).toHaveCount(0);
});
