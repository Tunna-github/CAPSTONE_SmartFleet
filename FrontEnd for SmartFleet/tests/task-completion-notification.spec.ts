import { expect, test } from "@playwright/test";

test("A new completed task shows a mission link alongside urgent alerts", async ({ page }) => {
    const user = { userId: 7, fullName: "Demo operator", roles: ["Warehouse Operator"] };
    await page.addInitScript(value => {
        localStorage.setItem("smartfleet_access_token", "test-only");
        localStorage.setItem("smartfleet_user", JSON.stringify(value));
    }, user);
    const completed = {
        notificationId: 1, isRead: false, title: "R01 · T013 · Task completed",
        message: "Delivery was verified and the robot confirmed completion.",
        severity: "INFO", createdAt: "2026-12-21T01:00:00Z", relatedMissionId: 42,
    };
    let items = [completed];
    await page.route("https://localhost:7166/**", route => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith("/users/me")) return route.fulfill({ json: user });
        if (path === "/api/v1/notifications/inbox") return route.fulfill({ json: { items, unreadCount: items.length } });
        if (path.startsWith("/hubs")) return route.fulfill({ status: 503 });
        return route.fulfill({ json: [] });
    });
    await page.goto("/dashboard/tasks");
    await expect(page.getByRole("button", { name: "Notifications, 1 unread" })).toBeVisible();
    await expect(page.getByText(completed.title, { exact: true })).toBeHidden();

    const newCompletion = { ...completed, notificationId: 2, relatedMissionId: 43, title: "R01 · T014 · Task completed" };
    const failure = { ...completed, notificationId: 3, severity: "ERROR", title: "R02 · T015 · Mission failed" };
    const assignment = { ...completed, notificationId: 4, title: "R03 · T016 · Task assigned" };
    items = [assignment, failure, newCompletion, completed];
    const completion = page.getByRole("article").filter({ hasText: newCompletion.title });
    await expect(completion.getByRole("status")).toContainText(newCompletion.message);
    await expect(completion.getByRole("link", { name: "Open mission" })).toHaveAttribute("href", "/missions/43");
    await expect(page.getByRole("alert").filter({ hasText: failure.title })).toBeVisible();
    await expect(page.getByText(assignment.title, { exact: true })).toBeHidden();
    await completion.getByRole("button", { name: "Dismiss completion" }).click();
    await expect(completion).toHaveCount(0);
    await page.getByRole("button", { name: "Notifications, 4 unread" }).click();
    await expect(page.getByRole("dialog", { name: "Notifications" }).getByText(newCompletion.title)).toBeVisible();
});
