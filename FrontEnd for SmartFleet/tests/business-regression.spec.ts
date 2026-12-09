import { test, expect, type Page } from "@playwright/test";

async function setup(page: Page, role = "Warehouse Operator") {
  const user = { userId: 42, fullName: "Audit User", roles: [role] };
  const updates: any[] = [], creates: any[] = [];
  let rejectEdit = false;
  const schedule = "2026-12-20T04:20:31.520Z";
  let rows = [1, 2, 3].map(priorityLevel => ({ taskId: priorityLevel, taskStatus: "QUEUED", priorityLevel,
    warehouseId: 1, pickupStationId: 1, deliveryStationId: 2, pickupStationName: "Pickup A", deliveryStationName: "Delivery B",
    payloadWeightKg: 2, packageCode: "SKU-KEEP", itemDescription: "Keep description", completedAt: null,
    dispatchMode: "MANUAL", scheduledTime: schedule }));
  await page.addInitScript(user => {
    localStorage.setItem("smartfleet_access_token", "test-only"); localStorage.setItem("smartfleet_user", JSON.stringify(user));
  }, user);
  await page.route("https://localhost:7166/**", async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.pathname === "/api/v1/warehouse-catalog") return route.fulfill({json:{
      warehouses:[{warehouseId:1,code:"W1",name:"Warehouse",isActive:true,revision:1}],zones:[],robots:[],navigationWarehouseId:1,
      stations:[{stationId:1,warehouseId:1,zoneId:1,code:"P1",name:"Pickup",type:"PICKUP",arucoId:2,isActive:true,usable:true},
        {stationId:2,warehouseId:1,zoneId:1,code:"D1",name:"Delivery",type:"DELIVERY",arucoId:7,isActive:true,usable:true},
        {stationId:3,warehouseId:1,zoneId:1,code:"T1",name:"Transfer",type:"TRANSFER",arucoId:4,isActive:true,usable:true},
        {stationId:4,warehouseId:1,zoneId:1,code:"T2",name:"Closed",type:"TRANSFER",arucoId:5,isActive:false,usable:false},
        {stationId:5,warehouseId:2,zoneId:2,code:"T3",name:"Other warehouse",type:"TRANSFER",arucoId:8,isActive:true,usable:true}]}});
    if (url.pathname.endsWith("/users/me")) return route.fulfill({ json: user });
    if (url.pathname === "/api/v1/demo-routing/health") return route.fulfill({ json: { enabled: false } });
    if (url.pathname === "/api/v1/transport-tasks") {
      if (req.method() === "POST") { creates.push(req.postDataJSON()); return route.fulfill({ json: { ...rows[0], taskId: 10, ...req.postDataJSON() } }); }
      return route.fulfill({ json: rows });
    }
    const match = /\/transport-tasks\/(\d+)$/.exec(url.pathname);
    if (match) {
      const id = Number(match[1]);
      if (req.method() === "PUT") {
        updates.push(req.postDataJSON());
        if (rejectEdit) return route.fulfill({ status: 409, json: { message: "Task was already assigned." } });
        rows = rows.map(r => r.taskId === id ? { ...r, ...req.postDataJSON() } : r);
      }
      return route.fulfill({ json: rows.find(r => r.taskId === id) });
    }
    if (url.pathname === "/api/v1/navigation/map") return route.fulfill({ json: { revision: 5, rows: 18, columns: 28,
      cells: Array.from({ length: 18 }, () => Array.from({ length: 28 }, () => ({ type: "floor" }))), links: [] } });
    if (url.pathname === "/api/v1/robots") return route.fulfill({ json: [{ robotId: 99, robotCode: "REAL-R99", model: "JetRacer",
      connectionStatus: "ONLINE", operationalStatus: "AVAILABLE", batteryPercent: 80, openIncidents: [] }] });
    return route.fulfill({ json: url.pathname.endsWith("/positions") ? {} : [] });
  });
  return { updates, creates, schedule, rejectNext: () => { rejectEdit = true; }, setStatus: (status: string) => { rows[0].taskStatus = status; } };
}

test("backend priority 3 displays HIGH and sorts before priority 1", async ({ page }) => {
  await setup(page); await page.goto("/dashboard/tasks");
  const high = page.getByRole("row").filter({ hasText: "T003" });
  const low = page.getByRole("row").filter({ hasText: "T001" });
  await expect(high).toContainText("HIGH"); await expect(low).toContainText("LOW");
  const text = await page.getByRole("main").count() ? await page.getByRole("main").innerText() : await page.locator("body").innerText();
  expect(text.indexOf("T003")).toBeLessThan(text.indexOf("T001"));
});

test("Edit saves real IDs and preserves package, weight and schedule", async ({ page }) => {
  const { updates, schedule } = await setup(page); await page.goto("/dashboard/tasks");
  await page.getByRole("button", { name: "Edit task T001", exact: true }).click();
  const form = page.getByRole("dialog", { name: "Edit Transport Task" });
  await expect(form.getByLabel("Pickup station", { exact: true })).toHaveValue("1");
  const delivery = form.getByLabel("Delivery station", { exact: true });
  await expect(delivery).toHaveValue("2");
  await expect(delivery.locator('option[value="2"]')).toHaveText("Delivery · QR7");
  await expect(delivery.locator('option[value="4"]')).toBeDisabled();
  await expect(delivery.locator('option[value="1"]')).toBeDisabled();
  await expect(delivery.locator('option[value="5"]')).toHaveCount(0);
  await expect(form.getByText("MANUAL", { exact: true })).toBeVisible();
  await expect(form.getByLabel("Package code")).toHaveValue("SKU-KEEP");
  await form.getByRole("radio", { name: "HIGH", exact: true }).check();
  await form.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect.poll(() => updates.length).toBe(1);
  expect(updates[0]).toEqual({ warehouseId: 1, pickupStationId: 1, deliveryStationId: 2, priorityLevel: 3,
    packageCode: "SKU-KEEP", itemDescription: "Keep description", payloadWeightKg: 2, scheduledTime: schedule });
  await expect(page.getByText("Task updated in the database.", { exact: true })).toBeVisible();
});

