import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Locator,
  type Page
} from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { expectHoldsStill } from "./fixtures/holds-still";
import { buildHarness } from "./harness/build";
import type { hiddenTagsHarness } from "./harness/hidden-tags/main";

declare global {
  interface Window {
    hiddenTagsHarness: typeof hiddenTagsHarness;
  }
}

/*
 * Upstream Tags After Moving On: the original's tags leave the sidebar, the
 * Tags tab lists them under their own chip, each remote's card carries its
 * Tags setting, and the moved-on question offers to stop taking them.
 */

let out: string;
let app: ElectronApplication;
let page: Page;

const shotsDir = process.env["PWRGIT_HARNESS_SHOTS"];
type Scene = "sidebar" | "tags" | "remotes" | "pull";

test.beforeAll(async () => {
  out = mkdtempSync(`${tmpdir()}/pwrgit-hidden-tags-harness-`);
  const html = await buildHarness("hidden-tags", `${out}/dist`);
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      fileURLToPath(new URL("./harness/electron-main.cjs", import.meta.url))
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html })
  });
  page = await app.firstWindow();
  await page.setViewportSize({ width: 1180, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => "hiddenTagsHarness" in window);
  await page.evaluate(() => window.hiddenTagsHarness.ready);
});

test.afterAll(async () => {
  await app?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

async function mount(scene: Scene, data: "before" | "after"): Promise<void> {
  await page.evaluate(([s, d]) => window.hiddenTagsHarness.mount(s as Scene, d as "before" | "after"), [scene, data]);
  if (scene === "sidebar") {
    const head = page.locator(".ref-section__head", { hasText: "Tags" });
    await head.click();
    await expect(page.locator(".ref-tag-row, .ref-section__empty").first()).toBeVisible();
  } else if (scene === "pull") {
    await page.locator('button[aria-label="Pull"]').click();
    await expect(page.locator(".pull-moved-on")).toBeVisible();
  } else {
    await expect(page.locator(scene === "tags" ? ".refs-tag-table__row[data-tag-status]" : ".refs-remotes").first()).toBeVisible();
  }
}

async function shot(target: Locator, name: string): Promise<void> {
  if (shotsDir === undefined) return;
  mkdirSync(shotsDir, { recursive: true });
  await target.screenshot({ path: join(shotsDir, `${name}.png`) });
}

const frame = (): Locator => page.locator(".shot-frame");
const browser = (): Locator => page.locator(".refs-browser");
const upstreamCard = (): Locator => page.locator(".refs-remote-card", { hasText: "acme-labs/diskhound.git" });
const target = (scene: Scene): Locator =>
  scene === "pull" ? pullShot() : scene === "sidebar" ? frame() : scene === "remotes" ? upstreamCard() : browser();
const pullShot = (): Locator => page.locator(".remote-activity-popover");

test("captures the before state", async () => {
  test.skip(shotsDir === undefined, "before shots only");
  for (const scene of ["sidebar", "tags", "remotes", "pull"] as const) {
    await mount(scene, "before");
    await shot(target(scene), `${scene}-before`);
  }
});

test("leaves the original's tags out of the sidebar and says where they went", async () => {
  await mount("sidebar", "after");
  const line = page.locator(".ref-view-all--hidden-tags");
  await expect(line).toHaveText("2 from upstream hidden");
  await expect(page.locator(".ref-section", { hasText: "Tags" })).not.toContainText("v1.5.0");
  await shot(frame(), "sidebar-after");
});

test("lists hidden tags under their own chip, with a one-time offer", async () => {
  await mount("tags", "after");
  await expect(page.locator(".refs-tag-hidden-offer")).toContainText("upstream’s tags are hidden");
  await expect(page.locator(".refs-tag-table__row", { hasText: "v1.5.0" })).toHaveCount(0);
  await shot(browser(), "tags-after");
  await page.locator(".refs-tag-filter--hidden").click();
  await expect(page.locator(".refs-tag-table__row[data-tag-status] strong")).toHaveText(["v1.5.0", "v1.0.0"]);
  await expect(page.locator(".refs-tag-pill--hidden").first()).toHaveText("upstream's · hidden");
  await shot(browser(), "tags-hidden-after");
});

test("the browser keeps its frame and tabs from tab to tab", async () => {
  await mount("tags", "after");
  const parts = [".refs-browser", ".refs-browser .close-button", ".refs-tabs > button", ".refs-search"];
  for (const name of ["Branches", "Remotes", "Watched", "Worktrees", "Tags"]) {
    await expectHoldsStill(page, parts, async () => {
      await page.locator(".refs-tabs").getByRole("button", { name: new RegExp(`^${name}`) }).click();
      await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    });
  }
});

test("gives every remote a Tags setting, and the publisher none to change", async () => {
  await mount("remotes", "after");
  const settings = page.locator(".refs-remote-card__tags");
  await expect(settings).toHaveCount(2);
  await expect(settings.nth(0)).toContainText("Published");
  await expect(settings.nth(1).locator('input[value="hide"]')).toBeChecked();
  await shot(upstreamCard(), "remotes-after");
  await shot(page.locator(".refs-remote-card", { hasText: "northwind/diskhound.git" }), "remotes-origin-after");
  await settings.nth(1).getByText("Don’t fetch").click();
  await expect(page.locator(".refs-remote-card__tags").nth(1).locator('input[value="skip"]')).toBeChecked();
  await shot(upstreamCard(), "remotes-skip-after");
});

test("offers to stop taking the original's tags when the fork moves on", async () => {
  await mount("pull", "after");
  const box = page.locator(".pull-moved-on__tags input");
  await expect(box).toBeChecked();
  await expect(page.locator(".pull-moved-on__tags")).toContainText("Hide and stop fetching acme-labs/diskhound’s tags");
  await shot(pullShot(), "pull-after");
});
