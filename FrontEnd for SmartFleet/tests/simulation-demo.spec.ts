import { test, expect, type Page } from "@playwright/test";

async function setup(page: Page, role = "Administrator") {
  const user = { userId: 42, fullName: role, roles: [role] };
  const state = { available: true, mapKey: "map1", warehouseId: 2, mapRevision: 5, revision: 0, blockedReason: "", blockedQrIds: [] as number[],
    robots: [{ robotCode: "R01", enabled: true, arucoId: 0, headingDeg: 0 }, { robotCode: "R02", enabled: true, arucoId: 4, headingDeg: -90 }],
    physicalRobots: [{ robotCode: "R03", connectionStatus: "ONLINE", arucoId: 6 }], checkpoints: [0, 2, 3, 4, 5, 6, 7, 8].map(arucoId => ({ arucoId })),
    operation: null as null | { id: string; state: string; message: string; backupReady: boolean } };
  const requests: Record<string, unknown>[] = [];
  await page.clock.install();
  await page.addInitScript(u => { localStorage.setItem("smartfleet_access_token", "test"); localStorage.setItem("smartfleet_user", JSON.stringify(u)); }, user);
  await page.route("https://localhost:7166/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/users/me")) return route.fulfill({ json: user });
    if (path === "/api/v1/notifications/inbox") return route.fulfill({ json: { items: [], unreadCount: 0 } });
    if (path.endsWith("/simulation/demo-layout")) {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON(); requests.push(body);
        state.operation = { id: body.requestId, state: "REQUESTED", message: "Waiting for host", backupReady: false };
        return route.fulfill({ status: 202, json: { requestId: body.requestId } });
      }
      return route.fulfill({ json: state });
    }
    if (path.endsWith("/map-profiles")) return route.fulfill({ json: { shared: false } });
    if (path.endsWith("/simulation")) return route.fulfill({ json: { enabled: true, mapCompatible: true, sceneId: "map1", streamReady: true } });
    if (path.startsWith("/hubs")) return route.fulfill({ status: 503, json: {} });
    return route.fulfill({ json: path.endsWith("/positions") ? {} : [] });
  });
  return { state, requests };
}

test("Map 2 exposes four simulation slots and submits all four without physical controls", async ({ page }) => {
  const {state,requests}=await setup(page);
  state.mapKey="map2";state.physicalRobots=[];
  state.robots.push({robotCode:"R04",enabled:true,arucoId:2,headingDeg:0},{robotCode:"R05",enabled:true,arucoId:3,headingDeg:0});
  await page.goto("/simulation");
  const panel=page.getByRole("region",{name:"Simulation robot setup"});
  await expect(panel.getByRole("checkbox",{name:/Enable simulated/})).toHaveCount(4);
  await expect(panel.getByText("4 simulated robots selected")).toBeVisible();
  await panel.getByLabel("R04 facing").selectOption("-90");
  await panel.getByLabel("Simulation setup reason").fill("Four robots for four charging bays");
  await panel.getByRole("checkbox",{name:/I confirm/}).check();
  await panel.getByRole("button",{name:"Apply simulation setup"}).click();
  expect((requests[0].robots as {robotCode:string}[]).map(r=>r.robotCode)).toEqual(["R01","R02","R04","R05"]);
  await expect(panel.getByRole("group",{name:"Map 1 fleet mode"})).toHaveCount(0);
});

test("Map 1 mode buttons disable virtual bodies, link physical registration to Map 1, and can add a simulation safely",async({page})=>{
  const {requests}=await setup(page);await page.goto("/simulation");
  const panel=page.getByRole("region",{name:"Simulation robot setup"});
  await panel.getByRole("button",{name:"Physical only",exact:true}).click();
  await expect(panel.getByRole("checkbox",{name:"Enable simulated R01"})).not.toBeChecked();
  await expect(panel.getByRole("link",{name:"Add physical robot"})).toHaveAttribute("href","/admin/robots?register=PHYSICAL&warehouseId=2");
  await panel.getByRole("button",{name:"Simulation only",exact:true}).click();
  await expect(panel.getByRole("button",{name:"Simulation only",exact:true})).toHaveAttribute("aria-pressed","true");
  await expect(panel.getByRole("checkbox",{name:"Enable simulated R01"})).toBeChecked();
  await panel.getByLabel("Simulation setup reason").fill("Use only virtual robots for this demonstration");
  await panel.getByRole("checkbox",{name:/I confirm/}).check();
  await panel.getByRole("button",{name:"Apply simulation setup"}).click();
  expect(requests[0].mode).toBe("SIMULATION_ONLY");
});

test("Admin selects one virtual robot at QR4 without editing physical camera position", async ({ page }) => {
  const { requests } = await setup(page); await page.goto("/simulation");
  const panel = page.getByRole("region", { name: "Simulation robot setup" });
  await panel.getByRole("checkbox", { name: "Enable simulated R02" }).uncheck();
  await panel.getByLabel("R01 starting QR").selectOption("4");
  await panel.getByLabel("R01 facing").selectOption("-90");
  await expect(panel.getByText(/R03: QR6/)).toBeVisible();
  await expect(panel.getByRole("button", { name: "Apply simulation setup" })).toBeDisabled();
  await panel.getByLabel("Simulation setup reason").fill("Hybrid intersection demo");
  await panel.getByRole("checkbox", { name: /I confirm/ }).check();
  await panel.getByRole("button", { name: "Apply simulation setup" }).click();
  expect(requests).toHaveLength(1);
  expect(requests[0].robots).toEqual([{ robotCode: "R01", enabled: true, arucoId: 4, headingDeg: -90 }, { robotCode: "R02", enabled: false, arucoId: 4, headingDeg: -90 }]);
});

test("zero virtual robots switches every viewer to the physical 2D map after completion", async ({ page }) => {
  const { state, requests } = await setup(page); await page.goto("/simulation");
  const panel = page.getByRole("region", { name: "Simulation robot setup" });
  await panel.getByRole("checkbox", { name: "Enable simulated R01" }).uncheck();
  await panel.getByRole("checkbox", { name: "Enable simulated R02" }).uncheck();
  await panel.getByLabel("Simulation setup reason").fill("Two physical robots");
  await panel.getByRole("checkbox", { name: /I confirm/ }).check();
  await panel.getByRole("button", { name: "Apply simulation setup" }).click();
  state.robots.forEach(r => { r.enabled = false; });
  state.operation = { id: String(requests[0].requestId), state: "SUCCEEDED", message: "Camera verified", backupReady: true };
  await page.clock.fastForward(4100);
  await expect(page.getByText(/Physical-only demo selected/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Fleet map 2D" })).toHaveAttribute("aria-pressed", "true");
});

for (const role of ["Warehouse Operator", "Maintenance Technician"]) test(`${role} only sees setup and camera locations`, async ({ page }) => {
  const { requests } = await setup(page, role); await page.goto("/simulation");
  await expect(page.getByLabel("R01 starting QR")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Apply simulation setup" })).toHaveCount(0);
  expect(requests).toHaveLength(0);
});

test("active mission blocks placement", async ({ page }) => {
  const { state } = await setup(page); state.blockedReason = "Finish the active mission before arranging the simulation.";
  await page.goto("/simulation");
  await expect(page.getByLabel("R01 starting QR")).toBeDisabled();
  await expect(page.getByText(state.blockedReason)).toBeVisible();
});
