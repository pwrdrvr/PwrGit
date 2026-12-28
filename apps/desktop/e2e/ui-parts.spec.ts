import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { expectHoldsStill } from "./fixtures/holds-still";
import { buildHarness } from "./harness/build";

/** The shared parts the UI ground rules lean on, laid out by Chromium. */

const HERE = dirname(fileURLToPath(import.meta.url));
let out: string;
let app: ElectronApplication;
let page: Page;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  out = mkdtempSync(join(tmpdir(), "pwrgit-ui-parts-"));
  const html = await buildHarness("ui-parts", join(out, "dist"));
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(HERE, "harness", "electron-main.cjs")
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "640", PWRGIT_HARNESS_HEIGHT: "420" })
  });
  page = await app.firstWindow();
  await expect(page.locator(".close-button")).toBeVisible();
});

test.afterAll(async () => {
  await app?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

test("a busy button keeps its size and leaves its neighbour alone", async () => {
  await expectHoldsStill(page, [".row > button", ".neighbour"], async () => {
    await page.locator("#toggle").click();
    await expect(page.getByRole("button", { name: "Fetching…", exact: true })).toBeVisible();
  });
  // The label that is not showing is never part of the button's name.
  await expect(page.getByRole("button", { name: "Fetch", exact: true })).toHaveCount(0);

  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots !== undefined && shots !== "") {
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: join(shots, "ui-parts.png") });
  }
});

test("the close button is a 26px circle", async () => {
  const box = await page.locator(".close-button").boundingBox();
  expect([box?.width, box?.height]).toEqual([26, 26]);
});

test("a part still sliding into place is not mistaken for one that moved", async () => {
  await page.addStyleTag({ content: ".row { animation: pg-fade 600ms linear; }" });
  await expectHoldsStill(page, [".row > button"], () => page.waitForTimeout(150));
});
