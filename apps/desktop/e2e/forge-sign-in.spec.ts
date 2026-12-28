import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { cleanEnv } from "./fixtures/electron-app";
import { buildHarness } from "./harness/build";

/**
 * Signing in to a forge from Settings › Forges and Setup › Forges, in a Vite
 * build of the real windows against a fake bridge that plays main's half
 * (`harness/forge-sign-in`). Design: Forge Sign-In - UX Review, 3a and 4.
 *
 * Checked as the reader meets it: the hosted service leads with a button that
 * names it, the device code is the hero and its copy button takes focus, the
 * self-hosted box is a real field (not the 26ch × 28px stray it replaced), and
 * the Setup step still fits its 552px dialog while a code is on screen.
 *
 * `PWRGIT_HARNESS_SHOTS=<dir>` also writes each state as a PNG there.
 */

type Harness = {
  ready: Promise<void>;
  mountSettings: (theme?: string, start?: string) => void;
  mountWizard: (theme?: string) => Promise<void>;
  approve: (account?: string) => void;
};

let out: string;
let app: ElectronApplication;
let page: Page;
const shots = process.env["PWRGIT_HARNESS_SHOTS"];

type HarnessWindow = { __harness: Harness };
const mountSettings = (theme: "light" | "dark"): Promise<void> =>
  page.evaluate((t) => (window as unknown as HarnessWindow).__harness.mountSettings(t), theme);
const mountFresh = (): Promise<void> =>
  page.evaluate(() => (window as unknown as HarnessWindow).__harness.mountSettings("light", "fresh"));
const mountWizard = (): Promise<void> =>
  page.evaluate(() => (window as unknown as HarnessWindow).__harness.mountWizard("light"));
const approve = (account: string): Promise<void> =>
  page.evaluate((a) => (window as unknown as HarnessWindow).__harness.approve(a), account);

const shoot = async (name: string, selector: string): Promise<void> => {
  if (!shots) return;
  await page.mouse.move(0, 0);
  await page.waitForTimeout(120);
  await page.locator(selector).first().screenshot({ path: join(shots, `${name}.png`) });
};

test.beforeAll(async () => {
  test.setTimeout(120_000);
  out = mkdtempSync(join(tmpdir(), "pwrgit-forge-sign-in-"));
  const html = await buildHarness("forge-sign-in", join(out, "dist"));
  app = await electron.launch({
    args: [
      "--disable-accelerated-video-decode",
      "--disable-accelerated-video-encode",
      ...(process.env["PWRGIT_E2E_DISABLE_GPU"] === "1" ? ["--disable-gpu"] : []),
      join(dirname(fileURLToPath(import.meta.url)), "harness/electron-main.cjs")
    ],
    env: cleanEnv({ PWRGIT_HARNESS_HTML: html, PWRGIT_HARNESS_WIDTH: "1000", PWRGIT_HARNESS_HEIGHT: "1400" })
  });
  page = await app.firstWindow();
  await page.waitForFunction(() => "__harness" in window);
  await page.evaluate(() => (window as unknown as HarnessWindow).__harness.ready);
  if (shots) mkdirSync(shots, { recursive: true });
});

test.afterAll(async () => {
  await app?.close();
  if (out !== undefined) rmSync(out, { recursive: true, force: true });
});

const gitlab = () => page.locator("section[aria-label='GitLab']");
/** A field by its label: the hosted service's row has nothing else to name it. */
const hostField = (card: Locator, host: string) =>
  card.locator(".settings-field", { has: page.locator(".settings-field__label").getByText(host, { exact: true }) });
const gitcafe = () => page.locator("section[aria-label='GitCafe']");

