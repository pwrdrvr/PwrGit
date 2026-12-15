import { expect, test } from "@playwright/test";
import { join } from "node:path";
import { launchApp, type AppHandle } from "./fixtures/electron-app";
import { createGitSandbox, type GitSandbox } from "./fixtures/git-sandbox";
import { addRootAndExpand, branchRow, expandRepoGroup, pickPaletteHit, primaryShortcut } from "./fixtures/steps";

let sandbox: GitSandbox | null = null;
let handle: AppHandle | null = null;

test.afterEach(async () => {
  if (handle !== null) {
    await handle.cleanup();
    handle = null;
  }
  sandbox?.cleanup();
  sandbox = null;
});

for (const pullFirst of [false, true]) {
  const scenario = pullFirst
    ? "Pull leaves a re-cut tag alone until Fetch flags it"
    : "Fetch flags a re-cut tag without moving it";
  test(`${scenario}, and Take origin's moves it and its chip`, async () => {
    test.setTimeout(90_000);
    sandbox = createGitSandbox();
    const box = sandbox;
    const repo = box.makeRepoWithRemote("release-demo");
    box.commit(repo.path, "release.txt", "Prepare release 1.2.3");
    const oldHead = box.git(repo.path, "rev-parse", "HEAD");
    box.git(repo.path, "tag", "-a", "-m", "Release 1.2.3", "v1.2.3");
    box.git(repo.path, "push", "origin", "main", "--tags");
    box.commit(repo.path, "notes.txt", "Refresh release 1.2.3 notes");
    const newHead = box.git(repo.path, "rev-parse", "HEAD");
    box.git(repo.path, "push", "origin", "main");
    // Re-cut from a separate clone: the user's checkout keeps its old tag.
    const publisher = join(box.worktreeRoot, "publisher");
    box.git(repo.path, "clone", repo.remotePath, publisher);
    box.git(publisher, "push", "origin", ":refs/tags/v1.2.3");
    box.git(publisher, "tag", "-d", "v1.2.3");
    box.git(publisher, "tag", "-a", "-m", "Reissued release 1.2.3", "v1.2.3");
    box.git(publisher, "push", "origin", "refs/tags/v1.2.3");
    const oldObject = box.git(repo.path, "rev-parse", "v1.2.3");
    if (pullFirst) box.git(repo.path, "reset", "--hard", oldHead);

    handle = await launchApp({ worktreeRoot: box.worktreeRoot, theme: "light" });
    const { window } = handle;
    const nativeWindow = await handle.app.browserWindow(window);
    await nativeWindow.evaluate((win) => win.setIgnoreMouseEvents(true));
    await addRootAndExpand(window, handle, box, "release-demo");
    await branchRow(window, "main").click();
    const toggle = window.getByRole("button", { name: /^Tags 1/ });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const tag = window.locator(".ref-tag-row", { hasText: "v1.2.3" });
    await expect(tag).toContainText(oldHead.slice(0, 7));
    const oldRow = window.locator(`.graph-row[data-hash="${oldHead}"]`);
    const newRow = window.locator(`.graph-row[data-hash="${newHead}"]`);
    await expect(oldRow.locator(".commit-tag--tag .commit-tag__name")).toHaveText("v1.2.3");

    const attention = window.locator(".ref-tag-attention");
    if (pullFirst) {
      // Wait for a real fast-forward before checking the tag and requesting Fetch.
      await window.getByRole("button", { name: /^Pull/ }).click();
      await expect.poll(() => box.git(repo.path, "rev-parse", "HEAD"), { timeout: 20_000 }).toBe(newHead);
      expect(box.git(repo.path, "rev-parse", "v1.2.3")).toBe(oldObject);
      await expect(attention).toHaveCount(0);
    }

    // Explicit Fetch checks origin's tags in the background. Tracked Pull skips that check.
    await window.getByRole("button", { name: "Fetch", exact: true }).click();
    await expect(attention).toHaveText(/1 tag differs from origin/, { timeout: 20_000 });
    expect(box.git(repo.path, "rev-parse", "v1.2.3")).toBe(oldObject);
    await expect(tag).toContainText(oldHead.slice(0, 7));
    expect(box.git(repo.path, "rev-parse", "HEAD")).toBe(newHead);

    await attention.click();
    const browser = window.getByRole("dialog", { name: "release-demo branches, tags, and remotes" });
    await expect(browser.locator(".refs-tag-filter.is-active")).toContainText("Differ");
    const row = browser.locator('.refs-tag-table__row[data-tag-status="differs"]', { hasText: "v1.2.3" });
    await expect(row).toContainText("differs from origin");
    await row.getByRole("button", { name: "Take origin's v1.2.3" }).click();
    const confirm = window.locator(".modal--dialog");
    await expect(confirm).toContainText("Replace local tag v1.2.3 with origin's?");
    await confirm.locator(".modal__create").click();

    await expect.poll(() => box.git(repo.path, "rev-parse", "v1.2.3^{}"), { timeout: 20_000 }).toBe(newHead);
    // The previous value is pinned by a real ref, so gc keeps it.
    expect(box.git(repo.path, "for-each-ref", "--format=%(objectname)", "refs/pwrgit/replaced-tags/")).toBe(oldObject);
    await expect(browser.locator('.refs-tag-table__row[data-tag-status="differs"]')).toHaveCount(0);
    await browser.getByRole("button", { name: "Close" }).first().click();
    await expect(newRow.locator(".commit-tag--tag .commit-tag__name")).toHaveText("v1.2.3");
    await expect(oldRow.locator(".commit-tag--tag")).toHaveCount(0);
    await expect(attention).toHaveCount(0);
  });
}

