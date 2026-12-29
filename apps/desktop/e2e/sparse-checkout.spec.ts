import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page
} from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { expectHoldsStill } from "./fixtures/holds-still";
import { buildHarness } from "./harness/build";
import type { sparseHarness } from "./harness/sparse-checkout/main";

declare global {
  interface Window {
    sparseHarness: typeof sparseHarness;
  }
}

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN = join(HERE, "harness", "electron-main.cjs");

let out: string;
let app: ElectronApplication;
let page: Page;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  out = mkdtempSync(join(tmpdir(), "pwrgit-sparse-harness-"));
  const html = await buildHarness("sparse-checkout", join(out, "dist"));
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      MAIN
    ],
    env: cleanEnv({
      PWRGIT_HARNESS_HTML: html,
      PWRGIT_HARNESS_WIDTH: "860",
      PWRGIT_HARNESS_HEIGHT: "700"
    })
  });
  page = await app.firstWindow();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => "sparseHarness" in window);
  await page.evaluate(() => window.sparseHarness.ready);
});

test.afterAll(async () => {
  await app?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

async function settleHeader() {
  await page.locator(".wt-header__state").evaluate(
    (box) =>
      new Promise<void>((resolve) => {
        const observer = new ResizeObserver(() => {
          observer.disconnect();
          requestAnimationFrame(() => resolve());
        });
        observer.observe(box);
      })
  );
}

test("SparseCheckoutChip stays visible at wide widths and steps out via fit-no-lfs at narrow widths without overflowing WorktreeHeader", async () => {
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots) mkdirSync(shots, { recursive: true });

  // Normal full checkout (baseline "before"-equivalent look with no sparse chip)
  await page.evaluate(() =>
    window.sparseHarness.render({ headerWidth: 760, headerMode: "normal", dialogScene: "none" })
  );
  await settleHeader();
  if (shots) {
    await page.getByTestId("header-box").screenshot({ path: join(shots, "header-normal.png") });
  }
  const normalGeo = await page.evaluate(() => window.sparseHarness.headerGeometry());
  expect(normalGeo?.chipVisible).toBe(false);
  expect(normalGeo?.overflowPx).toBeLessThanOrEqual(0.5);

  // Wide header with large-checkout warning chip
  await page.evaluate(() =>
    window.sparseHarness.render({ headerWidth: 760, headerMode: "large", dialogScene: "none" })
  );
  await expect(page.locator(".sparse-chip")).toHaveText("large checkout");
  await settleHeader();
  if (shots) {
    await page.getByTestId("header-box").screenshot({ path: join(shots, "header-large.png") });
  }
  const wideLarge = await page.evaluate(() => window.sparseHarness.headerGeometry());
  expect(wideLarge?.chipVisible).toBe(true);
  expect(wideLarge?.overflowPx).toBeLessThanOrEqual(0.5);

  // Wide header with active sparse cone chip
  await page.evaluate(() =>
    window.sparseHarness.render({ headerWidth: 760, headerMode: "cone", dialogScene: "none" })
  );
  await expect(page.locator(".sparse-chip")).toHaveText("sparse · 2 dirs");
  await settleHeader();
  if (shots) {
    await page.getByTestId("header-box").screenshot({ path: join(shots, "header-cone.png") });
  }
  const wideCone = await page.evaluate(() => window.sparseHarness.headerGeometry());
  expect(wideCone?.chipVisible).toBe(true);
  expect(wideCone?.overflowPx).toBeLessThanOrEqual(0.5);

  // Narrow header: `.sparse-chip` must step out before the row overflows.
  await page.evaluate(() =>
    window.sparseHarness.render({ headerWidth: 330, headerMode: "cone", dialogScene: "none" })
  );
  await expect(page.locator(".sparse-chip")).toBeAttached();
  await settleHeader();
  const narrowCone = await page.evaluate(() => window.sparseHarness.headerGeometry());
  expect(narrowCone?.steps).toContain("fit-no-lfs");
  expect(narrowCone?.chipVisible).toBe(false);
  expect(narrowCone?.overflowPx).toBeLessThanOrEqual(0.5);
});

test("SparseCheckoutDialog configure and review steps render without overflow or clipped footer controls", async () => {
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots) mkdirSync(shots, { recursive: true });

  await page.evaluate(() =>
    window.sparseHarness.render({ headerWidth: 760, headerMode: "large", dialogScene: "configure" })
  );
  await expect(page.getByText("Large checkout")).toBeVisible();

  // Expand manifests -> manifests/p and select manifests/p/AcmeCorp + packages/cli
  await page.getByLabel("Expand manifests").click();
  await page.getByLabel("Expand manifests/p").click();
  await page.getByText("AcmeCorp", { exact: true }).click();
  await page.getByLabel("Expand packages").click();
  await page.getByText("cli", { exact: true }).click();
  await expect(page.getByText("Selected folders (2)")).toBeVisible();

  const configureGeo = await page.evaluate(() => window.sparseHarness.dialogGeometry());
  expect(configureGeo?.horizontalOverflowPx).toBeLessThanOrEqual(1);
  expect(configureGeo?.dialogInsideStage).toBe(true);
  expect(configureGeo?.footerInsideDialog).toBe(true);
  expect(configureGeo?.clippedButtons).toEqual([]);
  if (shots) {
    await page.locator(".sparse-dialog__body").evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.getByTestId("dialog-stage").screenshot({ path: join(shots, "dialog-configure.png") });
  }

  // Advance to Review step
  await expectHoldsStill(page, [".sparse-dialog", ".sparse-dialog .close-button", ".sparse-dialog .modal__actions"], async () => {
    await page.getByRole("button", { name: "Review change" }).click();
    await expect(page.getByText("Full checkout → Selected folders")).toBeVisible();
  });
  await expect(page.getByText("packages/core/.env")).toBeVisible();

  const reviewGeo = await page.evaluate(() => window.sparseHarness.dialogGeometry());
  expect(reviewGeo?.horizontalOverflowPx).toBeLessThanOrEqual(1);
  expect(reviewGeo?.dialogInsideStage).toBe(true);
  expect(reviewGeo?.footerInsideDialog).toBe(true);
  expect(reviewGeo?.clippedButtons).toEqual([]);
  if (shots) {
    await page.getByTestId("dialog-stage").screenshot({ path: join(shots, "dialog-review.png") });
  }
});
