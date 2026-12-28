import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type Locator, type Page } from "@playwright/test";
import type { MaintenanceRepoResult } from "@pwrgit/shared";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";

async function withRepairHarness(
  width: number, height: number, check: (page: Page) => Promise<void>, exactContentSize = false
): Promise<void> {
  const out = mkdtempSync(join(tmpdir(), "pwrgit-repair-layout-"));
  try {
    const html = await buildHarness("maintenance-repair", join(out, "dist"));
    const app = await electron.launch({
      args: ["--disable-accelerated-video-decode", "--disable-accelerated-video-encode",
        ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
        join(dirname(fileURLToPath(import.meta.url)), "harness", "electron-main.cjs")],
      env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: String(width), PWRGIT_HARNESS_HEIGHT: String(height) })
    });
    try {
      const page = await app.firstWindow();
      if (exactContentSize) {
        const window = await app.browserWindow(page);
        await window.evaluate((win, size) => win.setContentSize(size.width, size.height), { width, height });
        await page.waitForFunction(({ width, height }) => innerWidth === width && innerHeight === height, { width, height });
      }
      await check(page);
    } finally {
      await app.close();
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

// Real configurator, contrived bridge data, hidden Electron window. Also
// usable against the pre-change source for a matching before screenshot.
for (const [width, height] of [[1280, 960], [1000, 650]]) {
  test(`maintenance repair configurator fits at ${width}x${height}`, async () => {
    await withRepairHarness(width, height, async (page) => {
      const dialog = page.getByRole("dialog", { name: "Repository maintenance" });
      await expect(dialog.getByRole("button", { name: "Start", exact: true })).toBeEnabled();
      // The real loaded FontFace entries, captured before any dialog text
      // mounts, are the oracle for avoiding fallback metrics in this harness.
      const fonts = await page.evaluate(() => (window as unknown as {
        __maintenanceFonts: { family: string; weight: string; status: string }[]
      }).__maintenanceFonts);
      for (const [family, weights] of [["Geist Sans", ["400", "500", "600", "700"]], ["Geist Mono", ["400", "500", "600"]]] as const)
        for (const weight of weights) expect(fonts).toContainEqual({ family, weight, status: "loaded" });
      const repair = dialog.getByRole("checkbox", { name: "Repair broken worktree links", exact: true });
      if (process.env["PWRGIT_HARNESS_BEFORE"] !== "1") {
        await expect(repair).not.toBeChecked();
        await repair.check();
        await expect(repair).toBeChecked();
        // The configurator scrolls, while Start remains in the fixed footer.
        await dialog.getByRole("checkbox", { name: "Collect garbage", exact: true }).scrollIntoViewIfNeeded();
        await expect(dialog.getByRole("button", { name: "Start", exact: true })).toBeInViewport();
        await repair.scrollIntoViewIfNeeded();
      }
      expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
      const shots = process.env["PWRGIT_HARNESS_SHOTS"];
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await dialog.screenshot({ path: join(shots, `maintenance-repair-${width}.png`), animations: "disabled" });
      }
    });
  });
}

