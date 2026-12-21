// @vitest-environment jsdom
//
// Cmd+K scoped remote branch discovery:
// - Never fans out remote branch discovery across all repositories.
// - Never runs live `ls-remote` on keystrokes (queries only the focused repo's
//   in-memory name-only cache via `cachedOnly: true`).
// - Offers an explicit "Check remotes in <repoName>" action for the focused repo.
// - Selecting an unfetched branch fetches ONLY that branch on demand and passes
//   a `remote_branch` hit to `onPick` (which opens New Worktree).
// - Clicking the Watch button fetches and watches ONLY that branch.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ok,
  type DiscoveredRemoteBranch,
  type RemoteBranchDiscoveryResult,
  type RepoSearchHit
} from "@pwrgit/shared";

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: (command: string, req: unknown) =>
    command === "settings:read"
      ? Promise.resolve({ ok: true, value: { general: { searchAllProfiles: false } } })
      : dispatch(command, req),
  subscribe: () => () => {},
  windowProfileId: () => "work"
}));

import { buildPaletteItems, RepoSwitcherOverlay } from "./RepoSwitcherOverlay";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const discoveredBranch: DiscoveredRemoteBranch = {
  remote: "origin",
  name: "codex/m5-navigation-traffic",
  qualifiedName: "origin/codex/m5-navigation-traffic",
  sourceRef: "refs/heads/codex/m5-navigation-traffic",
  trackingRef: "refs/remotes/origin/codex/m5-navigation-traffic",
  head: "abcdef1234567890abcdef1234567890abcdef12"
};

describe("buildPaletteItems with advertised remote branches", () => {
  it("deduplicates advertised branches already present as fetched remote_branch hits", () => {
    const fetchedHit: RepoSearchHit = {
      kind: "remote_branch",
      repoId: "repo-pwragent",
      repoName: "PwrAgent",
      name: discoveredBranch.name,
      remoteName: "origin",
      remoteRef: "refs/remotes/origin/codex/m5-navigation-traffic",
      path: "/src/PwrAgent",
      profileId: "work",
      profileName: "Work",
      worktreeCount: 1,
      pinned: false
    };
    const items = buildPaletteItems([], [fetchedHit], "m5-navigation", [], "repo-pwragent", undefined, {
      repoId: "repo-pwragent",
      repoName: "PwrAgent",
      branches: [discoveredBranch],
      offerCheck: true,
      refreshed: true
    });
    expect(items.some((item) => item.kind === "remote-advertised")).toBe(false);
    expect(items.map((item) => item.kind)).toEqual(["repo", "check-remotes"]);
  });
});

