import { test, expect, type Page } from "@playwright/test";

const task = (taskId: number, priorityLevel: number, taskStatus = "QUEUED") => ({
    taskId, priorityLevel, taskStatus, pickupStationName: "Pickup", deliveryStationName: "Delivery",
    itemDescription: "Pagination test",
});
const queue = [
    task(4, 3), task(19, 3), task(1001, 3), task(9, 3),
    task(7, 2), task(15, 2), task(2, 2), task(18, 2),
    task(22, 1), task(1, 1), task(12, 1),
    task(99, 3, "CANCELLED"), task(30, 3, "CANCELLED"), task(500, 2, "CANCELLED"),
];
const completed = Array.from({ length: 12 }, (_, index) => task(101 + index, 2, "COMPLETED"));

async function setup(page: Page, initialItems = [...queue, ...completed]) {
    let items = initialItems;
    const user = { userId: 42, fullName: "Test Operator", roles: ["Warehouse Operator"] };
    await page.addInitScript(user => {
        localStorage.setItem("smartfleet_access_token", "test-only");
        localStorage.setItem("smartfleet_user", JSON.stringify(user));
    }, user);
    await page.route("https://localhost:7166/**", async route => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith("/users/me")) return route.fulfill({ json: user });
        if (path === "/api/v1/transport-tasks") return route.fulfill({ json: items });
        if (path === "/api/v1/notifications/inbox") return route.fulfill({ json: { items: [], unreadCount: 0, testEnabled: false } });
        if (path === "/api/v1/warehouse-catalog") return route.fulfill({ json: {
            warehouses: [], zones: [], stations: [], robots: [], navigationWarehouseId: null,
        } });
        if (path === "/api/v1/navigation/map") return route.fulfill({ status: 503, json: { message: "No test map" } });
        return route.fulfill({ json: [] });
    });
    await page.goto("/dashboard/tasks");
    await expect(page.getByRole("region", { name: "Task Queue", exact: true }).locator("tbody tr")).toHaveCount(10);
    return { replaceTasks: (next: typeof items) => { items = next; } };
}

const taskIds = (page: Page, section: string) =>
    page.getByRole("region", { name: section, exact: true }).locator("tbody tr td:first-child > div:first-child");

