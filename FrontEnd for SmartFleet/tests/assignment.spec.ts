import { test, expect, type Page, type WebSocketRoute } from "@playwright/test";

async function setup(page: Page, mode: "list" | "empty" | "disappears" | "conflict" | "blocked" | "deferred", qrPilot=false, beforeNavigate?: () => Promise<void>) {
  let loads = 0;
  let disappeared = false;
  const assignments: any[] = [];
  const user = { userId: 42, fullName: "Test Operator", roles: ["Warehouse Operator"] };
  await page.addInitScript(user => {
    localStorage.setItem("smartfleet_access_token", "test-only");
    localStorage.setItem("smartfleet_user", JSON.stringify(user));
  }, user);
  await page.route("https://localhost:7166/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/v1/warehouse-catalog") return route.fulfill({json:{
      warehouses:[{warehouseId:1,code:"W1",name:"Warehouse",isActive:true,revision:1}],zones:[],robots:[],navigationWarehouseId:1,
      stations:[{stationId:1,warehouseId:1,zoneId:1,code:"P1",name:"Pickup",type:"PICKUP",arucoId:2,isActive:true,usable:true},
        {stationId:2,warehouseId:1,zoneId:1,code:"D1",name:"Delivery",type:"DELIVERY",arucoId:7,isActive:true,usable:true}]}});
    if (url.pathname.endsWith("/users/me")) return route.fulfill({ json: user });
    if (url.pathname === "/api/v1/notifications/inbox") return route.fulfill({ json: { items: [], unreadCount: 0, testEnabled: false } });
    if (url.pathname === '/api/v1/demo-routing/health') return route.fulfill({json:{enabled:qrPilot}});
    if (qrPilot && url.pathname === '/api/v1/navigation/map') {
      const cells:any[][]=Array.from({length:18},()=>Array.from({length:28},()=>({type:'floor'})));
      cells[3][2]={type:'qr',label:'QR04',arucoId:4};cells[3][6]={type:'qr',label:'QR07',arucoId:7};
      return route.fulfill({json:{revision:1,rows:18,columns:28,cells,links:[]}});
    }
    if (url.pathname === "/api/v1/transport-tasks") return route.fulfill({ json: [{ taskId: 1,
      taskStatus: "QUEUED", taskTrackingCode: "TASK-TEST", pickupStationName: "Pickup A",
      deliveryStationName: "Delivery B", itemDescription: "Assignment payload", priorityLevel: 2 }] });
    if (url.pathname.endsWith("/available-robots")) {
      loads++;
      expect(url.searchParams.get("includeIneligible")).toBe("true");
      if (mode === "empty") return route.fulfill({ json: [] });
      if (mode === "blocked") return route.fulfill({ json: Array.from({ length: 7 }, (_, i) => ({
        robotId: i + 1, robotCode: `R0${i + 1}`, batteryPercent: 84.84, operationalStatus: "OFFLINE",
        isEligible: false, ineligibilityReason: "This warehouse's world is inactive. The task stays queued until Admin selects its map.; Robot OFFLINE; " +
          `Robot ${i + 1} needs inspection before returning to service. ` + "Extended diagnostic information ".repeat(12),
      })) });
      const reasons = [null, null, "Battery must be at least 20%", "Robot OFFLINE", "Robot status: MAINTENANCE", "Heartbeat/telemetry missing or stale"];
      const robots = reasons.map((reason, i) => ({ robotId: i + 1, robotCode: `R0${i + 1}`,
        batteryPercent: i === 2 ? 15 : 80, connectionStatus: "ONLINE", operationalStatus: "AVAILABLE",
        isEligible: reason === null, ineligibilityReason: reason }));
      if (mode === "disappears" && disappeared) robots[0] = { ...robots[0], isEligible: false, ineligibilityReason: "Robot OFFLINE" };
      if (mode === "deferred") return route.fulfill({ json: [{ ...robots[0], isEligible: false, canAssignWhenClear: true, ineligibilityReason: "Stations occupied" }] });
      return route.fulfill({ json: robots });
    }
    if (url.pathname.endsWith("/assign") && request.method() === "POST") {
      assignments.push(request.postDataJSON());
      return route.fulfill({ status: 409, json: { detail: "Robot is OFFLINE. Reload the robot list." } });
    }
    if (url.pathname.startsWith("/hubs/")) return route.fulfill({ status: 503, json: {} });
    return route.fulfill({ json: [] });
  });
  await beforeNavigate?.();
  await page.goto("/dashboard/tasks");
  await page.getByRole("button", { name: "Assign robot to task T001", exact: true }).click();
  await expect(page.getByRole("group", { name: "Available Robot", exact: true })).toBeAttached();
  await expect(page.getByRole("button", { name: "Reload robots", exact: true })).toBeEnabled();
  return { assignments, disappear: () => { disappeared = true; }, loadCount: () => loads };
}

