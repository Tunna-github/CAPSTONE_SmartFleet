import { test, expect, type Page } from "@playwright/test";

async function setup(page: Page, role: string, enabled=true) {
  const user={userId:42,fullName:"Simulation user",roles:[role]};
  await page.addInitScript(user=>{
    localStorage.setItem("smartfleet_access_token","test-only");
    localStorage.setItem("smartfleet_user",JSON.stringify(user));
  },user);
  await page.route("https://localhost:7166/**",async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.endsWith("/users/me")) return route.fulfill({json:user});
    if(path==="/api/v1/notifications/inbox") return route.fulfill({json:{items:[],unreadCount:0}});
    if(path==="/api/v1/simulation") return route.fulfill({json:{enabled,mapCompatible:enabled,sceneId:"test"}});
    if (path.endsWith("/navigation/map")) {
      const cells = Array.from({ length: 18 }, () => Array.from({ length: 28 }, () =>
        ({ type: "floor", arucoId: null as number | null, label: "" })));
      cells[3][4] = { type: "qr", arucoId: 0, label: "QR0" };
      cells[3][5] = { type: "qr", arucoId: 2, label: "QR2" };
      return route.fulfill({ json: { revision: 5, rows: 18, columns: 28, cells, links: [["QR0", "QR2"]] } });
    }
    if(path==="/api/v1/robots") return route.fulfill({json:[{robotId:1,robotCode:"R01",model:"TurtleBot3",
      batteryPercent:85,connectionStatus:"ONLINE",operationalStatus:"BUSY",openIncidents:[]}]});
    if(path.endsWith("/simulation/poses")) return route.fulfill({json:{mapRevision:5,serverTimeUtc:new Date().toISOString(),poses:[
      {robotCode:"R01",runId:"test",sequence:1,mapRevision:5,source:"SIMULATION_GROUND_TRUTH",frame:"GRID_COL_ROW",x:4.5,y:3,yaw:90,capturedAtUtc:new Date().toISOString()},
      {robotCode:"R99",runId:"test",sequence:1,mapRevision:4,source:"SIMULATION_GROUND_TRUTH",frame:"GRID_COL_ROW",x:2,y:2,yaw:0,capturedAtUtc:new Date().toISOString()}]}});
    return route.fulfill({json:path.endsWith("/positions")?{}:[]});
  });
  await page.goto("/simulation");
}

for(const role of ["Administrator","Warehouse Operator","Maintenance Technician"]) {
  test(`${role} sees live robot status and battery on the 2D map`,async({page})=>{
    await setup(page,role);
    const fleet=role==="Administrator"?page.getByRole("region",{name:"Fleet status",exact:true}):page.getByLabel("Live robot status");
    await expect(page.locator('[data-robot-code="R01"]')).toBeVisible();
    await expect(fleet).toContainText(role==="Administrator"?"85%":"Battery 85%");
    await expect(fleet).toContainText(role==="Administrator"?"busy":"BUSY");
    await expect(page.locator('[data-robot-code="R99"]')).toHaveCount(0);
    await expect(page.locator('[data-robot-code="R01"] title')).toContainText("Live simulation pose");
    await expect(page.locator('[data-robot-code="R01"] title')).toContainText("Stale simulation pose",{timeout:7000});
  });
}

test("Tracking is available with the simulator disabled", async ({ page }) => {
  await setup(page, "Warehouse Operator", false);
  await expect(page.getByRole("heading", { name: "Fleet map 2D" })).toBeVisible();
  await expect(page.getByLabel("Live QR robot map")).toBeVisible();
  await expect(page.locator("iframe")).toHaveCount(0);
});

test("Physical odometry pose remains visible without a simulator and is labelled as an estimate",async({page})=>{
  await setup(page,"Warehouse Operator",false);
  await page.route("https://localhost:7166/api/v1/simulation/poses",route=>route.fulfill({json:{
    mapRevision:5,serverTimeUtc:new Date().toISOString(),poses:[{
      robotCode:"R01",runId:"physical-session",sequence:2,mapRevision:5,source:"ARUCO_IMU_ODOMETRY",
      frame:"GRID_COL_ROW",x:4.25,y:3,yaw:-90,capturedAtUtc:new Date().toISOString()
    }]}}));
  await page.reload();
  await expect(page.locator('[data-robot-code="R01"] title')).toContainText("Live physical pose estimate");
  await expect(page.getByLabel("Live robot status")).toContainText("Battery 85%");
});
