import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { expectHoldsStill } from "./fixtures/holds-still";
import { buildHarness } from "./harness/build";
import type { WorkspaceHarness } from "./harness/workspace-steady/main";

/**
 * "Holding still" (docs/guides/ui/ground-rules.md) for the main workspace:
 * the rail, the toolbar, the diff and file details panes, and the graph's
 * dialogs. Real components on a fake bridge (`harness/workspace-steady`) in a
 * hidden window, so it is safe on a developer's machine.
 *
 * `PWRGIT_HARNESS_SHOTS=<dir>` also writes each scene there.
 */

const HERE = dirname(fileURLToPath(import.meta.url));

let out: string;
let app: ElectronApplication;
let page: Page;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  out = mkdtempSync(join(tmpdir(), "pwrgit-workspace-steady-"));
  const html = await buildHarness("workspace-steady", join(out, "dist"));
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(HERE, "harness", "electron-main.cjs")
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "960", PWRGIT_HARNESS_HEIGHT: "720" })
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(5_000);
  await page.waitForFunction(() => "__harness" in window);
  await page.evaluate(() => (window as unknown as { __harness: WorkspaceHarness }).__harness.ready);
});

test.afterAll(async () => {
  await app?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

type Call = { do: "show" | "hold"; scene?: string; names?: string[] } | { do: "release" | "edit" };
const drive = (call: Call): Promise<void> =>
  page.evaluate((next) => {
    const { __harness: harness } = window as unknown as { __harness: WorkspaceHarness };
    if (next.do === "show") harness.show(next.scene ?? "", next.names);
    else if (next.do === "hold") harness.hold(next.names ?? []);
    else harness[next.do]();
  }, call);

/** Entrances over, answers drawn. */
const settle = (): Promise<void> =>
  page.evaluate(async () => {
    for (let frame = 0; frame < 4; frame += 1) await new Promise((done) => requestAnimationFrame(done));
    await Promise.all(
      document
        .getAnimations()
        .filter((animation) => Number.isFinite(animation.effect?.getComputedTiming().endTime as number))
        .map((animation) => animation.finished.catch(() => undefined))
    );
  });

const show = async (scene: string, names: string[] = []): Promise<void> => {
  await drive({ do: "show", scene, names });
  await settle();
};
const release = async (): Promise<void> => {
  await drive({ do: "release" });
  await settle();
};
const shoot = async (name: string): Promise<void> => {
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots === undefined || shots === "") return;
  mkdirSync(shots, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(shots, `workspace-${name}.png`) });
};

test("the rail's tabs hold still while counts arrive and as each is picked", async () => {
  await show("rail", ["changes:list", "stash:list"]);
  const still = [".rail-tab", ".rail__collapse"];
  await expectHoldsStill(page, still, release);
  await expect(page.locator(".rail-tab").first()).toContainText("5");
  await shoot("rail");
  for (const tab of ["Stashes", "Rebase", "Changes"]) {
    await expectHoldsStill(page, still, async () => {
      await page.locator(".rail-tab", { hasText: tab }).click();
      await settle();
    });
    if (tab !== "Changes") await shoot(`rail-${tab.toLowerCase()}`);
  }
});

test("Fetch, Pull and Push keep their size while one runs", async () => {
  await show("header");
  await shoot("header");
  for (const [idle, command] of [["Fetch", "remote:fetch"], ["Pull", "remote:pull"], ["Push", "remote:push"]] as const) {
    await show("header", [command]);
    await expectHoldsStill(page, [".wt-btn"], async () => {
      await page.getByRole("button", { name: idle, exact: true }).click();
      await expect(page.locator('.wt-btn[aria-busy="true"]')).toHaveCount(1);
      await settle();
    });
    if (idle === "Pull") await shoot("header-pulling");
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await release();
  }
});

test("the publish dialog holds still whichever remote is picked", async () => {
  await show("publish");
  await shoot("publish");
  for (const remote of [1, 2, 0]) {
    await expectHoldsStill(page, [".modal", ".refs-destination", ".modal__actions button"], async () => {
      await page.locator(".modal input[type=radio]").nth(remote).click();
      await settle();
    });
  }
});

test("the new branch dialog holds still through a bad name and each choice", async () => {
  await show("branch-from", ["worktree:getState", "worktree:pathPreview"]);
  const still = [".modal", ".modal__input", ".branch-from__choice", ".modal__actions button"];
  await expectHoldsStill(page, still, release);
  await shoot("branch-from");
  await expectHoldsStill(page, still, async () => {
    await page.locator(".modal__input").fill("taken");
    await settle();
  });
  await shoot("branch-from-taken");
  for (const choice of [1, 0]) {
    await expectHoldsStill(page, still, async () => {
      await page.locator(".branch-from__choice").nth(choice).click();
      await settle();
    });
  }
});

test("the branch switcher keeps one frame from list to review", async () => {
  await show("switcher", ["branch:list", "remote:trackingOptions"]);
  await expectHoldsStill(page, [".overlay-panel"], release);
  await shoot("switcher");
  await expectHoldsStill(page, [".overlay-panel"], async () => {
    await page.locator(".overlay-search input").fill("mirror");
    await settle();
  });
  await expectHoldsStill(page, [".overlay-panel"], async () => {
    await page.locator(".overlay-search input").press("Enter");
    await expect(page.locator(".retrack")).toBeVisible();
    await settle();
  });
  await shoot("switcher-review");
});

test("the ignore dialog opens at its final size", async () => {
  await show("ignore", ["changes:ignoreOptions"]);
  await expectHoldsStill(page, [".discovery-ignore", ".discovery-ignore__footer button"], release);
  await shoot("ignore");
});

test("a diff's body stays put as the staging bar fills and the file changes", async () => {
  await show("diff", ["diff:fileSelection"]);
  await expectHoldsStill(page, [".diff-pane__body"], release);
  await shoot("diff");
  const still = [".diff-pane__body", ".diff-selection-bar__file", ".diff-selection-bar__apply"];
  await expectHoldsStill(page, still, async () => {
    await page.locator(".diff-line-take").first().click();
    await settle();
  });
  await expectHoldsStill(page, still, async () => {
    await drive({ do: "edit" });
    await expect(page.getByText(/changed/i)).toBeVisible();
    await settle();
  });
  await shoot("diff-changed");
});

test("file details hold their tabs and body across tabs and loading", async () => {
  await show("insights", ["file:history", "file:blame", "file:contents"]);
  const still = ["[role=tab]", "[role=tablist]", ".file-insight-pane__back"];
  await expectHoldsStill(page, still, release);
  await shoot("insights");
  for (const tab of ["Blame", "File", "History"]) {
    await expectHoldsStill(page, still, async () => {
      await page.getByRole("tab", { name: tab }).click();
      await settle();
    });
  }
});

test("the image view keeps its stage and controls from tab to tab", async () => {
  await show("image");
  await page.locator(".diff-image__frame").first().click();
  await expect(page.locator(".image-lightbox img").first()).toBeVisible();
  await settle();
  const still = [
    ".image-lightbox [role=tab]",
    ".image-lightbox__canvas",
    ".image-lightbox__foot",
    ".image-lightbox .close-button"
  ];
  for (const tab of ["After", "Diff", "Before"]) {
    await expectHoldsStill(page, still, async () => {
      await page.getByRole("tab", { name: tab, exact: true }).click();
      await expect(page.getByText("Comparing…")).toHaveCount(0);
      await settle();
    });
    if (tab === "Diff") await expect(page.getByText("Sizes differ")).toBeVisible();
    await shoot(`image-${tab.toLowerCase()}`);
  }
});