for (const theme of ["light", "dark"] as const) {
  test(`Settings › Forges: the hosted service is one click, in ${theme}`, async () => {
    await mountSettings(theme);
    await expect(gitlab().locator(".settings-panel__header .settings-card__chip")).toHaveText("Signed out");

    // The hosted service leads, named, with a primary button.
    const door = hostField(gitlab(), "gitlab.com");
    await expect(door).toContainText("gitlab.com");
    const signIn = door.getByRole("button", { name: "Sign in with browser" });
    await expect(signIn).toBeVisible();
    await expect(signIn).toHaveClass(/settings-button--primary/);
    await expect(door.getByRole("button", { name: "Use a token" })).toBeVisible();
    // GitCafe's CLI takes no token, so it offers none.
    await expect(gitcafe().getByRole("button", { name: "Use a token" })).toHaveCount(0);

    // The self-hosted box is a real field: labelled row, 32px, wide.
    const box = gitlab().locator(".settings-hostbox");
    const geometry = await box.boundingBox();
    expect(geometry?.height).toBeGreaterThanOrEqual(32);
    expect(geometry?.width).toBeGreaterThanOrEqual(280);
    await expect(gitlab()).toContainText("Self-managed GitLab");
    // The terminal is still there, as the last line, not the lead.
    await expect(gitlab().locator(".forge-door__terminal")).toContainText("glab auth login");
    await expect(gitlab()).not.toContainText("What to do");

    await shoot(`settings-signed-out-gitlab-${theme}`, "section[aria-label='GitLab']");
    await shoot(`settings-signed-out-gitcafe-${theme}`, "section[aria-label='GitCafe']");

    // Device code: the hero, and its copy button takes focus.
    await signIn.click();
    const device = gitlab().locator(".forge-door__device");
    await expect(device.locator(".forge-door__code")).toHaveText("WDJBMJHT");
    const copy = device.getByRole("button", { name: /Copy code and open gitlab\.com/ });
    await expect(copy).toBeFocused();
    await expect(device).toContainText("Waiting for approval in the browser");
    await shoot(`settings-device-code-${theme}`, "section[aria-label='GitLab']");

    // Approved: the card says so, and its chip flips without a re-check.
    await approve("o.dev");
    await expect(gitlab()).toContainText("Signed in to gitlab.com as o.dev.");
    await expect(gitlab().locator(".settings-panel__header .settings-card__chip")).toHaveText("Connected");
    // The new host's row arrives without a re-check or a focus change (a
    // token sign-in never leaves the window), and the door it replaces goes.
    await expect(gitlab().locator(".settings-field", { hasText: "Signed in as o.dev" })).toBeVisible();
    await expect(gitlab().getByRole("button", { name: "Sign in with browser" })).toHaveCount(0);
    await shoot(`settings-signed-in-${theme}`, "section[aria-label='GitLab']");
  });
}

test("Settings › Forges: a token, and a self-managed instance", async () => {
  await mountSettings("light");
  const door = hostField(gitlab(), "gitlab.com");
  await door.getByRole("button", { name: "Use a token" }).click();
  // A password input has no textbox role, so it is found by its label.
  const field = door.locator("input[aria-label='Access token for gitlab.com']");
  await expect(field).toBeFocused();
  await expect(door).toContainText("Create one on gitlab.com");
  await field.fill("glpat-contrived-not-a-real-token");
  await field.press("Enter");
  await expect(door.getByRole("alert")).toContainText("gitlab.com turned that token down");
  // The token left the DOM the moment it was sent.
  await expect(field).toHaveValue("");
  await shoot("settings-token-error", "section[aria-label='GitLab']");
  await door.getByRole("button", { name: "Cancel" }).click();
  await expect(door.getByRole("button", { name: "Use a token" })).toBeFocused();

  // Self-managed: an address-bar paste is taken as its host, and GitLab's
  // only way in there is a token.
  const box = gitlab().locator("input[aria-label='GitLab hostname']");
  await box.fill("https://gitlab.acme.dev/users/sign_in");
  await gitlab().getByRole("button", { name: "Continue" }).click();
  await expect(gitlab().locator(".forge-door__chosen")).toHaveText("https://gitlab.acme.dev");
  await expect(gitlab().locator("input[aria-label='Access token for gitlab.acme.dev']")).toBeFocused();
  await expect(gitlab()).toContainText("Add without signing in");
  await shoot("settings-self-managed", "section[aria-label='GitLab']");
});

const github = () => page.locator("section[aria-label='GitHub']");

