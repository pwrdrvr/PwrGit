import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PWRGIT_PULL_STASH_MESSAGE } from "@pwrgit/shared";
import { CommandBus } from "../command-bus";
import type { DB } from "../persistence/db";
import { registerOperationHandlers } from "./operation-handlers";
import { createSystemGit } from "./test-support/system-git";
import { WorktreeOperationQueue } from "./worktree-operation-queue";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));
vi.mock("../logs", () => ({ logMain: vi.fn() }));
const git = createSystemGit();
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const req = { worktreeId: "local" };
async function fixture(count = 1, included = true) {
  const cwd = await mkdtemp(join(tmpdir(), "pull-conflict-"));
  roots.push(cwd);
  async function run(...args: string[]) {
    const result = await git(args, cwd);
    if (!result.ok) throw new Error(result.error.message);
    if (result.value.exitCode !== 0) throw new Error(result.value.stderr);
    return result.value.stdout.trimEnd();
  }
  const paths = Array.from({ length: count }, (_, i) => `a [${i}].txt`);
  const edit = (value: string) => Promise.all(paths.map(file => writeFile(join(cwd, file), value)));
  await run("init", "-b", "main");
  await run("config", "user.name", "Test");
  await run("config", "user.email", "test@example.invalid");
  await run("config", "core.autocrlf", "false");
  await edit("base\n");
  await run("add", ".");
  await run("commit", "-m", "base");
  await edit("saved\n");
  await run("stash", "push", "-u", "-m", `${PWRGIT_PULL_STASH_MESSAGE} [1068b16d-af82-47a9-85bc-a37a73ac310b]`);
  const stash = await run("rev-parse", "stash");
  await edit(included ? "saved\n" : "different\n");
  await run("commit", "-am", "first update");
  const includedCommit = await run("rev-parse", "HEAD");
  await edit("latest\n");
  await run("commit", "-am", "later update");
  const head = await run("rev-parse", "HEAD");
  await git(["stash", "apply", "--index", stash], cwd);
  expect((await run("ls-files", "-u")).split("\n")).toHaveLength(3 * count);
  await writeFile(join(cwd, "unrelated"), "keep\n");
  await run("add", "unrelated");
  const bus = new CommandBus();
  const db = { prepare: () => ({ get: () => ({ path: cwd, repoId: "repo" }) }) } as unknown as DB;
  let duringReplay: (() => Promise<void>) | undefined;
  let duringVerification: (() => Promise<void>) | undefined;
  const tracked = vi.fn<typeof git>(async (args, dir, options) => {
    const result = await git(args, dir, options);
    if (dir !== cwd && args.includes("apply")) await duringReplay?.();
    if (dir === cwd && args.includes("refs/stash")) await duringVerification?.();
    return result;
  });
  registerOperationHandlers(bus, db, { refreshWorktree: vi.fn(), refreshRepoWorktrees: vi.fn() }, new WorktreeOperationQueue(), tracked);
  const review = { head, stash, includedCommit, paths };
  const check = () => bus.dispatch("operation:checkPullStash", req);
  const restore = () => bus.dispatch("operation:restorePullStashConflicts", { ...req, review });
  const onReplay = (fn: () => Promise<void>) => { duringReplay = fn; };
  const onVerification = (fn: () => Promise<void>) => { duringVerification = fn; };
  return { cwd, check, restore, run, review, edit, tracked, onReplay, onVerification };
}

it.each([1, 2, 4])("restores only %i unchanged conflicts already included in HEAD, keeping the stash", async count => {
  const { cwd, check, restore, run, review, tracked } = await fixture(count);
  const before = await run("ls-files", "--stage");
  expect(await check()).toEqual({ ok: true, value: review });
  expect(await run("ls-files", "--stage")).toBe(before);
  expect(tracked.mock.calls.length).toBeLessThanOrEqual(20);
  expect(await restore()).toEqual({ ok: true, value: null });
  expect(tracked.mock.calls.length).toBeLessThanOrEqual(41);
  expect(await run("ls-files", "-u")).toBe("");
  expect(await run("status", "--porcelain")).toBe("A  unrelated");
  expect(await run("rev-parse", "stash")).toBe(review.stash);
  for (const file of review.paths) expect(await readFile(join(cwd, file), "utf8")).toBe("latest\n");
});

it("refuses local work absent from history, including a direct restore request", async () => {
  const { check, restore, run } = await fixture(1, false);
  const before = await run("ls-files", "--stage");
  expect(await check()).toMatchObject({ ok: false, error: { code: "pull_stash_not_in_history" } });
  expect((await restore()).ok).toBe(false);
  expect(await run("ls-files", "--stage")).toBe(before);
});

it("leaves an external staging operation alone even during the final replay", async () => {
  const { check, restore, run, onReplay } = await fixture();
  expect((await check()).ok).toBe(true);
  onReplay(async () => { await run("add", "-u"); });
  expect((await restore()).ok).toBe(false);
  expect(await run("show", ":a [0].txt")).toContain("<<<<<<<");
});

it("preserves a resolution saved during final Git verification", async () => {
  const { check, restore, run, cwd, edit, onVerification } = await fixture(2);
  expect((await check()).ok).toBe(true);
  const before = await run("ls-files", "--stage");
  onVerification(async () => { await edit("editor save\n"); });
  expect(await restore()).toMatchObject({ ok: false, error: { code: "pull_conflicts_changed" } });
  expect(await readFile(join(cwd, "a [0].txt"), "utf8")).toBe("editor save\n");
  expect(await run("ls-files", "--stage")).toBe(before);
});

it.each(["edit", "stage", "drop", "operation", "paths"])("rechecks after review and refuses a changed %s", async change => {
  const { check, restore, cwd, run, edit, review } = await fixture(2);
  expect((await check()).ok).toBe(true);
  if (change === "edit") await edit("user resolution\n");
  if (change === "stage") await run("add", "--", ":(literal)a [0].txt");
  if (change === "drop") await run("stash", "drop");
  if (change === "operation") await writeFile(join(cwd, ".git", "MERGE_HEAD"), review.head);
  if (change === "paths") review.paths.push("unrelated");
  const before = await run("ls-files", "--stage");
  const file = join(cwd, "a [0].txt");
  const content = await readFile(file);
  expect((await restore()).ok).toBe(false);
  expect(await run("ls-files", "--stage")).toBe(before);
  expect(await readFile(file)).toEqual(content);
});
