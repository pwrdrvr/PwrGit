import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";

type Harness = { ready: Promise<void>; mount: (view: string, theme: string) => void };
const mount = (page: Page, view: string, theme: string): Promise<void> =>
  page.evaluate(
    ([name, mode]) =>
      (window as unknown as { __harness: Harness }).__harness.mount(
        name as string,
        mode as string
      ),
    [view, theme] as const
  );

/**
 * Hidden-harness layout & PR-screenshot verification for `RemoteActivityCard`
 * on a fast-failing Pull: before (PwrGit's summary echoed inside Git output,
 * command missing) vs after (the failing Git command and SSH stderr lines).
 *
 * `PWRGIT_HARNESS_SHOTS=<dir>` writes before/after PNGs there.
 */
test("pull failure card shows Git command and real SSH stderr instead of echoing PwrGit prose", async () => {
  test.setTimeout(120_000);
  const out = mkdtempSync(join(tmpdir(), "pwrgit-pull-error-output-"));
  const html = await buildHarness("pull-error-output", join(out, "dist"));
  const app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(dirname(fileURLToPath(import.meta.url)), "harness/electron-main.cjs")
    ],
    env: cleanEnv({
      PWRGIT_HARNESS_HTML: html,
      PWRGIT_HARNESS_WIDTH: "440",
      PWRGIT_HARNESS_HEIGHT: "520"
    })
  });
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots) mkdirSync(shots, { recursive: true });
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(() => "__harness" in window);
    await page.evaluate(
      () => (window as unknown as { __harness: Harness }).__harness.ready
    );

    const shoot = async (name: string): Promise<void> => {
      if (!shots) return;
      const box = (await page.locator(".remote-activity-popover").boundingBox())!;
      await page.screenshot({
        path: join(shots, `${name}.png`),
        clip: {
          x: Math.max(0, Math.floor(box.x - 12)),
          y: Math.max(0, Math.floor(box.y - 12)),
          width: Math.ceil(box.width + 24),
          height: Math.ceil(box.height + 24)
        }
      });
    };

    for (const theme of ["dark", "light"]) {
      await mount(page, "before", theme);
      await expect(page.locator(".remote-activity__output")).toContainText(
        "Set up a credential manager or SSH key, then retry."
      );
      await expect(page.locator(".remote-activity__command")).toHaveCount(0);
      await shoot(`before-${theme}`);

      await mount(page, "after", theme);
      await expect(page.locator(".remote-activity__command")).toHaveText(
        "git fetch --prune --progress"
      );
      await expect(page.locator(".remote-activity__output")).toContainText(
        "no such identity: /Users/dev/.ssh/id_ed25519_work"
      );
      await expect(page.locator(".remote-activity__output")).toContainText(
        "Permission denied (publickey)."
      );
      await shoot(`after-${theme}`);
    }
  } finally {
    await app.close();
    rmSync(out, { recursive: true, force: true });
  }
});
