import { test, expect, type Page } from "@playwright/test";

const profile = { robotType: "SIMULATION", warehouseId: 1, mapRevision: 5, calibrated: true, metersPerGridUnitMin: .5, metersPerGridUnitMax: .5,
  speedMpsMin: .08, speedMpsMax: .16, percentPerMeter: .35, idlePercentPerMinute: .03, turnSeconds: 3,
  pickupSeconds: 30, deliverySeconds: 30, intersectionWaitSeconds: 10, reservePercent: 20, safetyFactor: 1.25, note: "Test model" };
const estimate = { decision: "INSUFFICIENT", reason: "Insufficient energy; Maintenance must recharge manually.", batterySource: "SIMULATED", batteryPercent: 21,
  calibrated: true, distanceMetersMin: 3, distanceMetersMax: 3, pickupToDeliveryDistanceMetersMax: 2, travelSecondsMin: 20, travelSecondsMax: 45,
  totalSecondsMin: 80, totalSecondsMax: 105, requiredBatteryPercent: 23, arrivalBatteryPercent: 18, reservePercent: 20, timeBasis: "SIMULATION_SECONDS", estimatedWallSecondsMax: 210 };
async function setup(page: Page, role = "Maintenance Technician", available = false) {
  const user = { userId: 42, fullName: "Energy tester", roles: [role] };
  const robots = [
    { robotId: 1, robotCode: "R01", robotType: "SIMULATION", connectionStatus: "ONLINE", operationalStatus: "AVAILABLE", isActive: true,
      profile, profileRevision: 0, batteryPercent: 80, batteryFresh: true, batterySource: "SIMULATED", batteryObservedAt: new Date().toISOString(), rechargePending: false, canConfigure: true },
    { robotId: 3, robotCode: "R03", robotType: "PHYSICAL", connectionStatus: "ONLINE", operationalStatus: "AVAILABLE", isActive: true,
      profile: { ...profile, robotType: "PHYSICAL", calibrated: false, percentPerMeter: null, note: "Physical measurements not calibrated" }, profileRevision: 0, batteryPercent: 72.1, batteryFresh: true, batterySource: "MEASURED", batteryObservedAt: new Date().toISOString(), rechargePending: false, canConfigure: true },
  ];
  const requests: { path: string; body: any }[] = [];
  await page.addInitScript(u => { localStorage.setItem("smartfleet_access_token", "test"); localStorage.setItem("smartfleet_user", JSON.stringify(u)); }, user);
  await page.route("https://localhost:7166/**", async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (path.endsWith("/users/me")) return route.fulfill({ json: user });
    if (path === "/api/v1/notifications/inbox") return route.fulfill({ json: { items: [], unreadCount: 0 } });
    if (path === "/api/v1/energy-planning/robots") return route.fulfill({ json: { enabled: true, robots } });
    if (path.includes("/energy-planning/robots/") && req.method() !== "GET") {
      requests.push({ path, body: req.postDataJSON() }); robots[0].rechargePending = true;
      return route.fulfill({ status: 202, json: { message: "Waiting for controller" } });
    }
    if (path === "/api/v1/robots") return route.fulfill({ json: robots.map(r => ({ ...r, model: "Test", openIncidents: [], hasActiveAssignment: false, hasActiveMaintenance: false })) });
    if (path === "/api/v1/transport-tasks") return route.fulfill({ json: [{ taskId: 1, taskStatus: "QUEUED", taskTrackingCode: "T001", pickupStationName: "A", deliveryStationName: "B", priorityLevel: 2 }] });
    if (path.endsWith("/available-robots")) return route.fulfill({ json: [{ robotId: 1, robotCode: "R01", batteryPercent: 21,
      isEligible: available, ineligibilityReason: available ? null : estimate.reason,
      energyEstimate: available ? { ...estimate, decision: "SUFFICIENT", batteryPercent: 85, expectedConsumptionPercent: 1,
        arrivalBatteryPercent: 84, distanceMetersMin: 2, distanceMetersMax: 2, totalSecondsMin: 120, totalSecondsMax: 180 } : estimate }] });
    if (path.startsWith("/hubs")) return route.fulfill({ status: 503, json: {} });
    return route.fulfill({ json: [] });
  });
  return { robots, requests };
}