test("GitHub gets the same door, and Enterprise keeps its browser sign-in", async () => {
  await mountFresh();
  await expect(github().locator(".settings-panel__header .settings-card__chip")).toHaveText("Signed out");
  // The same shape as GitLab's: the hosted service named, browser first,
  // a token second (gh takes one), then the self-hosted row.
  const door = hostField(github(), "github.com");
  await expect(door).toContainText("github.com");
  await expect(door.getByRole("button", { name: "Sign in with browser" })).toHaveClass(/settings-button--primary/);
  await expect(door.getByRole("button", { name: "Use a token" })).toBeVisible();
  await expect(github()).toContainText("GitHub Enterprise");
  await expect(github()).toContainText("Enterprise Server or GHE.com");
  await expect(github().locator(".forge-door__terminal")).toContainText("gh auth login");
  await shoot("parity-github-signed-out", "section[aria-label='GitHub']");

  // Enterprise differs from self-managed GitLab on purpose: gh's device flow
  // works on GitHub Enterprise Server, so the browser is offered there too.
  await github().locator("input[aria-label='GitHub Enterprise hostname']").fill("ghe.acme.test");
  await github().getByRole("button", { name: "Continue" }).click();
  await expect(github().locator(".forge-door__chosen")).toHaveText("https://ghe.acme.test");
  await expect(github().getByRole("button", { name: "Sign in with browser" }).last()).toBeVisible();
  await expect(github().getByRole("button", { name: "Use a token" }).last()).toBeVisible();
  await expect(github()).toContainText("Add without signing in");
  await shoot("parity-github-enterprise", "section[aria-label='GitHub']");
});

test("GitHub: a GHE.com tenant signs in through the same Enterprise row", async () => {
  await mountFresh();
  await github().locator("input[aria-label='GitHub Enterprise hostname']").fill("https://octocorp.ghe.com/");
  await github().getByRole("button", { name: "Continue" }).click();
  await expect(github().locator(".forge-door__chosen")).toHaveText("https://octocorp.ghe.com");
  await expect(github().getByRole("button", { name: "Sign in with browser" }).last()).toBeVisible();
  await expect(github().getByRole("button", { name: "Use a token" }).last()).toBeVisible();
});

test("GitLab: a second self-managed instance after signing in to the first", async () => {
  await mountFresh();
  const box = gitlab().locator("input[aria-label='GitLab hostname']");
  for (const [index, host] of ["gitlab.one.example", "gitlab.two.example"].entries()) {
    await box.fill(host);
    await gitlab().getByRole("button", { name: "Continue" }).click();
    const token = gitlab().locator(`input[aria-label='Access token for ${host}']`);
    await expect(token).toBeFocused();
    await token.fill(`glpat-good-${index}`);
    await token.press("Enter");
    // The card says so, the host arrives as a row like GitHub's, and the
    // field is empty again for the next instance.
    await expect(gitlab()).toContainText(`Signed in to ${host} as o.dev.`);
    await expect(gitlab().locator(".settings-field", { hasText: host }).first()).toContainText("Signed in as o.dev");
    await expect(box).toHaveValue("");
  }
  await expect(gitlab().locator(".settings-panel__header .settings-card__chip")).toHaveText("Connected");
  // Connected through its instances, gitlab.com is an optional extra: below
  // the rows, and not the card's primary button.
  const saas = hostField(gitlab(), "gitlab.com");
  const saasButton = saas.getByRole("button", { name: "Sign in with browser" });
  await expect(saasButton).toBeVisible();
  await expect(saasButton).not.toHaveClass(/settings-button--primary/);
  const order = await gitlab().evaluate((section) => {
    const fields = [...section.querySelectorAll(".settings-field")].map((field) => field.textContent ?? "");
    return {
      saas: fields.findIndex((text) => text.startsWith("gitlab.com")),
      lastRow: fields.findLastIndex((text) => text.includes("Signed in as o.dev"))
    };
  });
  expect(order.saas).toBeGreaterThan(order.lastRow);
  await shoot("parity-gitlab-two-instances", "section[aria-label='GitLab']");
});

const mountConnected = (): Promise<void> =>
  page.evaluate(() => (window as unknown as HarnessWindow).__harness.mountSettings("light", "connected"));

