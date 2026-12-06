import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";

type Metrics = { cls: number; submitMoved: number; heights: number[]; mountedAt: number | null };
type Harness = {
  ready: Promise<void>;
  mount: (variant: string, theme: string) => void;
  metrics: () => Metrics;
};
const ready = (page: Page) =>
  page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.ready);
const mount = (page: Page, variant: string) =>
  page.evaluate((v) => (window as unknown as { __harness: Harness }).__harness.mount(v, "light"), variant);
const metrics = (page: Page) =>
  page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.metrics());

/**
 * Fork… on a checkout, against a forge that answers accounts at 1.5s and the
 * preflight at 2.2s (`harness/fork-dialog-open`, a Vite build of the real
 * dialog, contrived data). Opened the App's way — `repo:forkDialogPrepare`
 * first, then the dialog with its answer — the first frame is the last: no
 * layout shift, the Fork button never moves, the dialog never changes height.
 * `fill` is the dialog asking for each part itself, kept as the comparison.
 *
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes a filmstrip of each variant (0.2s,
 * 1.2s, 1.7s, 2.5s and 4s after Fork… was pressed) for a PR's before/after.
 * The dialog asking for itself asks the preflight only once accounts are in,
 * so its last answer lands at 1.5s + 2.2s.
 */
test("Fork… opens drawn once from its prepared answer", async () => {
  test.setTimeout(180_000);
  const out = mkdtempSync(join(tmpdir(), "pwrgit-fork-dialog-open-"));
  const html = await buildHarness("fork-dialog-open", join(out, "dist"));
  const app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(dirname(fileURLToPath(import.meta.url)), "harness/electron-main.cjs")
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "1000", PWRGIT_HARNESS_HEIGHT: "1000" })
  });
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots) mkdirSync(shots, { recursive: true });
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(() => "__harness" in window);
    await ready(page);

    const results: Record<string, Metrics> = {};
    for (const variant of ["fill", "prepared"]) {
      await page.mouse.move(999, 999);
      const pressed = Date.now();
      await mount(page, variant);
      for (const at of [200, 1200, 1700, 2500, 4000]) {
        await page.waitForTimeout(Math.max(0, pressed + at - Date.now()));
        if (shots) await page.screenshot({ path: join(shots, `${variant}-${String(at).padStart(4, "0")}ms.png`) });
      }
      await page.waitForTimeout(400);
      results[variant] = await metrics(page);
    }
    console.log(`fork-dialog-open metrics: ${JSON.stringify(results)}`);

    const prepared = results["prepared"]!;
    expect(prepared.mountedAt).not.toBeNull();
    expect(prepared.cls).toBe(0);
    expect(prepared.submitMoved).toBe(0);
    expect(prepared.heights).toHaveLength(1);
    // The opened dialog is the finished one: accounts, the fork's name and
    // the in-place plan are all on screen.
    await expect(page.locator(".clone-protocol")).toHaveCount(3);
    await expect(page.locator("#fork-name")).toHaveValue("rocket");
    await expect(page.locator(".clone-dialog")).toContainText("Where pushes go");
    await expect(page.locator(".clone-dialog__submit")).toBeEnabled();

    // The seed is selected, so one paste replaces it, and the search's answer
    // is picked without a click: the primary button is ready.
    const source = page.locator("#fork-source");
    await expect(source).toBeFocused();
    expect(await source.evaluate((input: HTMLInputElement) =>
      [input.selectionStart, input.selectionEnd, input.value.length])).toEqual([0, 17, 17]);
    await page.keyboard.insertText("northwind/comet");
    await expect(source).toHaveValue("northwind/comet");
    await expect(page.locator(".clone-source-row.is-picked")).toContainText("northwind/comet");
    await expect(page.locator(".clone-dialog__submit")).toHaveText("Fork & clone");
    // The fork's name follows the new source as it is picked.
    await expect(page.locator("#fork-name")).toHaveValue("comet");
    await expect(page.locator(".clone-dialog__submit")).toBeEnabled();
    if (shots) await page.locator(".clone-dialog").screenshot({ path: join(shots, "paste.png") });
  } finally {
    await app.close();
  }
});
