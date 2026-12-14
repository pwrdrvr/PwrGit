import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";

const VIEWS = ["cross-cli", "reassigned-saas", "host-accounts", "added-enterprise"] as const;

const mount = (
  page: Page,
  view: (typeof VIEWS)[number],
  theme: "light" | "dark" = "light"
): Promise<void> =>
  page.evaluate(
    ([name, mode]) => {
      (
        window as unknown as { __harness: { mount: (view: string, theme: string) => void } }
      ).__harness.mount(name, mode);
    },
    [view, theme] as const
  );

/**
 * Settings › Forges, in a Vite build of the real Settings window whose rows and
 * probe targets come from main's real `ForgeHosts` (`harness/forge-settings`).
 * Each view is a shrunk counterexample from `forge-surfaces.property.test.ts`,
 * checked here as the reader sees it: a GitLab card never says a host is
 * signed in while its chip says nothing GitLab can read, or the reverse.
 *
 * `PWRGIT_HARNESS_SHOTS=<dir>` also writes each view as a PNG there.
 */
test("Settings › Forges never contradicts itself about a GitLab host", async () => {
  test.setTimeout(120_000);
  const out = mkdtempSync(join(tmpdir(), "pwrgit-forge-settings-"));
  const html = await buildHarness("forge-settings", join(out, "dist"));
  const app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(dirname(fileURLToPath(import.meta.url)), "harness/electron-main.cjs")
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "980", PWRGIT_HARNESS_HEIGHT: "1100" })
  });
  const shots = process.env["PWRGIT_HARNESS_SHOTS"];
  if (shots) mkdirSync(shots, { recursive: true });
  try {
    const page = await app.firstWindow();
    await page.waitForFunction(() => "__harness" in window);
    await page.evaluate(() => (window as unknown as { __harness: { ready: Promise<void> } }).__harness.ready);
    const gitlab = page.locator("section[aria-label='GitLab']");
    const chip = gitlab.locator(".settings-panel__header .settings-card__chip");

    const show = async (view: (typeof VIEWS)[number]): Promise<void> => {
      await mount(page, view);
      await expect(chip).toBeVisible();
      await expect(gitlab).not.toContainText("Checking…");
      if (shots) {
        await page.mouse.move(0, 0);
        await page.locator(".settings-screen").screenshot({ path: join(shots, `${view}.png`) });
      }
    };

    // gh reports a host the user added as GitLab. glab holds nothing there,
    // so the row must not say a GitLab account is signed in under a
    // "Signed out" chip.
    await show("cross-cli");
    await expect(chip).toHaveText("Signed out");
    await expect(gitlab).not.toContainText("signed in as");
    await expect(gitlab).toContainText("glab auth login --hostname code.acme.example");

    // An env allowlist gives gitlab.com to GitHub. No route reads it as
    // GitLab, so the GitLab card must not claim it is connected.
    await show("reassigned-saas");
    await expect(chip).not.toHaveText("Connected");

    // Accounts per host. A pinned account names the reader on the row; one
    // that signed out reads as nobody and says so, rather than naming the
    // account gh has active.
    const github = page.locator("section[aria-label='GitHub']");
    for (const theme of ["light", "dark"] as const) {
      await mount(page, "host-accounts", theme);
      await expect(github).not.toContainText("Checking…");
      await expect(github).toContainText("reads as release-bot · 2 accounts");
      await expect(
        github.getByRole("combobox", { name: "GitHub account for ghe.contoso-labs.test" })
      ).toHaveValue("release-bot");
      await expect(github).toContainText(
        "b.liskov is not signed in to gh here. PwrGit reads nothing from this host until b.liskov signs in again or you choose another account."
      );
      await expect(
        github.getByRole("button", { name: "Use the active gh account for ghe.build.test" })
      ).toBeVisible();
      await expect(
        github.getByRole("combobox", { name: "GitHub account for github.com" })
      ).toHaveCount(0);
      if (shots) {
        await page.mouse.move(0, 0);
        await github.screenshot({ path: join(shots, `host-accounts-${theme}.png`) });
      }
    }

    // A host added by hand and not signed in yet: the add field is inline,
    // and the short-name field shows its whole default rather than a clip.
    await mount(page, "added-enterprise");
    await expect(github).not.toContainText("Checking…");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(github.getByRole("textbox", { name: "GitHub Enterprise hostname" })).toBeVisible();
    // Signed out, so the row carries its own way in, with the terminal
    // command beneath it as the alternative.
    const enterpriseRow = github.locator(".settings-field", { hasText: "github.northwind-labs.net" }).first();
    await expect(enterpriseRow.getByRole("button", { name: "Sign in with browser" })).toBeVisible();
    await expect(github).toContainText("Or run gh auth login --hostname github.northwind-labs.net in a terminal.");
    const shortName = github.getByRole("textbox", { name: "Short name for github.northwind-labs.net" });
    await expect(shortName).toHaveAttribute("placeholder", "northwind-labs");
    const clipped = await shortName.evaluate((input: HTMLInputElement) => {
      // The placeholder's natural width against the box it sits in.
      const probe = document.createElement("span");
      probe.style.font = getComputedStyle(input).font;
      probe.style.whiteSpace = "pre";
      probe.textContent = input.placeholder;
      document.body.append(probe);
      const natural = probe.getBoundingClientRect().width;
      probe.remove();
      const style = getComputedStyle(input);
      const inner = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return natural - inner;
    });
    expect(clipped, "the short-name default is drawn whole").toBeLessThanOrEqual(0.5);
    if (shots) {
      await page.mouse.move(0, 0);
      await github.screenshot({ path: join(shots, "added-enterprise.png") });
    }

    await page.evaluate(() => {
      (window as unknown as { __harness: { signInToEnterprise: () => void } })
        .__harness.signInToEnterprise();
      window.dispatchEvent(new Event("focus"));
    });
    await expect(github).toContainText("signed in as northwind-dev · added by you");
    await expect(github).toContainText("Reading pull requests from github.com, github.northwind-labs.net");
    await expect(github).not.toContainText("Or run gh auth login --hostname github.northwind-labs.net");
    await expect(github.getByRole("button", { name: "Sign in with browser" })).toHaveCount(0);
    if (shots) await github.screenshot({ path: join(shots, "enterprise-return.png") });
  } finally {
    await app.close();
  }
});