test("Priority then descending numeric ID, with cancelled tasks last across pages", async ({ page }) => {
    await setup(page);
    await expect(taskIds(page, "Task Queue")).toHaveText([
        "T1001", "T019", "T009", "T004", "T018", "T015", "T007", "T002", "T022", "T012",
    ]);
    await page.getByRole("button", { name: "Next Task Queue page", exact: true }).click();
    await expect(taskIds(page, "Task Queue")).toHaveText(["T001", "T099", "T030", "T500"]);
    await expect(page.getByRole("button", { name: "Next Task Queue page", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Previous Task Queue page", exact: true }).click();
    await expect(taskIds(page, "Task Queue")).toHaveCount(10);
});

test("Completed tasks have independent ten-row pagination", async ({ page }) => {
    await setup(page);
    await expect(taskIds(page, "Completed Tasks")).toHaveText([
        "T112", "T111", "T110", "T109", "T108", "T107", "T106", "T105", "T104", "T103",
    ]);
    await page.getByRole("button", { name: "Next Completed Tasks page", exact: true }).click();
    await expect(taskIds(page, "Completed Tasks")).toHaveText(["T102", "T101"]);
    await expect(taskIds(page, "Task Queue")).toHaveCount(10);
});

test("Filters and search reset pagination while retaining cancelled priority order", async ({ page }) => {
    await setup(page);
    await page.getByRole("button", { name: "Next Task Queue page", exact: true }).click();
    await page.getByRole("button", { name: "CANCELLED", exact: true }).click();
    await expect(taskIds(page, "Task Queue")).toHaveText(["T099", "T030", "T500"]);
    await expect(page.getByRole("button", { name: "Previous Task Queue page", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "ALL", exact: true }).click();
    await page.getByRole("button", { name: "Next Task Queue page", exact: true }).click();
    await page.getByRole("button", { name: "Next Completed Tasks page", exact: true }).click();
    await page.getByRole("textbox", { name: "Search transport tasks" }).fill("T019");
    await expect(taskIds(page, "Task Queue")).toHaveText(["T019"]);
    await expect(page.getByRole("button", { name: "Previous Task Queue page", exact: true })).toBeDisabled();
    await page.getByRole("textbox", { name: "Search transport tasks" }).fill("");
    await expect(taskIds(page, "Completed Tasks")).toHaveCount(10);
});

test("Refresh keeps the current page and clamps it when task count decreases", async ({ page }) => {
    const { replaceTasks } = await setup(page);
    await page.getByRole("button", { name: "Next Task Queue page", exact: true }).click();
    await page.getByRole("button", { name: "Reload", exact: true }).click();
    await expect(taskIds(page, "Task Queue")).toHaveText(["T001", "T099", "T030", "T500"]);
    replaceTasks([task(4, 3), ...completed]);
    await expect(page.getByRole("button", { name: "Reload", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "Reload", exact: true }).click();
    await expect(taskIds(page, "Task Queue")).toHaveText(["T004"]);
    await expect(page.getByRole("button", { name: "Previous Task Queue page", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Next Task Queue page", exact: true })).toBeDisabled();
});

test("Search matches priority without case sensitivity and preserves sorting", async ({ page }) => {
    await setup(page);
    const search = page.getByRole("textbox", { name: "Search transport tasks" });
    await search.fill("  hIgH  ");
    await expect(taskIds(page, "Task Queue")).toHaveText(["T1001", "T019", "T009", "T004", "T099", "T030"]);
    await expect(page.getByText("No completed tasks match your filters.", { exact: true })).toBeVisible();
    await search.fill("medium");
    await expect(taskIds(page, "Task Queue")).toHaveText(["T018", "T015", "T007", "T002", "T500"]);
    await expect(taskIds(page, "Completed Tasks")).toHaveCount(10);
    await search.fill("low");
    await expect(taskIds(page, "Task Queue")).toHaveText(["T022", "T012", "T001"]);
    await search.fill("");
    await expect(taskIds(page, "Task Queue")).toHaveCount(10);
});

test("Priority selector filters both tables and resets their page numbers", async ({ page }) => {
    await setup(page);
    await page.getByRole("button", { name: "Next Task Queue page", exact: true }).click();
    await page.getByRole("button", { name: "Next Completed Tasks page", exact: true }).click();
    const priority = page.getByRole("group", { name: "Priority", exact: true });
    await priority.getByText("Medium", { exact: true }).click();
    await expect(taskIds(page, "Task Queue")).toHaveText(["T018", "T015", "T007", "T002", "T500"]);
    await expect(taskIds(page, "Completed Tasks")).toHaveCount(10);
    await expect(page.getByRole("button", { name: "Previous Completed Tasks page", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Previous Task Queue page", exact: true })).toBeDisabled();
    await priority.getByText("High", { exact: true }).click();
    await expect(taskIds(page, "Task Queue")).toHaveText(["T1001", "T019", "T009", "T004", "T099", "T030"]);
    await priority.getByText("Low", { exact: true }).click();
    await expect(taskIds(page, "Task Queue")).toHaveText(["T022", "T012", "T001"]);
    await priority.getByText("All", { exact: true }).click();
    await expect(taskIds(page, "Task Queue")).toHaveCount(10);
    await expect(taskIds(page, "Completed Tasks")).toHaveCount(10);
});

test("Priority combines with queue status and existing text search", async ({ page }) => {
    await setup(page);
    const priority = page.getByRole("group", { name: "Priority", exact: true });
    await priority.getByText("High", { exact: true }).click();
    await page.getByRole("button", { name: "CANCELLED", exact: true }).click();
    await expect(taskIds(page, "Task Queue")).toHaveText(["T099", "T030"]);
    await page.getByRole("textbox", { name: "Search transport tasks" }).fill("T099");
    await expect(taskIds(page, "Task Queue")).toHaveText(["T099"]);
    await priority.getByText("Low", { exact: true }).click();
    await expect(page.getByText("No queued tasks match your filters.", { exact: true })).toBeVisible();
});

test("Priority chips support arrow-key navigation and expose their selected state", async ({ page }) => {
    await setup(page);
    const priority = page.getByRole("group", { name: "Priority", exact: true });
    const all = priority.getByRole("radio", { name: "All", exact: true });
    await expect(all).toBeChecked();
    await all.focus();
    await page.keyboard.press("ArrowRight");
    await expect(priority.getByRole("radio", { name: "High", exact: true })).toBeChecked();
    await expect(taskIds(page, "Task Queue")).toHaveText(["T1001", "T019", "T009", "T004", "T099", "T030"]);
    await page.keyboard.press("ArrowRight");
    await expect(priority.getByRole("radio", { name: "Medium", exact: true })).toBeChecked();
    await expect(taskIds(page, "Task Queue")).toHaveText(["T018", "T015", "T007", "T002", "T500"]);
});

for (const theme of ["dark", "light"]) {
    test(`Priority chips fit the toolbar in ${theme} mode`, async ({ page }, testInfo) => {
        await page.addInitScript(theme => localStorage.setItem("smartfleet-theme", theme), theme);
        if (theme === "light") await page.setViewportSize({ width: 390, height: 692 });
        await setup(page);
        const priority = page.getByRole("group", { name: "Priority", exact: true });
        await priority.getByText("High", { exact: true }).click();
        const bounds = await priority.boundingBox();
        expect(bounds).not.toBeNull();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
        expect(await priority.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`priority-${theme}.png`) });
    });
}

for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 692 }]) {
    test(`Queue page three stays in Queue with one task at ${viewport.width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize(viewport);
        const threePages = Array.from({ length: 21 }, (_, index) => task(index + 1, 2));
        await setup(page, [...threePages, ...completed]);
        const region = page.getByRole("region", { name: "Task Queue", exact: true });
        const tableScroll = region.locator("table").locator("..");
        await expect(taskIds(page, "Task Queue")).toHaveCount(10);
        await page.evaluate(async () => { await document.fonts.ready; });
        const height = await region.evaluate(element => element.getBoundingClientRect().height);
        const next = page.getByRole("button", { name: "Next Task Queue page", exact: true });
        await tableScroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
        await next.click();
        await expect(taskIds(page, "Task Queue")).toHaveCount(10);
        await expect.poll(() => tableScroll.evaluate(element => element.scrollTop)).toBe(0);
        await next.click();
        await expect(taskIds(page, "Task Queue")).toHaveText(["T001"]);
        expect(await region.evaluate(element => element.getBoundingClientRect().height)).toBeCloseTo(height, 0);
        await expect(page.getByRole("heading", { name: "Task Queue", exact: true })).toBeInViewport();
        await expect(page.getByRole("heading", { name: "Task Queue", exact: true })).toBeFocused();
        await expect(page.getByRole("heading", { name: "Completed Tasks", exact: true })).not.toBeInViewport();
        await expect(taskIds(page, "Completed Tasks")).toHaveCount(10);
        await page.screenshot({ path: testInfo.outputPath("queue-page-three.png") });
        await page.getByRole("button", { name: "Previous Task Queue page", exact: true }).click();
        await expect(taskIds(page, "Task Queue")).toHaveCount(10);
        await expect(page.getByRole("heading", { name: "Task Queue", exact: true })).toBeInViewport();
        await page.getByRole("button", { name: "Next Completed Tasks page", exact: true }).click();
        await expect(taskIds(page, "Completed Tasks")).toHaveText(["T102", "T101"]);
        await expect(page.getByRole("heading", { name: "Completed Tasks", exact: true })).toBeInViewport();
        await expect(taskIds(page, "Task Queue")).toHaveCount(10);
    });
}
