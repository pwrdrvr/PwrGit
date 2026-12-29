// @vitest-environment jsdom
/** A remote row finds its local branch by name, not by walking every local branch. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ok, type LocalBranchSummary, type RemoteBranchSummary, type Repo, type RepoRefs } from "@pwrgit/shared";

const { dispatch } = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ dispatch, subscribe: () => () => undefined }));

import { RepoRefsModal } from "./RepoRefsModal";

const sha = "a".repeat(40);
const repo: Repo = { id: "r", name: "lumen", path: "/repos/lumen", profileId: "p", pinned: false, worktrees: [] };

/** Local branch names read to redraw the Remotes tab. */
async function nameReads(locals: number, remotes: number): Promise<number> {
  let reads = 0;
  const branches = Array.from({ length: locals }, (_, index) => ({
    get name() {
      reads += 1;
      return `local-${index}`;
    },
    fullName: `refs/heads/local-${index}`, head: sha, ahead: 0, behind: 0, checkedOutWorktreeIds: []
  }) as unknown as LocalBranchSummary);
  const rows = Array.from({ length: remotes }, (_, index): RemoteBranchSummary => ({
    remote: "origin", name: `topic-${index}`, qualifiedName: `origin/topic-${index}`,
    fullName: `refs/remotes/origin/topic-${index}`, head: sha
  }) as unknown as RemoteBranchSummary);
  dispatch.mockImplementation((name: string) => Promise.resolve(
    name === "repo:remoteBranches" ? ok({ rows, total: rows.length })
      : name === "forge:hosts" ? ok({ hosts: [], overrides: {} })
        : name === "pr:openList" ? ok({ forge: null, fetchedAt: null, truncated: false, entries: [], remotes: [] })
          : ok({ rows: [], total: 0 })
  ));
  const refs = {
    branches, previewTags: [], tagCount: 0,
    remotes: [{ name: "origin", fetchUrl: "x", pushUrl: "x", skipFetchAll: false, previewBranches: [], branchCount: remotes }]
  } as unknown as RepoRefs;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const draw = (now: number): Promise<void> => act(async () => root.render(
    <RepoRefsModal
      repo={repo} refs={refs} focusedWorktree={null} now={now} initialTab="remotes" onRefresh={() => undefined}
      onRevealWorktree={() => undefined} onCreateWorktree={() => undefined} onClose={() => undefined}
    />
  ));
  await draw(0);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 250)); });
  expect(container.textContent).toContain(`topic-${remotes - 1}`);
  reads = 0;
  await draw(1);
  await act(async () => root.unmount());
  container.remove();
  return reads;
}

it("redraws remote rows without rereading every local branch for each", async () => {
  const [few, many] = [await nameReads(40, 10), await nameReads(40, 160)];
  // The local branches are the same, so more remote rows may not read them more.
  expect(many).toBeLessThan(few * 1.5);
});
