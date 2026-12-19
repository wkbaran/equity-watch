import { expect, test } from "@playwright/test";

let errors: string[] = [];

test.beforeEach(async ({ page }) => {
  await page.request.get("/__reset");
  errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()}`);
  });
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

test("lists automatic changes by day, today open and every earlier day collapsed", async ({ page }) => {
  await page.goto("/#/");
  // The rail counts today's changes from any view.
  await expect(page.locator("#nav-log-count")).toHaveText("2");
  await page.locator('[data-nav="log"]').click();
  await expect(page.locator("#view-log")).toBeVisible();
  await expect(page.locator('[data-nav="log"]')).toHaveAttribute("aria-current", "page");

  const days = page.locator("#log details.log-day");
  await expect(days).toHaveCount(3);
  await expect(days.nth(0).locator("summary")).toContainText("Today");
  await expect(days.nth(0).locator("summary")).toContainText("2 changes");
  await expect(days.nth(0)).toHaveJSProperty("open", true);
  await expect(days.nth(1)).toHaveJSProperty("open", false);
  await expect(days.nth(2)).toHaveJSProperty("open", false);
  await expect(days.nth(1).locator(".log-row")).toBeHidden();

  const follow = days.nth(0).locator(".log-row").first();
  await expect(follow).toContainText("MSFT");
  await expect(follow.locator(".tag")).toHaveText("followed price");
  await expect(follow).toContainText("Followed price down: 400 → 372.5.");
  await expect(days.nth(0).locator(".log-row").nth(1).locator(".tag")).toHaveText("purchase");
});

test("an opened day stays open through a poll, and a row links to its alert", async ({ page }) => {
  await page.goto("/#/log");
  const days = page.locator("#log details.log-day");
  await days.nth(1).locator("summary").click();
  await expect(days.nth(1).locator(".log-row")).toContainText("Added a starting alert at 280");
  await expect(days.nth(1).locator(".log-row .tag")).toHaveText("new position");
  // poll() runs on visibilitychange; it re-reads log.json and re-renders.
  const reread = page.waitForResponse((r) => r.url().endsWith("/log.json"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await reread;
  await expect(days.nth(1)).toHaveJSProperty("open", true);

  await days.nth(0).locator(".log-row").first().getByRole("link", { name: "Alert" }).click();
  await expect(page).toHaveURL(/#\/alert\//);
  await expect(page.locator("#drawer-body")).toContainText("MSFT");
});
