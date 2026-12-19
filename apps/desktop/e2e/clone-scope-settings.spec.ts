import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";

/**
 * "Search in" has somewhere to go, in real Chromium layout
 * (`harness/clone-dialog`, a hidden window):
 *
 * - With one signed-in instance the select is enabled and ends with the
 *   Settings → Forges entries. It used to be disabled there while drawn live.
 * - A 404 for an exact name offers the forge's sign-in under main's sentence,
 *   inside the results box, so nothing below it moves.
 * - Typing a letter on the closed select steps it (Chromium fires `change`
 *   with no menu shown). Landing on a Settings entry that way opens nothing;
 *   `clone-scope-settings.model.test.tsx` models the rest of the browser.
 *
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes both states as PNGs, before asserting,
 * so the same spec run on the parent commit gives the "before" shots. Every
 * account, repository and host is contrived.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const POLL_MS = 16;

type Harness = {
  ready: Promise<void>;
  mount: (options: object) => void;
  pending: () => { name: string; request: unknown }[];
  settle: (name: string, answer: unknown) => number;
  notFound: (nameWithOwner: string) => unknown;
  sent: (name: string) => unknown[];
  measure: () => { belowTop: number | null; resultsHeight: number } | null;
};

const harness = <T>(page: Page, run: (h: Harness) => T): Promise<T> =>
  page.evaluate(
    (source) =>
      // eslint-disable-next-line no-new-func
      new Function("h", `return (${source})(h);`)(
        (window as unknown as { __harness: Harness }).__harness
      ) as T,
    run.toString()
  );

test.describe("Search in goes somewhere", () => {
  let app: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    const out = mkdtempSync(join(tmpdir(), "pwrgit-clone-scope-"));
    const html = await buildHarness("clone-dialog", join(out, "dist"));
    app = await electron.launch({
      args: [
        "--disable-accelerated-video-decode",
        "--disable-accelerated-video-encode",
        ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
        join(HERE, "harness/electron-main.cjs")
      ],
      env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "1100", PWRGIT_HARNESS_HEIGHT: "760" })
    });
    page = await app.firstWindow();
    await page.waitForFunction(() => "__harness" in window, undefined, { polling: POLL_MS });
    await page.evaluate(() => (window as unknown as { __harness: Harness }).__harness.ready);
  });

  test.afterAll(async () => {
    await app?.close();
  });

  test("one instance still opens to Settings, and a 404 offers sign-in", async () => {
    const shots = process.env["PWRGIT_HARNESS_SHOTS"];
    if (shots) mkdirSync(shots, { recursive: true });

    // Only github.com: the Enterprise instance is never discovered.
    await harness(page, (h) => h.mount({ lateDiscovery: true }));
    await page.waitForFunction(() =>
      document.querySelector(".clone-backdrop")?.getAnimations().every((a) => a.playState === "finished") ?? false,
    undefined, { polling: POLL_MS });
    const scope = page.locator("[data-clone-scope]");
    await expect(scope).toHaveValue("");
    await page.locator("#clone-source").fill("o-dev/kite");
    await page.waitForFunction(
      () => (window as unknown as { __harness: Harness }).__harness.pending().some((p) => p.name === "repo:checkCloneSource"),
      undefined,
      { timeout: 5_000, polling: POLL_MS }
    );
    const held = await harness(page, (h) => h.measure());
    await harness(page, (h) => h.settle("repo:checkCloneSource", h.notFound("o-dev/kite")));
    await harness(page, (h) => h.settle("repo:searchCloneSources", []));
    await expect(page.locator(".clone-input-status")).toHaveCount(0);
    await expect(page.locator(".clone-empty--error")).toContainText("GitHub has no o-dev/kite");
    await page.mouse.move(0, 0);
    if (shots) await page.locator(".clone-dialog").screenshot({ path: join(shots, "clone-scope-not-found.png") });

    await expect(scope).toBeEnabled();
    await expect(scope.locator("optgroup")).toHaveAttribute("label", "Settings → Forges");
    await expect(scope.locator("optgroup option")).toHaveText([
      "Add GitHub host…",
      "Add GitLab host…",
      "Add GitCafe host…"
    ]);
    await expect(page.getByRole("button", { name: "Check sign-in in Settings → Forges" })).toBeVisible();

    // Nothing below the results box moved for the button.
    const answered = await harness(page, (h) => h.measure());
    expect(answered?.resultsHeight).toBe(held?.resultsHeight);
    expect(answered?.belowTop).toBe(held?.belowTop);

    await page.getByRole("button", { name: "Check sign-in in Settings → Forges" }).click();
    expect(await harness(page, (h) => h.sent("settings:open"))).toEqual([{ page: "forges", sub: "github" }]);
  });

  test("typeahead onto a Settings entry opens nothing", async () => {
    await harness(page, (h) => h.mount({ lateDiscovery: true }));
    const scope = page.locator("[data-clone-scope]");
    await expect(scope).toBeEnabled();
    await scope.focus();
    // "a" matches "Add GitHub host…": Chromium steps the closed select to it.
    await page.keyboard.press("a");
    await page.keyboard.press("A");
    await expect(scope).toHaveValue("");
    expect(await harness(page, (h) => h.sent("settings:open"))).toEqual([]);
  });

  test("a space inside a typeahead searches on, and opens nothing", async () => {
    await harness(page, (h) => h.mount({ lateDiscovery: true }));
    const scope = page.locator("[data-clone-scope]");
    await scope.focus();
    await scope.evaluate((el) => {
      const seen: string[] = [];
      (window as unknown as { seenChanges: string[] }).seenChanges = seen;
      el.addEventListener("change", (event) => seen.push((event.target as HTMLSelectElement).value));
    });
    // Typed fast, so Chromium keeps one search and the space joins it.
    await page.keyboard.type("add gitl");
    // Proves the browser behaviour the guard is written against: the space
    // did not open the menu, and the search reached GitLab's entry.
    expect(await page.evaluate(() => (window as unknown as { seenChanges: string[] }).seenChanges))
      .toContain("settings/forges/gitlab");
    await expect(scope).toHaveValue("");
    expect(await harness(page, (h) => h.sent("settings:open"))).toEqual([]);
  });
});