async function settlePaint(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

async function reachableBox(control: Locator) {
  return control.evaluate((node) => {
    const { x, y, width, height } = node.getBoundingClientRect();
    const reachable = [x + 3, x + width / 2, x + width - 3].every((point) =>
      node.contains(document.elementFromPoint(point, y + height / 2)));
    return { x, y, width, height, reachable };
  });
}

async function replayRepairReceipt(page: Page, results: MaintenanceRepoResult[], completionOrder: number[]): Promise<void> {
  const repos = results.map((result) => result.repo);
  await page.waitForFunction(() => "__repairHarness" in window);
  await page.evaluate((repos) => window.__repairHarness.mountRepairPlan(repos), repos);
  const dialog = page.getByRole("dialog", { name: "Repository maintenance" });
  await expect(dialog.getByRole("checkbox", { name: "Repair broken worktree links" })).toBeChecked();
  await expect(dialog.locator(".maintenance__footer-lead")).toHaveText(
    `${repos.length} ${repos.length === 1 ? "repository" : "repositories"}`);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(document.getAnimations().map((animation) => animation.finished));
  });
  await dialog.getByRole("button", { name: "Start", exact: true }).click();
  await page.waitForFunction(() => window.__repairHarness.requested());
  await page.evaluate((repos) => {
    window.__repairHarness.progress({ phase: "starting", repos });
    for (const repo of repos) window.__repairHarness.progress({ phase: "repo_started", repo });
  }, repos);
  const count = dialog.locator(".bulk-sync__status");
  const finished = (n: number) => `${n} of ${results.length} ${results.length === 1 ? "repository" : "repositories"}`;
  await expect(count).toContainText(finished(0));
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  await settlePaint(page);
  const pending = await reachableBox(cancel);
  expect(pending.reachable).toBe(true);
  for (const [index, completed] of completionOrder.entries()) {
    await page.evaluate((result) => window.__repairHarness.progress({ phase: "repo_completed", repo: result.repo, result }), results[completed]);
    await expect(count).toContainText(finished(index + 1));
    await settlePaint(page);
    expect(await reachableBox(cancel)).toEqual(pending);
  }
  await page.evaluate((results) => window.__repairHarness.finish(results), results);

  const step = dialog.locator(".maintenance__receipt-step").filter({ hasText: "Repair links" });
  const show = step.getByRole("button", { name: "Show", exact: true });
  const close = dialog.getByRole("button", { name: "Close", exact: true });
  await expect(show).toBeVisible();
  const body = dialog.locator(".maintenance__body");
  const horizontalOverflow = () => body.evaluate((node) => node.scrollWidth - node.clientWidth);
  expect(await horizontalOverflow()).toBeLessThanOrEqual(1);
  const collapsedClose = await reachableBox(close);
  expect(collapsedClose.reachable).toBe(true);
  await show.click();
  await expect(step.getByRole("button", { name: "Hide", exact: true })).toBeVisible();
  await settlePaint(page);
  expect(await reachableBox(close)).toEqual(collapsedClose);

  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots) {
    mkdirSync(shots, { recursive: true });
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(shots, "maintenance-repair-receipt.png") });
  }

  const checked = results.filter((result) => result.outcome === "success");
  const rows = step.locator(".maintenance__receipt-row");
  await expect(rows).toHaveCount(checked.length);
  for (const [index, { repo }] of checked.entries()) {
    const row = rows.nth(index);
    await row.scrollIntoViewIfNeeded();
    await expect(row).toBeInViewport({ ratio: 1 });
    await expect(row.locator("strong")).toHaveText(repo.name);
    await expect(row.locator("code")).toHaveText(repo.path);
    const clipping = await row.evaluate((node) => {
      const rowBox = node.getBoundingClientRect();
      return Array.from(node.children, (child) => {
        const range = document.createRange();
        range.selectNodeContents(child);
        const box = child.getBoundingClientRect();
        const textBoxes = Array.from(range.getClientRects());
        return {
          tag: child.tagName,
          visible: getComputedStyle(child).visibility === "visible" && textBoxes.length > 0,
          width: box.width,
          clippedBy: Math.max(0, ...textBoxes.map((text) =>
            text.right - Math.min(box.right, rowBox.right)))
        };
      });
    });
    for (const { tag, visible, width, clippedBy } of clipping) {
      expect.soft(visible, `${repo.name} ${tag} must paint text`).toBe(true);
      expect.soft(width, `${repo.name} ${tag} must have room to render`).toBeGreaterThan(0);
      expect.soft(clippedBy, `${repo.name} ${tag} must fit inside the receipt row (clipped CSS px)`).toBeLessThanOrEqual(1);
    }
  }
  expect(await horizontalOverflow(), "expanding Repair must keep the receipt free of horizontal scrolling").toBeLessThanOrEqual(1);
}

const workspaceName = "AtlasPaymentsReconciliationQuarterlySettlementAndRegulatoryReportingSharedInfrastructureMigrationForRegionalOperationsPlatform";

function repaired(name: string, workspace: string): MaintenanceRepoResult {
  return {
    repo: { id: name, name, path: `/fixtures/${workspace}/${name}`, profileId: "demo", profileName: "Demo" },
    outcome: "success",
    message: "Worktree links checked and repaired. Missing folders remain registered."
  };
}

test("expanded repair receipt keeps the repository name and long path visible at the minimum window size", async () => {
  // The profile window's 940×600 minimum includes its custom title bar.
  await withRepairHarness(940, 600,
    (page) => replayRepairReceipt(page, [repaired("atlas-client", workspaceName)], [0]), true);
});