test("Maintenance sees actual physical battery without a reset control", async ({ page }) => {
  await setup(page); await page.goto("/dashboard/robots");
  const panel = page.getByRole("region", { name: "Battery and energy planning" });
  await expect(panel.getByText(/Actual measured battery: 72.1%/)).toBeVisible();
  await expect(panel.getByText(/Not calibrated: energy sufficiency is unknown/)).toBeVisible();
  await expect(panel.getByRole("button", { name: "Simulate manual recharge R03" })).toHaveCount(0);
});

test("Admin can open battery and energy planning from Fleet Status", async ({ page }) => {
  await setup(page, "Administrator"); await page.goto("/dashboard/robots");
  await expect(page.getByRole("heading", { name: "Fleet Status", exact: true })).toBeVisible();
  const panel = page.getByRole("region", { name: "Battery and energy planning" });
  await expect(panel).toBeHidden();
  await page.getByText("Battery & energy planning", { exact: true }).click();
  await expect(panel.getByRole("button", { name: "Configure R01 energy model" })).toBeVisible();
});

test("Simulated recharge waits for confirmation and controller acknowledgement", async ({ page }) => {
  const { requests } = await setup(page); await page.goto("/dashboard/robots");
  await page.getByRole("button", { name: "Simulate manual recharge R01" }).click();
  const form = page.getByRole("form", { name: "Simulated manual recharge" });
  await expect(form.getByRole("button", { name: "Request simulated recharge" })).toBeDisabled();
  await form.getByLabel("Reason", { exact: true }).fill("Manual recharge simulation");
  await form.getByRole("checkbox").check(); await form.getByRole("button", { name: "Request simulated recharge" }).click();
  await expect(page.getByText(/Battery changes only after the stopped Webots controller acknowledges/)).toBeVisible();
  await expect(page.getByText(/Simulated battery: 80%/)).toBeVisible();
  expect(requests).toHaveLength(1); expect(requests[0].body).toMatchObject({ targetPercent: 100, robotStoppedConfirmed: true });
  expect(requests[0].body.requestId).toMatch(/^[a-f0-9-]{36}$/);
});

test("Operator cannot edit profiles or request recharge", async ({ page }) => {
  await setup(page, "Warehouse Operator"); await page.goto("/dashboard/robots");
  await expect(page.getByRole("region", { name: "Battery and energy planning" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Configure R01 energy model/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Simulate manual recharge/ })).toHaveCount(0);
});

test("Battery above 20 percent can still be insufficient for the selected route", async ({ page }) => {
  await setup(page, "Warehouse Operator"); await page.goto("/dashboard/tasks");
  await page.getByRole("button", { name: "Assign robot to task T001", exact: true }).click();
  await expect(page.getByRole("radio", { name: "Select robot R01", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Confirm Assignment", exact: true })).toBeDisabled();
  await expect(page.getByText("Insufficient energy", { exact: true })).toBeVisible();
  await expect(page.getByText("Manual recharge required", { exact: true })).toBeVisible();
  await page.getByText("View detailed estimate", { exact: true }).click();
  await expect(page.getByText(/23%.*includes 20% reserve/)).toBeVisible();
});

test("Assignment shows the estimate before selecting a robot", async ({ page }) => {
  await setup(page, "Warehouse Operator", true); await page.goto("/dashboard/tasks");
  await page.getByRole("button", { name: "Assign robot to task T001", exact: true }).click();
  const forecast = page.getByRole("region", { name: "Task battery and time estimate" });
  await expect(forecast.getByText("2 m", { exact: true })).toBeVisible();
  await expect(forecast.getByText("2–3 min", { exact: true })).toBeVisible();
  await expect(forecast.getByText("85%", { exact: true })).toBeVisible();
  await expect(forecast.getByText("84%", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm Assignment", exact: true })).toBeDisabled();
  await page.getByRole("radio", { name: "Select robot R01", exact: true }).check();
  await expect(page.getByRole("button", { name: "Confirm Assignment", exact: true })).toBeEnabled();
});
