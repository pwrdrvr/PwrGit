import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type Page } from "@playwright/test";
import { forgeProduct } from "@pwrgit/shared";
import { launchApp, type AppHandle } from "./fixtures/electron-app";
import { createGitSandbox, type GitSandbox } from "./fixtures/git-sandbox";
import {
  addRootAndExpand,
  branchRow,
  expandBranchesSection,
  refBranchRow
} from "./fixtures/steps";

/**
 * Captures design-bundle artwork for the repo's PRs and `design/**` artboards.
 *
 * Opt-in only — it writes artifacts into a repo that publishes them, and a
 * caption changing is not a regression:
 *
 *   PWRGIT_DESIGN_SHOTS=1 npx playwright test -c playwright.config.ts design-shots.spec.ts
 *
 * The host estate is **100% contrived**. `fixtures/forge-cli-stubs/` goes on
 * `PATH` ahead of any real `gh`/`glab`, so no real account, instance or token
 * can reach an image that ships in a public repo — the rule `design/SOURCE.md`
 * states for anything under `design/assets/`.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const STUBS = join(HERE, "fixtures", "forge-cli-stubs");
const OUT =
  process.env["PWRGIT_DESIGN_SHOTS_DIR"] ??
  join(HERE, "..", "..", "..", "design", "assets");
const WINDOW = { width: 1180, height: 860 };

let handle: AppHandle | null = null;
let sandbox: GitSandbox | null = null;
let realPath: string | undefined;

test.skip(
  process.env["PWRGIT_DESIGN_SHOTS"] !== "1",
  "design captures are opt-in"
);

test.beforeEach(() => {
  // `launchApp` builds the child env from `process.env`, so prepending here is
  // what puts the stubs in front of a real CLI for the app under test.
  realPath = process.env["PATH"];
  process.env["PATH"] = `${STUBS}${delimiter}${realPath ?? ""}`;
});

test.afterEach(async () => {
  if (realPath !== undefined) process.env["PATH"] = realPath;
  if (handle !== null) {
    await handle.cleanup();
    handle = null;
  }
  sandbox?.cleanup();
  sandbox = null;
});

async function openSettings(app: AppHandle["app"]): Promise<Page> {
  const opened = app.waitForEvent("window");
  await app.evaluate(({ Menu }) => {
    for (const top of Menu.getApplicationMenu()?.items ?? []) {
      for (const item of top.submenu?.items ?? []) {
        if (item.label === "Settings…") {
          item.click();
          return;
        }
      }
    }
    throw new Error("Settings… menu item not found");
  });
  const settings = await opened;
  await settings.waitForSelector(".settings-screen");
  await app.evaluate(async ({ BrowserWindow }, size) => {
    const win = BrowserWindow.getAllWindows().find((candidate) =>
      candidate.webContents.getURL().includes("#settings")
    );
    if (win === undefined) throw new Error("no settings window to size");
    win.setBounds({ x: 0, y: 0, ...size });
  }, WINDOW);
  return settings;
}

test("Settings → Forges, on a contrived estate", async () => {
  mkdirSync(OUT, { recursive: true });
  handle = await launchApp({ theme: "dark" });
  const settings = await openSettings(handle.app);

  await settings.locator(".settings-nav__button", { hasText: "Forges" }).click();
  await settings.waitForSelector("section[aria-label='GitHub']");

  // A host somebody added by hand — the row that carries a sign-in command and
  // a Remove button. Added through the real field, so it is a real write.
  const gitlabHost = forgeProduct("gitlab").addHost.field;
  await settings.getByRole("textbox", { name: gitlabHost, exact: true }).fill("gitlab.contoso-labs.test");
  // Continue offers the sign-in door; listing the host is the step after it.
  const gitlab = settings.locator("section[aria-label='GitLab']");
  await gitlab.getByRole("button", { name: "Continue", exact: true }).click();
  await gitlab.getByRole("button", { name: "Add without signing in", exact: true }).click();
  await settings.waitForSelector("text=gitlab.contoso-labs.test");

  // One host deliberately switched off, so the neutral "Off" state is on screen
  // beside the ones that are on.
  await settings
    .getByLabel("Read GitHub status from ghe.contoso-labs.test")
    .click();
  await settings.waitForTimeout(1200);

  // Back to the top before the shutter: toggling a row scrolls the pane, and
  // the first section's header — the thing this change is about — is what
  // scrolls off.
  await settings.locator(".settings-content").evaluate((el) => {
    el.scrollTop = 0;
  });
  await settings.waitForTimeout(200);

  await settings.screenshot({ path: join(OUT, "forges-after.png") });

  // Folded: what the disclosure is for, and the state that proves each header
  // still says which product it is, how it is doing, and from where.
  await settings.getByRole("button", { name: "Collapse all" }).click();
  await settings.waitForTimeout(300);
  await settings.screenshot({ path: join(OUT, "forges-collapsed.png") });
});


/**
 * The branch-switching surfaces, for `design/Branch Switching and Ref Relevance
 * - UX Review.dc.html` and its PR.
 *
 * Runs identically against the code before and after the change, so it uses no
 * selector the old build lacks — capture "before" by checking the renderer
 * sources out at the base commit, building, and running this with
 * `PWRGIT_DESIGN_SHOTS_DIR` pointed somewhere else.
 *
 * The repository is **100% contrived**: `git-sandbox.ts` builds it under a temp
 * dir with `GIT_CONFIG_GLOBAL=/dev/null`, the profile is the seeded default,
 * and every branch name here is invented. Nothing in the frame came from a real
 * account or a real repository — the rule `design/SOURCE.md` states for
 * anything that ships under `design/assets/`.
 */