test("Edit changes a mapped station and package fields and keeps input after a backend conflict", async ({ page }) => {
  const { updates, rejectNext } = await setup(page);
  await page.goto("/dashboard/tasks");
  await page.getByRole("button", { name: "Edit task T001" }).click();
  const form = page.getByRole("dialog", { name: "Edit Transport Task" });
  await form.getByLabel("Pickup station").selectOption("3");
  await expect(form.getByLabel("Delivery station").locator('option[value="3"]')).toBeDisabled();
  await form.getByLabel("Package code").fill("SKU-NEW");
  await form.getByLabel("Payload weight (kg)").fill("3.25");
  await form.getByLabel("Item description (optional)").fill("New description");
  await form.getByLabel("Scheduled time (local)").fill("");
  rejectNext();
  await form.getByRole("button", { name: "Save changes" }).click();
  await expect(form.getByRole("alert")).toContainText("Task was already assigned.");
  expect(updates[0]).toMatchObject({ pickupStationId: 3, deliveryStationId: 2, packageCode: "SKU-NEW",
    payloadWeightKg: 3.25, itemDescription: "New description", scheduledTime: null });
  await expect(form.getByLabel("Package code")).toHaveValue("SKU-NEW");
  await expect(form.getByLabel("Pickup station")).toHaveValue("3");
});

test("CRITICAL and unknown server states never appear as PENDING", async ({ page }) => {
  const data = await setup(page); data.setStatus("CRITICAL"); await page.goto("/dashboard/tasks");
  await expect(page.getByRole("row").filter({ hasText: "T001" })).toContainText("CRITICAL");
  data.setStatus("FUTURE_STATE"); await page.reload();
  await expect(page.getByRole("row").filter({ hasText: "T001" })).toContainText("UNKNOWN");
});

test("admin dashboard shows registered robot rather than seed assets", async ({ page }, testInfo) => {
  await setup(page, "Administrator");
  await page.route("**/api/v1/notifications**", route => route.fulfill({ json: { items: [], unreadCount: 0 } }));
  await page.goto("/admin");
  await expect(page.getByRole("button", { name: "REAL-R99", exact: true })).toBeVisible();
  await expect(page.getByText("AMR-001", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add Robot", exact: true })).toHaveCount(0);
  await expect(page.getByText("142", { exact: true })).toHaveCount(0);
  const search = page.getByRole("searchbox", { name: "Search by robot or model" });
  await search.fill("missing robot");
  await expect(page.getByText("No robots match your search.")).toBeVisible();
  await search.fill("JetRacer");
  await expect(page.getByRole("button", { name: "REAL-R99", exact: true })).toBeVisible();
  await search.fill("");
  for (const width of [390, 1280, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    const map = await page.getByRole("region", { name: "Warehouse live map" }).boundingBox();
    const directory = await page.getByRole("region", { name: "Robot directory" }).boundingBox();
    expect(map && directory && (map.y + map.height <= directory.y || map.x + map.width <= directory.x)).toBeTruthy();
  }
  await page.screenshot({ path: testInfo.outputPath("admin-dashboard.png"), fullPage: true });
});

test("AUTO creation sends station IDs and correct HIGH priority without independent QR choices", async ({ page }) => {
  const { creates } = await setup(page);
  const separateQrPosts: string[] = [];
  await page.route("https://localhost:7166/api/v1/demo-routing/health", r => r.fulfill({ json: { enabled: true } }));
  await page.route("https://localhost:7166/api/v1/navigation/map", r => {
    const cells: any[][] = Array.from({ length: 18 }, () => Array.from({ length: 28 }, () => ({ type: "floor" })));
    cells[2][2] = { type: "qr", label: "QR0", arucoId: 0 }; cells[2][3] = { type: "qr", label: "QR1", arucoId: 1 };
    return r.fulfill({ json: { revision: 5, rows: 18, columns: 28, cells, links: [["QR0", "QR1"]] } });
  });
  page.on("request", request => { if (/\/tasks\/\d+\/qr$/.test(request.url()) && request.method() === "POST") separateQrPosts.push(request.url()); });
  await page.goto("/dashboard/tasks");
  await page.getByRole("button", { name: "Create Transport Task", exact: true }).click();
  await page.getByLabel("Warehouse", { exact: true }).selectOption("1");
  await page.getByLabel("Pickup station", { exact: true }).selectOption("1");
  await page.getByLabel("Delivery station", { exact: true }).selectOption("2");
  await page.getByLabel("Weight(kg) *", { exact: true }).fill("1");
  await page.getByLabel("Package code").fill(" PKG-1001 ");
  await page.getByRole("radio", { name: /HIGH/ }).check();
  await page.getByRole("radio", { name: /^Automatic/ }).check();
  await page.getByRole("button", { name: "Create & Auto Assign", exact: true }).click();
  await expect.poll(() => creates.length).toBe(1);
  expect(creates[0]).toMatchObject({ dispatchMode: "AUTO", priorityLevel: 3, pickupStationId: 1, deliveryStationId: 2, packageCode: "PKG-1001" });
  expect(creates[0]).not.toHaveProperty("pickupArUcoId");
  expect(creates[0]).not.toHaveProperty("deliveryArUcoId");
  expect(separateQrPosts).toHaveLength(0);
});
