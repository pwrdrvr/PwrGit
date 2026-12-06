import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";

/**
 * The Remove repository dialog's frame, against a Vite build of the real
 * dialog (`harness/remove-repo`) reviewing a repository with many loose
 * branches.
 *
 * The promise: **once every row is answered, the list keeps room to read and
 * change those answers, and the Remove button stays on screen**, however many
 * branches there are and however short the window. The discard warning used to
 * list every branch, grew with each one, and as the list's flex share it
 * squeezed the list to a sliver (27 branches left one row visible at 860px).
 *
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes the 27-branch case as a PNG.
 */

const HERE = dirname(fileURLToPath(import.meta.url));

type Rect = { top: number; bottom: number; height: number } | null;
type Frame = {
  viewportHeight: number;
  dialog: Rect;
  list: Rect;
  listClientHeight: number;
  discards: Rect;
  gate: Rect;
  button: Rect;
  undecided: boolean;
};
type Harness = {
  ready: Promise<void>;
  mount: (options: { branches: number }) => void;
  measure: () => Frame;
};

const POLL_MS = 25;

const harness = <T,>(page: Page, run: (h: Harness, arg: unknown) => T, arg?: unknown): Promise<T> =>
  page.evaluate(
    ([source, a]) => {
      const fn = new Function("h", "arg", `return (${source})(h, arg);`) as (h: unknown, arg: unknown) => T;
      return fn((window as unknown as { __harness: Harness }).__harness, a);
    },
    [run.toString(), arg] as const
  );

async function resize(app: ElectronApplication, page: Page, height: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, h) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1360, h);
  }, height);
  await page.waitForFunction((h) => window.innerHeight === h, height, { polling: POLL_MS });
}

/** Answer every at-risk row with Discard: the bulk button where the dialog
 *  has one, else one click per row (how the dialog had to be answered). */
async function discardEverything(page: Page): Promise<void> {
  const all = page.getByRole("button", { name: "Discard all" });
  if ((await all.count()) > 0) {
    await all.click();
    return;
  }
  const radios = page.locator('.remove-repo__choice [role="radio"]', { hasText: /^Discard$/ });
  const n = await radios.count();
  for (let i = 0; i < n; i++) await radios.nth(i).click();
}

test.describe("Remove repository dialog layout (harness)", () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    const out = mkdtempSync(join(tmpdir(), "pwrgit-remove-repo-"));
    const html = await buildHarness("remove-repo", join(out, "dist"));
    app = await electron.launch({
      args: [
        "--disable-accelerated-video-decode",
        "--disable-accelerated-video-encode",
        ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
        join(HERE, "harness/electron-main.cjs")
      ],
      env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "1360", PWRGIT_HARNESS_HEIGHT: "860" })
    });
    page = await app.firstWindow();
    await page.waitForFunction(() => "__harness" in window, undefined, { polling: POLL_MS });
    await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.ready);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  for (const height of [640, 860, 1100]) {
    for (const branches of [0, 3, 27, 80]) {
      test(`${branches} loose branches at ${height}px: the list keeps its room once everything is answered`, async () => {
        await resize(app, page, height);
        await harness(page, (h, arg) => h.mount(arg as { branches: number }), { branches });
        await page.locator(".remove-repo__list").waitFor();
        await discardEverything(page);
        await page.locator(".remove-repo__gate input").fill("harborapi");

        const frame = await harness(page, (h) => h.measure());
        expect(frame.undecided).toBe(false);
        // The list is never squeezed below a few rows' worth of space…
        expect(frame.listClientHeight).toBeGreaterThanOrEqual(Math.min(200, Math.floor(height * 0.22)));
        // …the warning does not grow with the branch count…
        expect(frame.discards!.height).toBeLessThanOrEqual(90);
        // …and the gate and the button stay inside the dialog and the window.
        expect(frame.button!.bottom).toBeLessThanOrEqual(frame.dialog!.bottom);
        expect(frame.dialog!.bottom).toBeLessThanOrEqual(height);
        expect(frame.gate!.bottom).toBeLessThanOrEqual(frame.button!.top);
        await expect(page.locator(".modal__create--danger")).toBeEnabled();

        const shots = process.env["PWRGIT_HARNESS_SHOTS"];
        if (shots && branches === 27 && height === 860) {
          mkdirSync(shots, { recursive: true });
          await page.mouse.move(0, 0);
          await page.screenshot({ path: join(shots, "remove-repo-27-branches.png") });
        }
      });
    }
  }
});