test("branch lists and the refs browser, on a contrived repository", async () => {
  mkdirSync(OUT, { recursive: true });
  sandbox = createGitSandbox();
  const box = sandbox;
  const repo = box.makeRepoBehindRemote("northwind-labs");

  // Two branches whose remote was deleted — finished work, which is what fills
  // a short list on a repository that has been shipping for a while.
  for (const merged of ["fix/tray-chord-dismiss", "feat/editor-blur-styles"]) {
    repo.createBranch(merged);
    box.git(repo.path, "push", "-u", "origin", merged);
    box.git(repo.path, "push", "origin", "--delete", merged);
  }
  // One branch still in flight, and four more that exist only on the remote.
  repo.createBranch("feat/headless-capture");
  box.git(repo.path, "push", "-u", "origin", "feat/headless-capture");
  // More remote-only branches than the six-row preview can hold, so which six
  // it picks is a visible choice rather than "all of them".
  for (const remoteOnly of [
    "fix/recording-permission",
    "codex/video-audio-selector",
    "deps/bump-app-server-protocol",
    "feat/lineage-scope",
    "fix/window-chrome-decision",
    "chore/regenerate-licenses",
    "feat/tray-audio-toggles",
    "fix/keychain-prompt"
  ]) {
    repo.createBranch(remoteOnly);
    box.git(repo.path, "push", "origin", remoteOnly);
    box.git(repo.path, "branch", "-D", remoteOnly);
  }
  box.git(repo.path, "fetch", "--prune", "origin");

  handle = await launchApp({ theme: "dark", worktreeRoot: box.worktreeRoot });
  const { app, window } = handle;
  await app.evaluate(async ({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, ...size });
  }, WINDOW);

  await addRootAndExpand(window, handle, box, "northwind-labs");
  await branchRow(window, "main").first().click();
  await expandBranchesSection(window, "northwind-labs");
  await window.getByRole("button", { name: /^Remotes/ }).click();
  await window.locator(".ref-remote__main", { hasText: "origin" }).click();

  // The repository, not the masthead above it.
  const block = window.locator(".repo-block").first();
  await block.scrollIntoViewIfNeeded();

  // A row carrying FOCUS, not hover. Focus reveals the same row controls, and
  // it keeps the pointer off the branch name — whose copy card would otherwise
  // cover the two rows underneath, and would cover different rows in each build
  // this scenario is run against.
  await refBranchRow(window, "feat/headless-capture").focus();
  // Park the pointer on inert chrome, or the last control clicked keeps its
  // hover tint and reads as a second highlighted row.
  await window.mouse.move(6, 6);
  await window.waitForTimeout(400);
  await window
    .getByTestId("sidebar")
    .screenshot({ path: join(OUT, "branch-switch-sidebar.png") });

  await window
    .getByRole("button", { name: /^View all \d+ branches…$/ })
    .click();
  const browser = window.getByRole("dialog", {
    name: "northwind-labs branches, tags, and remotes"
  });
  await browser.waitFor();
  await window.waitForTimeout(500);
  await browser.screenshot({ path: join(OUT, "branch-switch-browser.png") });
});


