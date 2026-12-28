import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";

/**
 * Which dialog Chromium paints on top, in the real App over a fake bridge
 * (`harness/modal-stacking`, hidden window, contrived data). The orderings are
 * swept in jsdom by `App.modal-stacking.model.test.tsx`; this checks the part it
 * has to assume, that z-index and document order decide the paint.
 *
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes each settled state as a PNG there.
 */

type Harness = {
  ready: Promise<void>;
  emit: (name: string, payload?: unknown) => void;
  confirm: () => void;
};
const HERE = dirname(fileURLToPath(import.meta.url));
let out: string;
let html: string;
let app: ElectronApplication;
let page: Page;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  out = mkdtempSync(join(tmpdir(), "pwrgit-modal-stacking-"));
  html = await buildHarness("modal-stacking", join(out, "dist"));
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(HERE, "harness", "electron-main.cjs")
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "1180", PWRGIT_HARNESS_HEIGHT: "760" })
  });
  page = await app.firstWindow();
});

test.afterAll(async () => {
  await app?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

test.beforeEach(async () => {
  await page.reload();
  await page.waitForFunction(() => "__harness" in window);
  await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.ready);
  await expect(page.locator(".app-body")).toBeVisible();
  await expect(page.locator(".sidebar-toolbar")).toBeVisible();
});

const emit = (name: string): Promise<void> =>
  page.evaluate((event) => (window as unknown as { __harness: Harness }).__harness.emit(event), name);
const confirm = (): Promise<void> =>
  page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.confirm());

/** The modal drawn at the middle of `selector`, by its accessible name. */
const drawnAt = (selector: string): Promise<string | null | undefined> =>
  page.locator(selector).evaluate((el) => {
    const box = el.getBoundingClientRect();
    return document
      .elementFromPoint(box.left + box.width / 2, box.top + 12)
      ?.closest("[aria-modal]")
      ?.getAttribute("aria-label");
  });

async function shoot(name: string): Promise<void> {
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots === undefined || shots === "") return;
  mkdirSync(shots, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

async function openClone(): Promise<void> {
  await page.locator(".sidebar-toolbar button").first().click();
  await page.getByRole("menuitem", { name: /clone/i }).click();
  await expect(page.locator(".clone-dialog")).toBeVisible();
}

test("⌘K over Clone leaves Clone alone with the keyboard", async () => {
  await openClone();
  await page.keyboard.press("Meta+k");
  await page.keyboard.type("harbor");
  await shoot("clone-then-cmd-k");
  expect(await page.locator(".repo-switcher").count()).toBe(0);
  expect(await page.locator(".clone-dialog input").first().inputValue()).toBe("harbor");
});

test("⌘K over the branch switcher leaves it alone", async () => {
  await page.locator(".titlebar").getByRole("button", { name: /main/ }).first().click();
  await expect(page.getByPlaceholder("Switch from main…")).toBeFocused();
  await page.keyboard.press("Meta+k");
  await shoot("branch-switcher-then-cmd-k");
  expect(await page.locator(".repo-switcher").count()).toBe(0);
  await page.keyboard.press("Escape");
  expect(await page.getByPlaceholder("Switch from main…").count()).toBe(0);
});

test("a confirm is drawn over the setup wizard, and Escape answers only it", async () => {
  await emit("ui:replayOnboarding");
  await expect(page.locator(".onboarding-wizard")).toBeVisible();
  await confirm();
  await expect(page.getByRole("alertdialog")).toBeAttached();
  await shoot("wizard-then-confirm");
  expect(await drawnAt(".modal--dialog")).toBe("Discard 2 files?");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page.locator(".onboarding-wizard")).toBeVisible();
});

test("the palette is not covered by a menu that was open", async () => {
  await page.locator(".sidebar-toolbar button").first().click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Meta+k");
  await expect(page.locator(".repo-switcher")).toBeVisible();
  await shoot("menu-then-cmd-k");
  await expect(page.getByRole("menu")).toHaveCount(0);
  // Leaving goes back to the button the menu belonged to.
  await page.keyboard.press("Escape");
  await expect(page.locator(".sidebar-toolbar button").first()).toBeFocused();
});

/**
 * Dialogs mount in whichever pane asked for them, and `useModalLayer` raises
 * one with a z-index. That works only while no pane is a stacking context,
 * which containment or a transform would quietly make it.
 */
for (const pane of [".pane--sidebar", ".pane--main", ".pane--rail"]) {
  test(`a dialog mounted in ${pane} can be raised over one at the root`, async () => {
    await openClone();
    const covers = await page.evaluate((selector) => {
      const host = document.querySelector(selector);
      if (host === null) return "no such pane";
      const probe = document.createElement("div");
      probe.className = "overlay-backdrop";
      probe.style.zIndex = "101";
      host.appendChild(probe);
      const hit = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
      const edge = document.elementFromPoint(window.innerWidth - 5, 5);
      probe.remove();
      return hit === probe && edge === probe;
    }, pane);
    expect(covers).toBe(true);
  });
}
