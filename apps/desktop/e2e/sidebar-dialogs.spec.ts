import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { expectHoldsStill } from "./fixtures/holds-still";
import { buildHarness } from "./harness/build";
import type { Scene, sidebarDialogs } from "./harness/sidebar-dialogs/main";

/**
 * The dialogs the sidebar and the graph open over a repository, walked through
 * their steps against canned Git answers. The rule (docs/guides/ui/
 * ground-rules.md, "Holding still"): an open dialog never changes size, and
 * its close button, tabs and footer stay where they were.
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes each step as a PNG.
 */

declare global {
  interface Window {
    sidebarDialogs: typeof sidebarDialogs;
  }
}

const HERE = dirname(fileURLToPath(import.meta.url));
const FRAME = [".modal", ".modal .close-button"];
const FOOTER = ".modal__actions";
let out: string;
let app: ElectronApplication;
let page: Page;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  out = mkdtempSync(join(tmpdir(), "pwrgit-sidebar-dialogs-"));
  const html = await buildHarness("sidebar-dialogs", join(out, "dist"));
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(HERE, "harness", "electron-main.cjs")
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "1100", PWRGIT_HARNESS_HEIGHT: "820" })
  });
  page = await app.firstWindow();
  await page.waitForFunction(() => "sidebarDialogs" in window);
  await page.evaluate(() => window.sidebarDialogs.ready);
});

test.afterAll(async () => {
  await app?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

const settle = (): Promise<void> =>
  page.evaluate(async () => {
    const finite = document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.all(finite.map((a) => a.finished.catch(() => undefined)));
    await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  });

const mount = async (scene: Scene): Promise<void> => {
  await page.evaluate((next) => window.sidebarDialogs.mount(next), scene);
  await expect(page.locator(".modal")).toBeVisible();
  await settle();
};
const release = (): Promise<void> => page.evaluate(() => window.sidebarDialogs.release());
const button = (name: string) => page.getByRole("button", { name, exact: true });

const shot = async (name: string): Promise<void> => {
  const dir = process.env["PWRGIT_HARNESS_SHOTS"];
  if (dir === undefined || dir === "") return;
  mkdirSync(dir, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(dir, `sidebar-dialogs-${name}.png`), animations: "disabled" });
};

test("Push refs keeps its frame from picking to pushed", async () => {
  await mount("push-refs");
  await expectHoldsStill(page, [...FRAME, FOOTER], async () => {
    for (const box of await page.locator(".refs-destination input").all()) await box.check();
    await shot("push-refs-pick");
    await button("Review push").click();
    await expect(page.locator(".refs-plan__row")).toHaveCount(2);
    await settle();
    await shot("push-refs-review");
  });
  await expectHoldsStill(page, FRAME, async () => {
    await button("Push to 2 remotes").click();
    await expect(page.locator(".refs-plan")).toContainText("pushed");
    await settle();
    await shot("push-refs-done");
  });
});

test("the remote tag dialog keeps its frame from review to pushed", async () => {
  await mount("tag-remote");
  await shot("tag-remote-pick");
  await expectHoldsStill(page, [...FRAME, FOOTER], async () => {
    await button("Review").click();
    await expect(page.locator(".refs-plan")).toContainText("new on remote");
    await settle();
    await shot("tag-remote-review");
  });
  await expectHoldsStill(page, FRAME, async () => {
    await button("Push tag").click();
    await expect(page.locator(".refs-plan")).toContainText("pushed");
    await settle();
  });
});

test("tag details hold still while they load", async () => {
  await page.evaluate(() => window.sidebarDialogs.mount("tag-details", "dark", "tag:details"));
  await expect(page.locator(".modal")).toBeVisible();
  await settle();
  await expectHoldsStill(page, FRAME, async () => {
    await release();
    await expect(page.locator(".modal")).toContainText("not on this remote");
    await settle();
  });
  await shot("tag-details");
});

test("choosing a tag kind moves nothing in Create tag", async () => {
  await mount("create-tag");
  await expect(page.locator(".refs-tag-resolved__sha")).toHaveText("aaaaaaa");
  await expectHoldsStill(page, [".modal", FOOTER], async () => {
    await page.getByRole("combobox", { name: "Tag kind" }).selectOption("annotated");
    await settle();
  });
  await shot("create-tag");
});

test("Repository setup keeps its frame and tabs across pages", async () => {
  await mount("repository-setup");
  await expect(page.locator(".repository-setup")).toContainText("pre-commit");
  await settle();
  await shot("repository-setup-hooks");
  const parts = [...FRAME, ".repository-setup__nav button"];
  await expectHoldsStill(page, parts, async () => {
    await button("Show hook map").click();
    await settle();
    await shot("repository-setup-map");
  });
  await expectHoldsStill(page, parts, async () => {
    await page.getByRole("button", { name: /Ignore rules/ }).click();
    await page.getByLabel("Test a path").fill("scratch/notes.md");
    await settle();
  });
  await expectHoldsStill(page, [...parts, ".repository-setup__layer"], async () => {
    await button("Test").click();
    await expect(page.locator(".repository-setup__tester")).toContainText("Ignored");
    await settle();
  });
  await shot("repository-setup-ignore");
  await expectHoldsStill(page, parts, async () => {
    await page.getByRole("button", { name: /GitHub CLI/ }).click();
    await settle();
  });
  await shot("repository-setup-gh");
});

for (const [scene, channel, ready] of [
  ["fork-checkout", "repo:forkCheckoutPreflight", ".fork-route"],
  ["fork-tracking", "remote:inspectForkTracking", ".fork-route"]
] as const) {
  test(`${scene} keeps its frame when the forge answers`, async () => {
    await page.evaluate(([next, held]) => window.sidebarDialogs.mount(next, "dark", held), [scene, channel] as const);
    await expect(page.getByRole("dialog")).toBeVisible();
    await settle();
    await expectHoldsStill(page, [".clone-dialog", ".clone-dialog .close-button", ".clone-dialog__foot"], async () => {
      await release();
      await expect(page.locator(ready).first()).toBeVisible();
      await settle();
    });
    await shot(scene);
  });
}

test("the divergence dialog keeps its frame into the reset confirmation", async () => {
  await mount("pull-divergence");
  await shot("pull-divergence");
  await expectHoldsStill(page, [...FRAME, FOOTER], async () => {
    await button("Reset to remote…").click();
    await expect(button("Reset to remote")).toBeVisible();
    await settle();
  });
  await shot("pull-divergence-reset");
});

test("Reset to remote keeps its frame from loading to the review", async () => {
  await page.evaluate(() => window.sidebarDialogs.mount("reset-to-remote", "dark", "remote:resetTargets"));
  await expect(page.locator(".modal")).toBeVisible();
  await settle();
  await expectHoldsStill(page, [...FRAME, FOOTER], async () => {
    await release();
    await expect(page.locator(".reset-target").first()).toBeVisible();
    await settle();
  });
  await shot("reset-to-remote-pick");
  await expectHoldsStill(page, [...FRAME, FOOTER], async () => {
    await page.getByRole("radio", { name: /^Hard/ }).check();
    await button("Review hard reset").click();
    await expect(page.locator(".reset-ledger")).toBeVisible();
    await settle();
  });
  await shot("reset-to-remote-review");
});

test("an SSH test result moves nothing", async () => {
  await mount("ssh-recovery");
  await shot("ssh-recovery");
  await expectHoldsStill(page, [".modal", FOOTER], async () => {
    await button("Test SSH connection").click();
    await expect(page.locator(".ssh-recovery")).toContainText("SSH can read this repository");
    await settle();
  });
  await shot("ssh-recovery-tested");
});