/**
 * The dirty-switch prompt, for the branch-switching artboard and its PR.
 *
 * 100% contrived, same rules as the capture above: a fixture repository under a
 * temp dir, the seeded default profile, and invented file names.
 */
test("the uncommitted-changes prompt, on a contrived repository", async () => {
  mkdirSync(OUT, { recursive: true });
  sandbox = createGitSandbox();
  const box = sandbox;
  const repo = box.makeRepo("northwind-labs");
  box.commit(repo.path, "capture-window.ts", "base");
  box.commit(repo.path, "capture-audio.ts", "base");
  box.git(repo.path, "switch", "-c", "feat/lineage-scope");
  box.commit(repo.path, "capture-window.ts", "rewritten on the branch");
  box.git(repo.path, "switch", "main");
  for (const file of [
    "capture-audio.ts",
    "capture-session.ts",
    "tray-menu.ts"
  ]) {
    writeFileSync(join(repo.path, file), "work in progress\n");
  }

  handle = await launchApp({ theme: "dark" });
  const { app, window } = handle;
  await app.evaluate(async ({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, ...size });
  }, WINDOW);

  await addRootAndExpand(window, handle, box, "northwind-labs");
  await branchRow(window, "main").first().click();
  await expandBranchesSection(window, "northwind-labs");
  await refBranchRow(window, "feat/lineage-scope").dblclick();
  const prompt = window.locator(".modal--choice");
  await prompt.waitFor();
  await window.mouse.move(6, 6);
  await window.waitForTimeout(400);
  await prompt.screenshot({ path: join(OUT, "dirty-switch-prompt.png") });
});

/**
 * The ⌘K palette's order when a repository's name is typed, inside that
 * repository, for the palette-ordering PR (#358 put the focused repository's
 * same-named checkout above it; files, commits and the repository's own
 * checkouts sat above a name typed in part).
 *
 * Invented repositories under a temp dir; nothing came from a real account.
 */
test("the ⌘K palette for a repository's name, on contrived repositories", async () => {
  mkdirSync(OUT, { recursive: true });
  sandbox = createGitSandbox();
  const box = sandbox;
  const repo = box.makeRepo("orbit-console");
  box.commit(repo.path, "orbit-console-notes.md", "docs: orbit console overview");
  box.commit(repo.path, "orbit-console-boot.ts", "feat: orbit console boot screen");
  box.commit(repo.path, "orbit-console-tray.ts", "fix: orbit console tray icon");
  // A checkout on a branch named like the repository, as agents make them,
  // and others whose folders carry the repository's name.
  for (const branch of ["orbit-console", "fix/orbit-console-crash", "feat/telemetry"]) {
    repo.addWorktree(branch);
  }
  box.makeRepo("orbit-docs");
  box.makeRepo("lunar-api");

  handle = await launchApp({ theme: "dark" });
  const { app, window } = handle;
  await app.evaluate(async ({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, ...size });
  }, WINDOW);

  await addRootAndExpand(window, handle, box, "orbit-console");
  await branchRow(window, "main").first().click();
  await window.mouse.move(6, 6);

  for (const [query, shot] of [
    ["Orbit-Console", "palette-exact-name.png"],
    ["orbit-c", "palette-name-begun.png"]
  ] as const) {
    await window.keyboard.press("Meta+k");
    const panel = window.locator(".overlay-panel");
    await panel.waitFor();
    await window.locator(".overlay-search input").fill(query);
    // Files are debounced 120ms behind the repository search; wait for the
    // last group to land, then for the status chips to settle.
    await window
      .locator(".overlay-result", { hasText: "orbit-console-notes.md" })
      .waitFor();
    await window.waitForTimeout(300);
    await panel.screenshot({ path: join(OUT, shot) });
    await window.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
  }
});