test("GitHub: sign in another account on a host gh already holds", async () => {
  await mountSettings("light");
  const row = github().locator(".settings-field", { hasText: "Signed in as octo-dev" }).first();
  await row.getByRole("button", { name: "Sign in another account" }).click();
  await row.getByRole("button", { name: "Sign in with browser" }).click();
  await expect(row.locator(".forge-door__code")).toHaveText("6FE0-0737");
  await shoot("add-account-github-code", "section[aria-label='GitHub']");
  await approve("octo-bot");
  // gh made the new account active; the host followed it, and the card offers
  // the way back in one click.
  const outcome = github().locator(".forge-door__added");
  await expect(outcome).toContainText("Signed in octo-bot on github.com.");
  await expect(outcome).toContainText("It’s now the active gh account, so PwrGit reads github.com as octo-bot.");
  await shoot("add-account-github-done", "section[aria-label='GitHub']");
  await outcome.getByRole("button", { name: "Keep reading as octo-dev" }).click();
  const writes = await page.evaluate(
    () => (window as unknown as { __harness: { writes: unknown[] } }).__harness.writes
  );
  expect(writes).toContainEqual({ forgeHosts: { "github.com": { account: "octo-dev" } } });
});

test("GitHub: approving as the account already there is said, not called an add", async () => {
  await mountSettings("light");
  const row = github().locator(".settings-field", { hasText: "Signed in as octo-dev" }).first();
  await row.getByRole("button", { name: "Sign in another account" }).click();
  await row.getByRole("button", { name: "Sign in with browser" }).click();
  await expect(row.locator(".forge-door__code")).toHaveText("6FE0-0737");
  // The usual browser is still signed in as octo-dev, so that is who approves.
  await approve("octo-dev");
  const outcome = github().locator(".forge-door__added--same");
  await expect(outcome).toContainText("Still signed in to github.com as octo-dev");
  await expect(outcome).toContainText("private window");
  await expect(outcome.getByRole("button", { name: /Keep reading as/ })).toHaveCount(0);
  await shoot("add-account-github-same", "section[aria-label='GitHub']");
  await outcome.getByRole("button", { name: "Dismiss" }).click();
  await expect(github().locator(".forge-door__added")).toHaveCount(0);
});

test("GitLab: sign in as someone else says it replaces the account", async () => {
  await mountConnected();
  const row = gitlab().locator(".settings-field", { hasText: "Signed in as o.dev" }).first();
  await row.getByRole("button", { name: "Sign in as someone else" }).click();
  await expect(row).toContainText("Replaces o.dev on gitlab.com: glab keeps one account per host.");
  await expect(row.getByRole("button", { name: "Sign in with browser" })).toBeVisible();
  await expect(row.getByRole("button", { name: "Use a token" })).toBeVisible();
  await shoot("add-account-gitlab-replace", "section[aria-label='GitLab']");
  await row.getByRole("button", { name: "Cancel" }).click();
  await expect(row.getByRole("button", { name: "Sign in as someone else" })).toBeVisible();
});

test("Setup › Forges: the same door, and it still fits the dialog", async () => {
  // The smallest window the app allows: 600px tall leaves the wizard a 552px
  // dialog (92vh), which is what the Forges step was laid out to fit.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(760, 600));
  const bodyOverflow = (): Promise<number | null> =>
    page.evaluate(() => {
      const body = document.querySelector<HTMLElement>(".onboarding-wizard__body");
      return body === null ? null : body.scrollHeight - body.clientHeight;
    });
  try {
    await mountWizard();
    const panel = page.locator(".onboarding-wizard__panel");
    const signIn = panel.getByRole("button", { name: "Sign in to gitlab.com" });
    await expect(signIn).toBeVisible();
    await expect(panel).toContainText("Or run glab auth login");
    expect(await bodyOverflow()).toBeLessThanOrEqual(1);
    await shoot("wizard-signed-out", ".onboarding-wizard");

    // The tallest state of the step: the code must not push the step past
    // the dialog and into a scroller.
    await signIn.click();
    await expect(panel.locator(".forge-door__code")).toHaveText("WDJBMJHT");
    expect(await bodyOverflow()).toBeLessThanOrEqual(1);
    await shoot("wizard-device-code", ".onboarding-wizard");
  } finally {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1000, 1400));
  }
});