test("browses, creates, deletes, and explicitly reviews remote tag actions", async () => {
  test.setTimeout(90_000);
  sandbox = createGitSandbox();
  const box = sandbox;
  const repo = box.makeRepoBehindRemote("tag-refs");
  const target = box.git(repo.path, "rev-parse", "HEAD");
  box.git(repo.path, "tag", "v1.0-light", target);
  box.git(
    repo.path,
    "tag",
    "--annotate",
    "--message",
    "Release 1.0\n\nVerified annotation metadata",
    "v1.0",
    target
  );
  for (let index = 0; index < 60; index += 1) {
    box.git(
      repo.path,
      "tag",
      `archive/build-${String(index).padStart(3, "0")}`,
      target
    );
  }

  handle = await launchApp({ worktreeRoot: box.worktreeRoot });
  const { window } = handle;
  await addRootAndExpand(window, handle, box, "tag-refs");

  const tagsToggle = window.getByRole("button", { name: /^Tags 62/ });
  await tagsToggle.click();
  await expect(window.locator(".ref-tag-row")).toHaveCount(6);
  const viewAll = window.getByRole("button", { name: "View all 62 tags…" });
  await viewAll.click();

  const browser = window.getByRole("dialog", {
    name: "tag-refs branches, tags, and remotes"
  });
  await expect(browser.getByRole("button", { name: /^Tags 62/ })).toHaveClass(
    /is-active/
  );
  await expect(browser.locator(".refs-page-footer")).toContainText(
    "Showing 50 of 62"
  );
  await expect(browser.locator(".refs-tag-table .refs-table__row")).toHaveCount(
    50
  );

  const filter = browser.getByPlaceholder("Filter tags…");
  await filter.fill("v1.0");
  await expect(browser.locator(".refs-tag-table .refs-table__row")).toHaveCount(2);
  const annotated = browser.locator(".refs-tag-table .refs-table__row", {
    hasText: "v1.0"
  }).filter({ hasText: "annotated" });
  await expect(annotated).toContainText("tag");
  await expect(annotated).toContainText("commit");
  await expect(annotated).toContainText("Release 1.0");
  await expect(annotated).toContainText("PwrGit Test");
  await expect(annotated.getByRole("button", { name: "New worktree" })).toHaveCount(
    0
  );

  // Search runs over every local tag, not just the first 50 delivered.
  await filter.fill("build-059");
  await expect(browser.locator(".refs-tag-table .refs-table__row")).toHaveCount(1);
  await expect(browser).toContainText("archive/build-059");

  await filter.fill("");
  await browser.getByRole("button", { name: "Create tag…" }).click();
  const create = window.getByRole("dialog", { name: "Create tag in tag-refs" });
  await create.getByRole("textbox", { name: "Tag name" }).fill("candidate/2.0");
  // A branch name, not an object id: the dialog resolves it and shows the
  // commit, and the tag is still written at the resolved id.
  await create.getByRole("textbox", { name: "Target" }).fill("main");
  await expect(create.locator(".refs-tag-resolved__sha")).toHaveText(
    target.slice(0, 7)
  );
  await expect(create).toContainText("main is here now");
  await create.getByRole("combobox", { name: "Tag kind" }).selectOption(
    "annotated"
  );
  await create
    .getByRole("textbox", { name: "Annotation" })
    .fill("Candidate 2.0\n\nReviewed in Playwright");
  await create.getByRole("button", { name: "Create tag" }).click();
  await expect(create).toHaveCount(0);
  expect(box.git(repo.path, "cat-file", "-t", "refs/tags/candidate/2.0")).toBe(
    "tag"
  );
  expect(
    box.git(repo.path, "rev-parse", "refs/tags/candidate/2.0^{}")
  ).toBe(target);

  await filter.fill("candidate/2.0");
  const candidate = browser.locator(".refs-tag-table .refs-table__row", {
    hasText: "candidate/2.0"
  });
  await expect(candidate).toBeVisible();
  await candidate.getByRole("button", { name: "Remote…" }).click();
  let remote = window.getByRole("dialog", {
    name: "Manage remote tag candidate/2.0"
  });
  await remote.getByRole("button", { name: "Review action" }).click();
  await expect(remote).toContainText("requires it to remain absent", {
    timeout: 20_000
  });
  await remote.getByRole("button", { name: "Push tag" }).click();
  await expect(remote).toContainText("pushed", { timeout: 20_000 });
  await expect
    .poll(() =>
      box.git(
        repo.path,
        "ls-remote",
        "--tags",
        "origin",
        "refs/tags/candidate/2.0"
      )
    )
    .not.toBe("");
  await remote.getByRole("button", { name: "Close" }).click();

  // Remote deletion is not coupled to local deletion: it gets its own fresh
  // remote-object review and exact leased confirmation.
  await candidate.getByRole("button", { name: "Remote…" }).click();
  remote = window.getByRole("dialog", {
    name: "Manage remote tag candidate/2.0"
  });
  await remote
    .getByRole("combobox", { name: "Remote tag action" })
    .selectOption("delete");
  await remote.getByRole("button", { name: "Review action" }).click();
  await expect(remote).toContainText("remain exactly the object shown", {
    timeout: 20_000
  });
  await remote.getByRole("button", { name: "Delete remote tag" }).click();
  await expect(remote).toContainText("deleted", { timeout: 20_000 });
  await expect
    .poll(() =>
      box.git(
        repo.path,
        "ls-remote",
        "--tags",
        "origin",
        "refs/tags/candidate/2.0"
      )
    )
    .toBe("");
  await remote.getByRole("button", { name: "Close" }).click();

  await candidate
    .getByRole("button", { name: "Actions for tag candidate/2.0" })
    .click();
  await window.getByRole("menuitem", { name: /^Delete local tag…/ }).click();
  // The menu item's name ("Delete local tag…") is a prefix of the confirm
  // label — reach the confirm by its dialog, as e2e/AGENTS.md prescribes.
  await window.locator(".modal--dialog .modal__create").click();
  await expect(candidate).toHaveCount(0);
  expect(box.git(repo.path, "tag", "--list", "candidate/2.0")).toBe("");
});