/**
 * Fetch ▾ and the minimised run, for `design/Fetch Toast and Scope - UX
 * Review.dc.html` and its PR.
 *
 * Five invented repositories. `ledger-web` has a second remote that does not
 * exist, so the run finishes with a failure; `orbit-deploy`'s origin is a
 * local `git://` port that accepts and never answers (remote-activity.spec's
 * wedge), so the run stays live until the test drops the socket. Nothing in
 * the frame came from a real account or repository.
 */
test("Fetch ▾, the run's dialog and its toast, on contrived repositories", async () => {
  mkdirSync(OUT, { recursive: true });
  sandbox = createGitSandbox();
  const box = sandbox;
  for (const name of ["atlas-api", "billing-core", "northwind-labs"]) {
    box.makeRepoBehindRemote(name);
  }
  const ledger = box.makeRepoBehindRemote("ledger-web");
  box.git(
    ledger.path,
    "remote",
    "add",
    "mirror",
    join(box.reposDir, "does-not-exist.git")
  );
  const held: Socket[] = [];
  const silent = createServer((socket) => {
    held.push(socket);
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const address = silent.address();
  if (address === null || typeof address === "string") {
    throw new Error("silent remote did not bind");
  }
  const orbit = box.makeRepoBehindRemote("orbit-deploy");
  box.git(
    orbit.path,
    "remote",
    "set-url",
    "origin",
    `git://127.0.0.1:${address.port}/orbit-deploy.git`
  );

  try {
    handle = await launchApp({ theme: "dark" });
    const { app, window } = handle;
    await app.evaluate(async ({ BrowserWindow }, size) => {
      BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, ...size });
    }, WINDOW);
    await addRootAndExpand(window, handle, box, "atlas-api");

    // 1. The scope and schedule menu.
    await window.getByRole("button", { name: "Sync options" }).click();
    await window
      .locator('[role="menuitemradio"]', { hasText: "Every 5 minutes" })
      .click();
    // The menu stays open after a pick, checked on the new interval.
    await window.locator(".pop-menu__heading").waitFor();
    await window.mouse.move(6, 6);
    await window.waitForTimeout(300);
    await window.screenshot({ path: join(OUT, "fetch-menu.png") });
    await window.keyboard.press("Escape");

    // 2. A first run: the dialog, live, with orbit-deploy still fetching.
    await window.getByRole("button", { name: "Fetch all repos" }).click();
    const dialog = window.getByRole("dialog", { name: "Fetch all repositories" });
    await dialog.waitFor();
    await window.waitForTimeout(1500);
    await window.screenshot({ path: join(OUT, "fetch-dialog-running.png") });

    // 3. It minimises itself after four seconds on a first run.
    await dialog.waitFor({ state: "detached", timeout: 10_000 });
    const toast = window.locator(".bulk-sync-toast");
    await toast.waitFor();
    await window.waitForTimeout(600);
    await window.screenshot({ path: join(OUT, "fetch-toast-running.png") });
    await toast.screenshot({ path: join(OUT, "fetch-toast-running-crop.png") });

    // 4. Drop the wedge: the run ends with failures, and the toast stays.
    for (const socket of held) socket.destroy();
    await toast.getByRole("button", { name: "Dismiss" }).waitFor({ timeout: 20_000 });
    await window.waitForTimeout(400);
    await toast.screenshot({ path: join(OUT, "fetch-toast-failed-crop.png") });

    // 5. Back to the dialog, from the toast.
    await toast.getByRole("button", { name: "Show details" }).click();
    await dialog.waitFor();
    await window.mouse.move(6, 6);
    await window.waitForTimeout(500);
    await window.screenshot({ path: join(OUT, "fetch-dialog-finished.png") });
    await dialog.getByRole("button", { name: "Close" }).click();

    // 6. Fetch recent becomes the face.
    await window.getByRole("button", { name: "Sync options" }).click();
    await window
      .locator('[role="menuitemradio"]', { hasText: "Fetch recent repositories" })
      .click();
    // Picking sets the face; the face runs it. The remembered view is now
    // the toast.
    await window.getByRole("button", { name: "Fetch recent repos" }).click();
    await window.locator(".bulk-sync-toast").waitFor();
    await window.mouse.move(6, 6);
    await window.waitForTimeout(800);
    await window
      .locator(".sidebar-toolbar")
      .screenshot({ path: join(OUT, "fetch-recent-toolbar.png") });
  } finally {
    for (const socket of held) socket.destroy();
    silent.close();
  }
});