test("Assign shows every robot with exclusion reasons and disables ineligible choices", async ({ page }) => {
  const { assignments: posts } = await setup(page, "list");
  const choices = page.getByRole("group", { name: "Available Robot", exact: true });
  await expect(choices.getByRole("radio")).toHaveCount(6);
  await expect(page.getByText("2 eligible / 6 registered robots.", { exact: false })).toBeVisible();
  for (const id of [3, 4, 5, 6]) await expect(page.getByRole("radio", { name: `Select robot R0${id}` })).toBeDisabled();
  await page.getByText("View reasons for R06", { exact: true }).click();
  await expect(page.getByText("Heartbeat/telemetry missing or stale", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm Assignment", exact: true })).toBeDisabled();
  expect(posts).toHaveLength(0);
});

test("No available robot cannot submit an assignment", async ({ page }) => {
  const { assignments: posts } = await setup(page, "empty");
  await expect(page.getByText("No available robots for this task.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm Assignment", exact: true })).toBeDisabled();
  expect(posts).toHaveLength(0);
});

test("Robot disappearing between selection and confirmation is revalidated before POST", async ({ page }) => {
  const { assignments: posts, disappear } = await setup(page, "disappears");
  await page.getByRole("radio", { name: "Select robot R01" }).check();
  disappear();
  await page.getByRole("button", { name: "Confirm Assignment", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("no longer eligible or connected");
  await expect(page.getByRole("radio", { name: "Select robot R01" })).not.toBeChecked();
  expect(posts).toHaveLength(0);
});

test("Live robot changes refresh choices while the assignment dialog is open", async ({ page }) => {
  const sockets = new Set<WebSocketRoute>();
  const { assignments, disappear } = await setup(page, "disappears", false, async () => {
    await page.route("**/hubs/robots/negotiate?*", route => route.fulfill({ json: {
      negotiateVersion: 1, connectionId: "availability", connectionToken: "availability",
      availableTransports: [{ transport: "WebSockets", transferFormats: ["Text"] }],
    } }));
    await page.routeWebSocket(/wss:\/\/localhost:7166\/hubs\/robots\?/, socket => socket.onMessage(message => {
      if (typeof message === "string" && message.includes('"protocol"')) {
        socket.send("{}\x1e");
        sockets.add(socket);
      }
    }));
  });
  const choice = page.getByRole("radio", { name: "Select robot R01" });
  await choice.check();
  await expect.poll(() => sockets.size).toBeGreaterThanOrEqual(2);
  disappear();
  for (const socket of sockets) socket.send(JSON.stringify({ type: 1, target: "RobotUpdated",
    arguments: [{ robotId: 1, robotCode: "R01", connectionStatus: "OFFLINE" }] }) + "\x1e");
  await expect(choice).toBeDisabled();
  await expect(choice).not.toBeChecked();
  expect(assignments).toEqual([]);
});

test("Backend rejection after final selection remains an error and clears stale selection", async ({ page }) => {
  const { assignments: posts } = await setup(page, "conflict");
  await page.getByRole("radio", { name: "Select robot R01" }).check();
  await page.getByRole("button", { name: "Confirm Assignment", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Robot is OFFLINE");
  expect(posts).toEqual([{ robotId: 1 }]);
  await expect(page.getByRole("button", { name: "Confirm Assignment", exact: true })).toBeDisabled();
});

test("Reload preserves valid selection and clears a robot that became unavailable", async ({ page }) => {
  const { disappear, loadCount } = await setup(page, "disappears");
  const radio = page.getByRole("radio", { name: "Select robot R01" });
  await radio.check();
  const previousLoads = loadCount();
  await page.getByRole("button", { name: "Reload robots", exact: true }).click();
  await expect(page.getByRole("button", { name: "Reload robots", exact: true })).toBeEnabled();
  expect(loadCount()).toBeGreaterThan(previousLoads);
  await expect(radio).toBeChecked();
  disappear();
  await page.getByRole("button", { name: "Reload robots", exact: true }).click();
  await expect(radio).toBeDisabled();
  await expect(radio).not.toBeChecked();
});

test("Deferred robot remains selectable with the correct confirmation action", async ({ page }) => {
  await setup(page, "deferred");
  await page.getByRole("radio", { name: "Select robot R01" }).check();
  await expect(page.getByRole("button", { name: "Assign when clear", exact: true })).toBeEnabled();
  await expect(page.getByText("R01 selected. Task stays queued", { exact: false })).toBeVisible();
});

for (const viewport of [{ width: 390, height: 692 }, { width: 1440, height: 900 }]) {
  test(`Long robot reasons stay inside the modal at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await setup(page, "blocked");
    await expect(page.getByText("This warehouse's world is inactive.", { exact: false })).toHaveCount(1);
    for (const summary of await page.locator("dialog[open] summary").all()) await summary.click();
    const dialog = page.getByRole("dialog");
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    const confirm = page.getByRole("button", { name: "Confirm Assignment", exact: true });
    await expect(confirm).toBeInViewport();
    await expect(confirm).toBeDisabled();
    await page.screenshot({ path: testInfo.outputPath(`robot-cards-${viewport.width}.png`) });
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
  });
}

// Native dialogs have their own UA foreground color; verify rendered contrast,
// including labels/buttons that rely on inheritance rather than explicit classes.
for (const theme of ["dark", "light"]) {
  test(`Task dialogs remain readable in ${theme} mode`, async ({ page },testInfo) => {
    await page.addInitScript(theme=>localStorage.setItem('smartfleet-theme',theme),theme);
    await setup(page,"list",true);
    const checkContrast=async(selector:string)=>{
      const ratios=await page.locator(selector).evaluateAll(nodes=>nodes.map(node=>{
        // Canvas resolves Tailwind's OKLCH and composites translucent backgrounds.
        const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
        const context=canvas.getContext('2d')!;
        const luminance=(c:Uint8ClampedArray)=>{const v=[...c].slice(0,3).map(n=>{
          n/=255;return n<=.04045?n/12.92:Math.pow((n+.055)/1.055,2.4);
        });return v[0]*.2126+v[1]*.7152+v[2]*.0722;};
        const parents:Element[]=[];for(let p:Element|null=node;p;p=p.parentElement)parents.unshift(p);
        context.fillStyle='white';context.fillRect(0,0,1,1);
        for(const parent of parents){context.fillStyle=getComputedStyle(parent).backgroundColor;context.fillRect(0,0,1,1);}
        const b=luminance(context.getImageData(0,0,1,1).data);
        context.fillStyle=getComputedStyle(node).color;context.fillRect(0,0,1,1);
        const a=luminance(context.getImageData(0,0,1,1).data);
        return {text:node.textContent?.trim().slice(0,50),ratio:(Math.max(a,b)+.05)/(Math.min(a,b)+.05)};
      }));
      expect(ratios.length).toBeGreaterThan(0);
      for(const value of ratios)expect(value.ratio,`${value.text}: ${value.ratio}`).toBeGreaterThanOrEqual(4.5);
    };
    await checkContrast('dialog[open] label, dialog[open] button');
    await page.screenshot({path:testInfo.outputPath(`assign-${theme}.png`)});
    await page.getByRole('button',{name:'Cancel',exact:true}).click();
    await page.getByRole('button',{name:'Create Transport Task',exact:true}).click();
    await expect(page.getByLabel('Warehouse',{exact:true})).toBeVisible();
    await expect(page.locator('select[name="pickupStationId"]')).toBeVisible();
    await expect(page.locator('select[name="pickupArUcoId"]')).toHaveCount(0);
    await checkContrast('dialog[open] label, dialog[open] legend');
    await page.screenshot({path:testInfo.outputPath(`create-${theme}.png`)});
  });
}