test("tags a commit straight from the lineage graph", async () => {
  test.setTimeout(90_000);
  sandbox = createGitSandbox();
  const box = sandbox;
  const repo = box.makeRepo("tag-from-graph");
  box.commit(repo.path, "one.txt", "the commit to tag");
  box.commit(repo.path, "two.txt", "later work on main");
  const target = box.git(repo.path, "rev-parse", "HEAD~1");
  const headBefore = box.git(repo.path, "rev-parse", "HEAD");

  handle = await launchApp({ worktreeRoot: box.worktreeRoot });
  const { window } = handle;
  await addRootAndExpand(window, handle, box, "tag-from-graph");
  await branchRow(window, "main").first().click();

  const row = window.locator(".graph-row", { hasText: "the commit to tag" });
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.click({ button: "right" });
  await window
    .getByRole("menu", { name: "Commit actions" })
    .getByRole("menuitem", { name: "Tag this commit…" })
    .click();

  const create = window.getByRole("dialog", {
    name: "Create tag in tag-from-graph"
  });
  // Seeded from the commit that was right-clicked — not HEAD, and not blank.
  await expect(create.locator(".refs-tag-resolved__sha")).toHaveText(
    target.slice(0, 7)
  );
  await expect(create).toContainText("the commit to tag");
  await create.getByRole("textbox", { name: "Tag name" }).fill("v0.9.0");
  await create.getByRole("button", { name: "Create tag" }).click();
  await expect(create).toHaveCount(0);

  expect(box.git(repo.path, "rev-parse", "refs/tags/v0.9.0")).toBe(target);
  // The chip appears without waiting out the lane cache. `tag:create` used to
  // emit only `repo:changed`, which the graph does not subscribe to, so the tag
  // the user had just made stayed invisible here for LANE_TTL_MS (30s). The
  // default expect timeout is far under that, which is the point.
  await expect(row.locator(".commit-tag--tag .commit-tag__name")).toHaveText("v0.9.0");
  // Tagging never moves a checkout — HEAD is exactly where it was, not merely
  // somewhere other than the tagged commit.
  expect(box.git(repo.path, "rev-parse", "HEAD")).toBe(headBefore);
});