/**
 * The gh default-repository warning: a fork checkout whose `upstream` would
 * receive a bare `gh pr create`. Invented owners and repository; nothing is
 * fetched, so the remotes need not exist. Captures the header chip, then the
 * Repository setup sheet's GitHub CLI page it opens.
 */
test("the gh default-repository warning, on a contrived fork checkout", async () => {
  mkdirSync(OUT, { recursive: true });
  sandbox = createGitSandbox();
  const box = sandbox;
  const repo = box.makeRepo("northwind-labs");
  box.commit(repo.path, "capture-window.ts", "base");
  box.git(repo.path, "remote", "add", "origin", "git@github.com:mara-quill/northwind-labs.git");
  box.git(repo.path, "remote", "add", "upstream", "git@github.com:northwind-oss/northwind-labs.git");
  // PWRGIT_GH_SHOT: unset (default), "set" (on the fork: no warning), or
  // "moved-on" (set to the original, then Pull's "this fork has moved on"
  // answered "Pull from origin only").
  const shot = process.env["PWRGIT_GH_SHOT"] ?? "unset";
  if (shot === "set") box.git(repo.path, "config", "remote.origin.gh-resolved", "base");
  if (shot === "moved-on") box.git(repo.path, "config", "remote.upstream.gh-resolved", "base");

  // A signed-out gh: the warning is read from Git config alone, and a token
  // would send PwrGit's change-request reader to api.github.com.
  const signedOut = join(dirname(box.reposDir), "gh-signed-out");
  mkdirSync(signedOut, { recursive: true });
  writeFileSync(join(signedOut, "gh"), "#!/bin/sh\n[ \"$1\" = \"--version\" ] && echo \"gh version 2.99.0 (contrived)\" && exit 0\nexit 1\n", { mode: 0o755 });
  process.env["PATH"] = `${signedOut}${delimiter}${process.env["PATH"] ?? ""}`;
  handle = await launchApp({ theme: "dark" });
  const { app, window } = handle;
  await app.evaluate(async ({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, ...size });
  }, WINDOW);

  if (shot === "moved-on") {
    // The answer lives where the Pull card writes it, keyed by the repo id
    // (sha1 of its path, `hashId` in repo-indexer.ts). Seeded before the
    // folder is added, as if answered in an earlier session.
    const ids = [...new Set([repo.path, realpathSync(repo.path)])].map((path) =>
      createHash("sha1").update(path).digest("hex").slice(0, 12)
    );
    await window.evaluate((keys) => {
      for (const id of keys) window.localStorage.setItem(`pwrgit.forkMovedOn.${id}`, "tracked");
    }, ids);
  }
  await addRootAndExpand(window, handle, box, "northwind-labs");
  await branchRow(window, "main").first().click();
  const header = window.locator(".wt-header");
  await header.waitFor();
  await window.waitForTimeout(800);
  await window.mouse.move(6, 6);
  await header.screenshot({ path: join(OUT, `gh-default-header-${shot}.png`) });

  const chip = window.locator(".discovery-gh-chip");
  if ((await chip.count()) === 0) return;
  await chip.click();
  const sheet = window.locator(".repository-setup");
  await sheet.waitFor();
  await window.mouse.move(6, 6);
  await window.waitForTimeout(400);
  await sheet.screenshot({ path: join(OUT, `gh-default-sheet-${shot}.png`) });
});
