import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { expectHoldsStill } from "./fixtures/holds-still";
import { buildHarness } from "./harness/build";
import type { View } from "./harness/settings-panes/main";

const VIEWS: View[] = ["updates", "profiles", "profiles-unset", "agents", "experimental", "diagnostics", "about", "consent"];

let out: string;
let app: ElectronApplication;
let page: Page;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  out = mkdtempSync(join(tmpdir(), "pwrgit-settings-panes-"));
  const html = await buildHarness("settings-panes", join(out, "dist"));
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(dirname(fileURLToPath(import.meta.url)), "harness/electron-main.cjs")
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "980", PWRGIT_HARNESS_HEIGHT: "760", TZ: "America/Los_Angeles" })
  });
  page = await app.firstWindow();
  await page.waitForFunction(() => "__harness" in window);
  await page.evaluate(() => (window as unknown as { __harness: { ready: Promise<void> } }).__harness.ready);
});

test.afterAll(async () => {
  await app?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

const mount = async (view: View, theme = "light"): Promise<void> => {
  await page.evaluate(
    ([v, t]) =>
      (window as unknown as { __harness: { mount: (view: string, theme: string) => void } }).__harness.mount(v!, t!),
    [view, theme]
  );
  await page.waitForTimeout(250);
};

test("every pane stays inside the window", async () => {
  test.setTimeout(120_000);
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots) mkdirSync(shots, { recursive: true });
  for (const view of VIEWS) {
    await mount(view);
    const pane = page.locator(view === "consent" ? "#root" : ".settings-content");
    const overflow = await pane.evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow, view).toBeLessThanOrEqual(0);
    if (shots) {
      const height = view === "consent" ? 700 : await pane.evaluate((el) => el.scrollHeight + 60);
      await app.evaluate(({ BrowserWindow }, h) => BrowserWindow.getAllWindows()[0]?.setContentSize(980, h), Math.max(760, height));
      await page.waitForTimeout(150);
      await page.screenshot({ path: join(shots, `${view}.png`) });
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(980, 760));
    }
  }
});

test("collapsing a long pane moves nothing sideways when its scrollbar goes", async () => {
  await mount("profiles");
  const pane = page.locator(".settings-content");
  const scrolls = () => pane.evaluate((el) => el.scrollHeight > el.clientHeight);
  expect(await scrolls()).toBe(true);
  await expectHoldsStill(page, [".settings-head h1", ".settings-head__action button"], async () => {
    await page.getByRole("button", { name: "Collapse all" }).click();
    await expect.poll(scrolls).toBe(false);
  });
});

test("a finished download moves neither Check now nor anything above it", async () => {
  await mount("updates");
  await expect(page.locator(".settings-slot")).toHaveCount(4);
  await expectHoldsStill(
    page,
    [".settings-nav", ".settings-content h1, .settings-content h2", ".settings-slot", ".settings-update-channel > button"],
    async () => {
      await page.evaluate(() =>
        (window as unknown as { __harness: { update: (status: object) => void } }).__harness.update({
          status: "downloaded",
          version: "0.62.0"
        })
      );
      await page.getByRole("button", { name: "Restart to update (0.62.0)" }).waitFor();
    }
  );
});