test("locates old tags across repositories and keeps one prominent chip", async ({}, testInfo) => {
  test.setTimeout(90_000);
  sandbox = createGitSandbox();
  const box = sandbox;
  const repo = box.makeRepo("release-history");
  const ancestor = box.git(repo.path, "rev-parse", "HEAD");
  box.git(repo.path, "commit", "--allow-empty", "-m", "Release milestone commit");
  const target = box.git(repo.path, "rev-parse", "HEAD");
  box.git(repo.path, "tag", "v2.9.0", target);
  box.git(repo.path, "tag", "v2.10.0", target);
  box.git(repo.path, "tag", "-a", "milestone", "-m", "Release milestone", target);
  box.git(repo.path, "tag", "build/123", target);
  box.git(repo.path, "tag", "source-tree", "HEAD^{tree}");
  for (let i = 0; i < 155; i += 1) box.git(repo.path, "commit", "--allow-empty", "-m", `Development ${i + 1}`);
  box.makeRepo("other-project");
  handle = await launchApp({ worktreeRoot: box.worktreeRoot, theme: "dark" });
  const { window } = handle;
  const nativeWindow = await handle.app.browserWindow(window);
  await nativeWindow.evaluate((win) => win.setIgnoreMouseEvents(true));
  await addRootAndExpand(window, handle, box, "other-project");
  await branchRow(window, "main").click();
  await expect(window.locator(".graph-row").first()).toBeVisible();
  const group = await expandRepoGroup(window, "release-history");
  const block = window.locator(".repo-block", { has: group });
  const toggle = block.getByRole("button", { name: /^Tags 5/ });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(
    block.getByRole("button", {
      name: "Locate tag source-tree in lineage — unavailable, this tag points at a tree, not a commit"
    })
  ).toBeDisabled();
  await block.getByRole("button", { name: "Locate tag v2.10.0 in lineage", exact: true }).click();
  const row = window.locator(`.graph-row[data-hash="${target}"]`);
  await expect(row).toBeInViewport();
  await expect(row.locator(".commit-tag--tag")).toHaveCount(1);
  await expect(row.locator(".commit-tag--tag .commit-tag__name")).toHaveText("v2.10.0");
  expect(box.git(repo.path, "symbolic-ref", "--short", "HEAD")).toBe("main");
  await window.screenshot({ path: testInfo.outputPath("tag-locator.png") });
  await block.getByRole("button", { name: "View all 5 tags…" }).click();
  const browser = window.getByRole("dialog", { name: "release-history branches, tags, and remotes" });
  await browser.getByRole("button", { name: "Locate tag build/123 in lineage", exact: true }).click();
  await expect(browser).toHaveCount(0);
  await expect(row).toBeInViewport();
  await expect(row.locator(".commit-tag--tag .commit-tag__name")).toHaveText("build/123");
  await expect(row.locator(".commit-tag--tag")).toHaveCount(1);

  // A later history refresh must not replay the tag navigation over a newer
  // manual selection, and HEAD should regain its normal automatic locator.
  const other = window.locator(".graph-row").filter({ has: window.locator(".commit-msg", { hasText: /^Development 155$/ }) });
  await other.click();
  await expect(other).toHaveClass(/is-focused/);
  box.git(repo.path, "commit", "--allow-empty", "-m", "After tag navigation");
  const newHead = box.git(repo.path, "rev-parse", "HEAD");
  await window.getByRole("button", { name: "Refresh worktrees for release-history" }).click();
  await expect(window.locator(`.graph-row[data-hash="${newHead}"]`)).toBeInViewport();
  await expect(other).toHaveClass(/is-focused/);
  await expect(row).not.toHaveClass(/is-focused/);

  // Ordinary search requests drop the tag label, but must keep their target
  // in the graph even when it only exists in the supplemental history window.
  for (const hash of [target, ancestor]) {
    await window.keyboard.press(primaryShortcut("k"));
    await window.locator(".overlay-search input").fill(hash);
    const result = window.locator(".overlay-result").filter({ hasText: hash.slice(0, 7) });
    await expect(result).toHaveCount(1);
    await pickPaletteHit(result);
    await expect(window.locator(".overlay-search")).toHaveCount(0);
    const revealed = window.locator(`.graph-row[data-hash="${hash}"]`);
    await expect(revealed).toBeInViewport();
    // Closing the palette can put an author byline under the pointer. Move
    // away and dismiss its interactive card before using the graph chrome.
    await window.mouse.move(0, 0);
    await window.keyboard.press("Escape");
    await expect(window.locator(".person-card")).toHaveCount(0);
    await window.locator(".only-me").click();
    box.git(repo.path, "commit", "--allow-empty", "-m", `Refresh after searching ${hash}`);
    const refreshedHead = box.git(repo.path, "rev-parse", "HEAD");
    await window.getByRole("button", { name: "Refresh worktrees for release-history" }).click();
    // Seeing the new HEAD proves the asynchronous history reload completed.
    await expect(window.locator(`.graph-row[data-hash="${refreshedHead}"]`)).toBeInViewport();
    await expect(revealed).toHaveClass(/is-focused/);
  }

});