describe("RepoSwitcherOverlay focused-repo remote branch discovery", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onPick = vi.fn();
  const onClose = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      disconnect() {}
    });
    Element.prototype.scrollIntoView = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  async function typeQuery(value: string): Promise<void> {
    const input = container.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
    });
  }

  it("never calls remote:discoverBranches when no repo is focused", async () => {
    dispatch.mockImplementation((command: string) => {
      if (command === "repo:hiddenList") return Promise.resolve(ok([]));
      if (command === "repo:search") return Promise.resolve(ok([] as RepoSearchHit[]));
      return Promise.resolve(ok(null));
    });
    await act(async () => {
      root.render(
        <RepoSwitcherOverlay
          platform="darwin"
          commits={[]}
          commitContext={null}
          onClose={onClose}
          onPick={onPick}
          onPickCommit={() => {}}
          onPickFile={() => {}}
          profileCount={1}
        />
      );
    });
    await typeQuery("codex/m5-navigation-traffic");
    const discoverCalls = dispatch.mock.calls.filter(
      ([cmd]) => cmd === "remote:discoverBranches"
    );
    expect(discoverCalls).toHaveLength(0);
    expect(container.textContent).not.toContain("Check remotes in");
  });

  it("queries only cachedOnly for the focused repo while typing, then checks live on demand and fetches a picked branch", async () => {
    dispatch.mockImplementation((command: string, req: Record<string, unknown>) => {
      if (command === "repo:hiddenList") return Promise.resolve(ok([]));
      if (command === "repo:search") return Promise.resolve(ok([] as RepoSearchHit[]));
      if (command === "file:search") return Promise.resolve(ok([]));
      if (command === "remote:discoverBranches") {
        if (req["cachedOnly"] === true) {
          const empty: RemoteBranchDiscoveryResult = {
            rows: [],
            total: 0,
            unfetchedTotal: 0,
            remotesChecked: [],
            failures: [],
            fromCache: false
          };
          return Promise.resolve(ok(empty));
        }
        const live: RemoteBranchDiscoveryResult = {
          rows: [discoveredBranch],
          total: 1,
          unfetchedTotal: 1,
          remotesChecked: ["origin"],
          failures: [],
          fromCache: false
        };
        return Promise.resolve(ok(live));
      }
      if (command === "remote:fetchBranch") {
        return Promise.resolve(
          ok({
            remote: "origin",
            branch: discoveredBranch.name,
            trackingRef: discoveredBranch.trackingRef,
            watched: req["watch"] === true
          })
        );
      }
      return Promise.resolve(ok(null));
    });

    await act(async () => {
      root.render(
        <RepoSwitcherOverlay
          platform="darwin"
          commits={[]}
          commitContext={{
            repoId: "repo-pwragent",
            repoName: "PwrAgent",
            branch: "main",
            worktreeId: "wt-1",
            profileId: "work"
          }}
          onClose={onClose}
          onPick={onPick}
          onPickCommit={() => {}}
          onPickFile={() => {}}
          profileCount={1}
        />
      );
    });

    await typeQuery("m5-navigation");

    // Typing only ever queries cachedOnly for the focused repo — zero live ls-remote.
    const discoverWhileTyping = dispatch.mock.calls.filter(
      ([cmd]) => cmd === "remote:discoverBranches"
    );
    expect(discoverWhileTyping).toEqual([
      [
        "remote:discoverBranches",
        {
          repoId: "repo-pwragent",
          query: "m5-navigation",
          cachedOnly: true,
          limit: 20
        }
      ]
    ]);

    // Click "Check remotes in PwrAgent" to perform an explicit name-only check.
    const checkRow = container.querySelector<HTMLElement>(".overlay-result--command")!;
    expect(checkRow.textContent).toContain("Check remotes in PwrAgent");
    await act(async () => {
      checkRow.click();
    });

    expect(dispatch).toHaveBeenCalledWith("remote:discoverBranches", {
      repoId: "repo-pwragent",
      query: "m5-navigation",
      force: true,
      limit: 20
    });

    const branchRow = container.querySelector<HTMLElement>(".overlay-result--remote-advertised");
    expect(branchRow).not.toBeNull();
    expect(branchRow?.textContent).toContain("codex/m5-navigation-traffic");
    expect(branchRow?.textContent).toContain("PwrAgent · origin · not fetched");

    // Clicking the row fetches ONLY that single branch and passes a remote_branch hit to onPick.
    await act(async () => {
      branchRow!.click();
    });
    expect(dispatch).toHaveBeenCalledWith("remote:fetchBranch", {
      repoId: "repo-pwragent",
      remote: "origin",
      branch: "codex/m5-navigation-traffic"
    });
    expect(onPick).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "remote_branch",
        repoId: "repo-pwragent",
        profileId: "work",
        name: "codex/m5-navigation-traffic",
        remoteName: "origin",
        remoteRef: "refs/remotes/origin/codex/m5-navigation-traffic"
      })
    );
  });

  it("supports Fetch & watch directly on a cached unfetched branch row", async () => {
    dispatch.mockImplementation((command: string, req: Record<string, unknown>) => {
      if (command === "repo:hiddenList") return Promise.resolve(ok([]));
      if (command === "repo:search") return Promise.resolve(ok([] as RepoSearchHit[]));
      if (command === "file:search") return Promise.resolve(ok([]));
      if (command === "remote:discoverBranches" && req["cachedOnly"] === true) {
        const cached: RemoteBranchDiscoveryResult = {
          rows: [discoveredBranch],
          total: 1,
          unfetchedTotal: 1,
          remotesChecked: ["origin"],
          failures: [],
          fromCache: true
        };
        return Promise.resolve(ok(cached));
      }
      if (command === "remote:fetchBranch") {
        return Promise.resolve(
          ok({
            remote: "origin",
            branch: discoveredBranch.name,
            trackingRef: discoveredBranch.trackingRef,
            watched: true
          })
        );
      }
      return Promise.resolve(ok(null));
    });

    await act(async () => {
      root.render(
        <RepoSwitcherOverlay
          platform="darwin"
          commits={[]}
          commitContext={{
            repoId: "repo-pwragent",
            repoName: "PwrAgent",
            branch: "main",
            worktreeId: "wt-1",
            profileId: "work"
          }}
          onClose={onClose}
          onPick={onPick}
          onPickCommit={() => {}}
          onPickFile={() => {}}
          profileCount={1}
        />
      );
    });

    await typeQuery("m5-navigation");
    const watchBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Fetch and watch origin/codex/m5-navigation-traffic"]'
    );
    expect(watchBtn).not.toBeNull();
    await act(async () => {
      watchBtn!.click();
    });
    expect(dispatch).toHaveBeenCalledWith("remote:fetchBranch", {
      repoId: "repo-pwragent",
      remote: "origin",
      branch: "codex/m5-navigation-traffic",
      watch: true
    });
    expect(onPick).not.toHaveBeenCalled();
  });

  it("DST: ignores stale Check remotes replies after the user edits the query and re-filters the populated cache for the new query", async () => {
    const secondBranch: DiscoveredRemoteBranch = {
      remote: "origin",
      name: "feat/alpha-search",
      qualifiedName: "origin/feat/alpha-search",
      sourceRef: "refs/heads/feat/alpha-search",
      trackingRef: "refs/remotes/origin/feat/alpha-search",
      head: "1234567890abcdef1234567890abcdef12345678"
    };
    let resolveLive!: (value: ReturnType<typeof ok<RemoteBranchDiscoveryResult>>) => void;
    let serverCachePopulated = false;

    dispatch.mockImplementation((command: string, req: Record<string, unknown>) => {
      if (command === "repo:hiddenList") return Promise.resolve(ok([]));
      if (command === "repo:search") return Promise.resolve(ok([] as RepoSearchHit[]));
      if (command === "file:search") return Promise.resolve(ok([]));
      if (command === "remote:discoverBranches") {
        if (req["force"] === true) {
          return new Promise((resolve) => {
            resolveLive = (value) => {
              serverCachePopulated = true;
              resolve(value);
            };
          });
        }
        // cachedOnly query reads from simulated server cache.
        const q = String(req["query"] ?? "").toLowerCase();
        const rows = serverCachePopulated
          ? [discoveredBranch, secondBranch].filter((b) =>
              b.qualifiedName.toLowerCase().includes(q)
            )
          : [];
        return Promise.resolve(
          ok<RemoteBranchDiscoveryResult>({
            rows,
            total: rows.length,
            unfetchedTotal: serverCachePopulated ? 2 : 0,
            remotesChecked: serverCachePopulated ? ["origin"] : [],
            failures: [],
            fromCache: serverCachePopulated
          })
        );
      }
      return Promise.resolve(ok(null));
    });

    await act(async () => {
      root.render(
        <RepoSwitcherOverlay
          platform="darwin"
          commits={[]}
          commitContext={{
            repoId: "repo-pwragent",
            repoName: "PwrAgent",
            branch: "main",
            worktreeId: "wt-1",
            profileId: "work"
          }}
          onClose={onClose}
          onPick={onPick}
          onPickCommit={() => {}}
          onPickFile={() => {}}
          profileCount={1}
        />
      );
    });

    // 1. User types "m5" and triggers Check remotes (slow network).
    await typeQuery("m5");
    const checkRow = container.querySelector<HTMLElement>(".overlay-result--command")!;
    await act(async () => {
      checkRow.click();
    });

    // 2. Before ls-remote finishes, user edits query to "alpha".
    await typeQuery("alpha");

    // 3. Now the slow ls-remote for "m5" finishes and populates the server cache.
    await act(async () => {
      resolveLive(
        ok({
          rows: [discoveredBranch],
          total: 1,
          unfetchedTotal: 2,
          remotesChecked: ["origin"],
          failures: [],
          fromCache: false
        })
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 180));
    });

    // Stale "m5" row must NOT appear, and freshly cached "alpha" row MUST appear!
    const advertisedRows = Array.from(
      container.querySelectorAll<HTMLElement>(".overlay-result--remote-advertised")
    );
    expect(advertisedRows.map((el) => el.textContent)).toEqual([
      expect.stringContaining("feat/alpha-search")
    ]);
    expect(container.textContent).not.toContain("codex/m5-navigation-traffic");
    // No stale error banner.
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
