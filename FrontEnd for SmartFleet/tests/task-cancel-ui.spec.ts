import { test, expect, type Page } from "@playwright/test";

async function setup(page: Page, mode: "success" | "error" | "slow" = "success") {
    const user = { userId: 42, fullName: "Operator", roles: ["Warehouse Operator"] };
    let tasks = ["QUEUED", "PENDING", "CRITICAL", "UNKNOWN", "EXECUTING"].map((taskStatus, index) => ({
        taskId: index + 1, taskStatus, priorityLevel: 2, pickupStationName: "Pickup A", deliveryStationName: "Delivery B",
    }));
    const calls: Record<string, unknown>[] = [];
    let finish = () => {};
    await page.addInitScript(user => {
        localStorage.setItem("smartfleet_access_token", "test-only");
        localStorage.setItem("smartfleet_user", JSON.stringify(user));
    }, user);
    await page.route("https://localhost:7166/**", async route => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith("/users/me")) return route.fulfill({ json: user });
        if (path === "/api/v1/transport-tasks") return route.fulfill({ json: tasks });
        if (path === "/api/v1/task-interventions/1/cancel") {
            calls.push(route.request().postDataJSON());
            if (mode === "slow") await new Promise<void>(resolve => { finish = resolve; });
            if (mode === "error") return route.fulfill({ status: 409, json: { message: "Robot is carrying a load. Request Maintenance cancellation." } });
            tasks = tasks.map(task => task.taskId === 1 ? { ...task, taskStatus: "CANCELLED" } : task);
            return route.fulfill({ json: { message: "Cancellation saved." } });
        }
        if (path === "/api/v1/notifications/inbox") return route.fulfill({ json: { items: [], unreadCount: 0, testEnabled: false } });
        if (path === "/api/v1/warehouse-catalog") return route.fulfill({ json: { warehouses: [], zones: [], stations: [], robots: [], navigationWarehouseId: null } });
        if (path === "/api/v1/navigation/map") return route.fulfill({ status: 503, json: {} });
        return route.fulfill({ json: [] });
    });
    await page.goto("/dashboard/tasks");
    await expect(page.getByRole("button", { name: "Cancel task T001", exact: true })).toBeVisible();
    return { calls, finish: () => finish() };
}

async function openCancel(page: Page) {
    await page.getByRole("button", { name: "Cancel task T001", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Cancel Task / T001", exact: true });
    await expect(dialog).toBeVisible();
    return dialog;
}

test("Hidden filter choices do not remove their tasks from ALL", async ({ page }) => {
    await setup(page);
    for (const label of ["PENDING", "CRITICAL", "UNKNOWN", "EXECUTING"]) {
        await expect(page.getByRole("button", { name: label, exact: true })).toHaveCount(0);
    }
    for (const label of ["ALL", "QUEUED", "ASSIGNED", "REDISPATCHING", "FAILED", "CANCELLED"]) {
        await expect(page.getByRole("button", { name: label, exact: true })).toBeVisible();
    }
    await expect(page.getByRole("region", { name: "Task Queue", exact: true }).locator("tbody tr")).toHaveCount(5);
});

test("Cancellation requires a reason and submits the existing intervention API", async ({ page }) => {
    const { calls } = await setup(page);
    page.on("dialog", dialog => { throw new Error(`Unexpected native prompt: ${dialog.type()}`); });
    const dialog = await openCancel(page);
    const reason = page.getByRole("textbox", { name: "Cancellation reason", exact: true });
    await expect(reason).toBeFocused();
    const confirm = page.getByRole("button", { name: "Confirm cancellation", exact: true });
    await expect(confirm).toBeDisabled();
    await reason.fill("   ");
    await expect(confirm).toBeDisabled();
    await reason.fill("  Delivery no longer required  ");
    await confirm.click();
    await expect(dialog).not.toBeVisible();
    await expect(page.getByRole("button", { name: "Requeue task T001", exact: true })).toBeVisible();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ reason: "Delivery no longer required", physicalSafetyConfirmed: false });
});

test("Backend rejection stays inside the modal and keeps the entered reason", async ({ page }) => {
    const { calls } = await setup(page, "error");
    await openCancel(page);
    await page.getByRole("textbox", { name: "Cancellation reason", exact: true }).fill("Cancel delivery");
    await page.getByRole("button", { name: "Confirm cancellation", exact: true }).click();
    await expect(page.getByRole("alert")).toContainText("Robot is carrying a load");
    await expect(page.getByRole("textbox", { name: "Cancellation reason", exact: true })).toHaveValue("Cancel delivery");
    expect(calls).toHaveLength(1);
});

test("Backdrop retains the form, keyboard focus stays in the dialog, and Escape closes it", async ({ page }) => {
    const { calls } = await setup(page);
    const dialog = await openCancel(page);
    await page.getByRole("textbox", { name: "Cancellation reason", exact: true }).fill("Keep this draft");
    await page.mouse.click(5, 5);
    await expect(dialog).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Cancellation reason", exact: true })).toHaveValue("Keep this draft");
    for (let index = 0; index < 7; index++) {
        await page.keyboard.press("Tab");
        expect(await dialog.evaluate(node => node.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).not.toBeVisible();
    expect(calls).toHaveLength(0);
});

test("Cancellation cannot be submitted twice or dismissed while saving", async ({ page }) => {
    const { calls, finish } = await setup(page, "slow");
    const dialog = await openCancel(page);
    await page.getByRole("textbox", { name: "Cancellation reason", exact: true }).fill("Cancel delivery");
    await page.getByRole("button", { name: "Confirm cancellation", exact: true }).click();
    await expect.poll(() => calls.length).toBe(1);
    await expect(page.getByRole("button", { name: "Cancelling...", exact: true })).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Close", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    finish();
    await expect(dialog).not.toBeVisible();
    expect(calls).toHaveLength(1);
});

for (const theme of ["light", "dark"]) {
    test(`Cancellation modal and shared font are consistent in ${theme} mode`, async ({ page }, testInfo) => {
        await page.addInitScript(theme => localStorage.setItem("smartfleet-theme", theme), theme);
        if (theme === "light") await page.setViewportSize({ width: 390, height: 692 });
        await setup(page);
        const dialog = await openCancel(page);
        const families = await page.locator("#root button, #root textarea, #root .font-mono, #root svg text")
            .evaluateAll(nodes => nodes.map(node => getComputedStyle(node).fontFamily));
        expect(families.length).toBeGreaterThan(0);
        for (const family of families) expect(family).toContain("Inter");
        const confirm = dialog.getByRole("button", { name: "Confirm cancellation", exact: true });
        await expect(confirm).toBeInViewport();
        await confirm.hover();
        await expect(confirm).toHaveCSS("background-color", "rgb(185, 28, 28)");
        expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`cancel-${theme}.png`) });
    });
}
