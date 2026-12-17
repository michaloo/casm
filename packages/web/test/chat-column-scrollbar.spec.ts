import { testHome } from "./config.ts";
import { readFileSync } from "node:fs";
import { test, expect } from "./fixtures.ts";

// Headless Chromium hides scrollbars; draw the classic, space-taking kind.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

test("desktop chat width resizes, stays aligned and persists the classic setting", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Chromium draws classic scrollbars here");
  await page.setViewportSize({ width: 900, height: 812 });
  await page.goto("/");
  await page.getByLabel("Server token").fill(readFileSync(`${testHome}/web-token`, "utf8"));
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await page.getByRole("button", { name: /Agent 00/ }).click();
  await expect(page.locator(".item").last()).toBeVisible();
  const scroller = page.locator("[data-virtuoso-scroller]");
  expect(await scroller.evaluate((el) => el.offsetWidth - el.clientWidth)).toBeGreaterThan(0);
  const edges = (selector: string) => page.locator(selector).last().evaluate((el) => {
    const box = el.getBoundingClientRect();
    return [Math.round(box.left * 2) / 2, Math.round(box.right * 2) / 2];
  });
  const composerWidth = async () => {
    const [left, right] = await edges(".composer");
    return right - left;
  };
  await expect.poll(() => edges(".composer")).toEqual(await edges(".item"));
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(() => composerWidth()).toBeGreaterThan(850);
  await expect.poll(() => edges(".composer")).toEqual(await edges(".item"));
  await expect(page.locator("main.chat")).toHaveAttribute("data-gutter", "wide");
  const widthAt1440 = await composerWidth();
  await page.setViewportSize({ width: 1920, height: 900 });
  await expect.poll(() => composerWidth()).toBeGreaterThan(widthAt1440 + 400);

  const dialog = page.getByRole("dialog", { name: "This device" });
  const control = (mode: string) => dialog.getByRole("radio", { name: new RegExp("^" + mode) });
  await page.getByRole("button", { name: "This device" }).click();
  await expect(control("Wide")).toBeChecked();
  await control("Classic").check();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect.poll(() => composerWidth()).toBe(630);
  await expect.poll(() => edges(".composer")).toEqual(await edges(".item"));
  await expect(page.locator("main.chat")).toHaveAttribute("data-gutter", "wide");

  await page.reload();
  await expect.poll(() => composerWidth()).toBe(630);
  await page.getByRole("button", { name: "This device" }).click();
  await expect(control("Classic")).toBeChecked();
  await control("Wide").check();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect.poll(() => composerWidth()).toBeGreaterThan(widthAt1440 + 400);
});
