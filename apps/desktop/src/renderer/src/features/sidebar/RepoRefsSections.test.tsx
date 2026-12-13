// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { err, ok, type Repo, type RepoRefs, type Worktree } from "@pwrgit/shared";

const dispatchMock = vi.hoisted(() => vi.fn());
const toastMocks = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn()
}));
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: () => () => undefined
}));
vi.mock("../../lib/toast", () => toastMocks);
const confirmMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../shell/dialogs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../shell/dialogs")>()),
  confirmDialog: confirmMock
}));

import { RepoRefsSections } from "./RepoRefsSections";
import { requestSidebarReveal, settleSidebarReveal } from "./sidebar-reveal";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const UPSTREAM_URL = "git@example.test:someone/diskhound.git";

const primary: Worktree = {
  id: "wt-1",
  repoId: "repo-1",
  branch: "main",
  path: "/repos/diskhound",
  dirty: 0,
  ahead: 0,
  behind: 0,
  behindDefault: 0,
  defaultBranch: "main",
  mergedIntoDefault: false,
  divergedFromDefault: false,
  isDefaultBranch: true,
  pinned: false,
  isPrimary: true
};
const repo: Repo = {
  id: "repo-1",
  name: "diskhound",
  path: "/repos/diskhound",
  profileId: "profile-1",
  pinned: false,
  worktrees: [primary]
};
const remote = (name: string, fetchUrl: string) => ({
  name,
  fetchUrl,
  pushUrl: fetchUrl,
  skipFetchAll: false,
  previewBranches: [],
  branchCount: 0
});
const refs: RepoRefs = {
  branches: [],
  previewTags: [],
  tagCount: 0,
  remotes: [
    remote("origin", "git@example.test:me/diskhound.git"),
    remote("upstream", UPSTREAM_URL)
  ]
};

let container: HTMLDivElement;
let root: Root;
let fetchResult: ReturnType<typeof ok> | ReturnType<typeof err>;

beforeEach(() => {
  fetchResult = ok(undefined);
  dispatchMock.mockImplementation((channel: string) => {
    if (channel === "repo:refs") return Promise.resolve(ok(refs));
    if (channel === "forge:hosts") {
      return Promise.resolve(ok({ hosts: [], overrides: {} }));
    }
    if (channel === "remote:fetchRepo") return Promise.resolve(fetchResult);
    return Promise.resolve(ok(undefined));
  });
  // jsdom lays nothing out, so it never grew scrollIntoView.
  Element.prototype.scrollIntoView = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  vi.resetAllMocks();
});

async function render(focusedWorktree: Worktree | null): Promise<void> {
  await act(async () => {
    root.render(
      <RepoRefsSections
        repo={repo}
        now={0}
        focusedWorktree={focusedWorktree}
        onRevealWorktree={() => undefined}
        onCreateWorktree={() => undefined}
        onFork={() => undefined}
      />
    );
  });
}

const button = (label: string): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
const remotesHead = (): HTMLButtonElement | undefined =>
  [...container.querySelectorAll<HTMLButtonElement>(".ref-section__head")].find(
    (head) => head.textContent?.includes("Remotes")
  );
const remoteMain = (name: string): HTMLButtonElement | null =>
  container.querySelector<HTMLButtonElement>(
    `.ref-remote[data-remote="${name}"] .ref-remote__main`
  );

describe("RepoRefsSections fetch toasts", () => {
  it("names the repository and the remote that was fetched", async () => {
    await render(primary);
    await act(async () => remotesHead()?.click());
    await act(async () => button("Fetch upstream")?.click());

    expect(toastMocks.showInfoToast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "Fetched upstream",
        subject: {
          repoId: "repo-1",
          remote: { name: "upstream", url: UPSTREAM_URL }
        }
      })
    );
  });

  it("names only the repository for a fetch of every remote", async () => {
    await render(primary);
    await act(async () => button("Fetch all remotes for diskhound")?.click());

    expect(toastMocks.showInfoToast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "Fetched all remotes",
        subject: { repoId: "repo-1" }
      })
    );
  });

  it("names them on a failure too", async () => {
    fetchResult = err({ kind: "git", code: "GIT_FAILED", message: "Could not resolve host" });
    await render(primary);
    await act(async () => remotesHead()?.click());
    await act(async () => button("Fetch upstream")?.click());

    expect(toastMocks.showErrorToast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "Fetch failed",
        subject: {
          repoId: "repo-1",
          remote: { name: "upstream", url: UPSTREAM_URL }
        }
      })
    );
  });

  it("offers SSH remote recovery when sidebar remote fetch fails HTTPS auth", async () => {
    const recovery = {
      remote: "upstream",
      httpsUrl: "https://github.com/acme/diskhound.git",
      sshUrl: "git@github.com:acme/diskhound.git",
      pushUrlWillAlsoChange: true
    };
    dispatchMock.mockImplementation((channel: string) => {
      if (channel === "repo:refs") return Promise.resolve(ok(refs));
      if (channel === "forge:hosts") {
        return Promise.resolve(ok({ hosts: [], overrides: {} }));
      }
      if (channel === "remote:fetchRepo") {
        return Promise.resolve(
          err({
            kind: "remote",
            code: "authentication_required",
            message:
              "fatal: could not read Username for 'https://github.com': terminal prompts disabled"
          })
        );
      }
      if (channel === "remote:inspectSshRecovery") {
        return Promise.resolve(ok(recovery));
      }
      return Promise.resolve(ok(undefined));
    });
    await render(primary);
    await act(async () => remotesHead()?.click());
    await act(async () => button("Fetch upstream")?.click());

    expect(dispatchMock).toHaveBeenCalledWith("remote:inspectSshRecovery", {
      worktreeId: primary.id,
      operation: "fetch",
      remote: "upstream"
    });
    expect(container.textContent).toContain("Try this remote with SSH?");
    expect(toastMocks.showErrorToast).not.toHaveBeenCalled();
  });
});

describe("RepoRefsSections remote reveal", () => {
  it("opens Remotes and the remote, and moves focus to it", async () => {
    await render(primary);
    expect(remotesHead()?.getAttribute("aria-expanded")).toBe("false");

    await act(async () => requestSidebarReveal("repo-1", "upstream"));

    expect(remotesHead()?.getAttribute("aria-expanded")).toBe("true");
    expect(remoteMain("upstream")?.getAttribute("aria-expanded")).toBe("true");
    // Only the remote asked for — origin stays as it was.
    expect(remoteMain("origin")?.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(remoteMain("upstream"));
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it("waits for the selection to reach this repo before it scrolls", async () => {
    await render(null);
    await act(async () => requestSidebarReveal("repo-1", "upstream"));
    // The sidebar is about to scroll to the newly selected worktree; going
    // first would be undone by it.
    expect(remotesHead()?.getAttribute("aria-expanded")).toBe("false");

    await render(primary);
    expect(remoteMain("upstream")?.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(remoteMain("upstream"));
  });

  it("acts on a request once, not again on a later render", async () => {
    await render(primary);
    await act(async () => requestSidebarReveal("repo-1", "upstream"));
    // The user closes it again; the next render must not reopen it.
    await act(async () => remoteMain("upstream")?.click());
    await render({ ...primary });
    expect(remoteMain("upstream")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("leaves another repository's request alone", async () => {
    await render(primary);
    const seq = await act(async () => requestSidebarReveal("repo-2", "upstream"));
    expect(remotesHead()?.getAttribute("aria-expanded")).toBe("false");
    // The store is module-wide; leave nothing armed for whatever runs next.
    await act(async () => settleSidebarReveal(seq));
  });
});

describe("RepoRefsSections branch counts", () => {
  const branch = (
    name: string,
    over: Partial<RepoRefs["branches"][number]> = {}
  ): RepoRefs["branches"][number] => ({
    name,
    fullName: `refs/heads/${name}`,
    head: "a".repeat(40),
    upstream: `origin/${name}`,
    ahead: 0,
    behind: 0,
    tracking: "up_to_date",
    checkedOutWorktreeIds: [],
    ...over
  });
  const counted: RepoRefs = {
    ...refs,
    branches: [
      branch("main", { checkedOutWorktreeIds: ["wt-1"] }),
      branch("feat/range", { ahead: 3, tracking: "ahead" }),
      branch("fix/legend", { ahead: 1, behind: 4, tracking: "diverged" }),
      branch("fix/tooltip", {
        tracking: "upstream_missing",
        pr: {
          number: 412,
          url: "https://example.test/pull/412",
          title: "Tooltip",
          state: "merged",
          isDraft: false
        }
      }),
      branch("spike/lazy", { tracking: "upstream_missing" })
    ]
  };

  async function renderCounted(onCleanUpBranches?: () => void): Promise<void> {
    dispatchMock.mockImplementation((channel: string) => {
      if (channel === "repo:refs") return Promise.resolve(ok(counted));
      if (channel === "forge:hosts")
        return Promise.resolve(ok({ hosts: [], overrides: {} }));
      if (channel === "repo:remoteBranches")
        return Promise.resolve(ok({ rows: [], total: 0 }));
      // No forge: the browser draws no change-request tab.
      if (channel === "pr:openList") return Promise.resolve(ok(null));
      return Promise.resolve(ok(undefined));
    });
    await act(async () => {
      root.render(
        <RepoRefsSections
          repo={repo}
          now={0}
          focusedWorktree={primary}
          onRevealWorktree={() => undefined}
          onCreateWorktree={() => undefined}
          onFork={() => undefined}
          onCleanUpBranches={onCleanUpBranches}
        />
      );
    });
  }
  const rowNames = (): string[] =>
    [
      ...document.querySelectorAll<HTMLElement>(
        ".refs-table__row .refs-table__identity strong"
      )
    ].map((node) => node.textContent?.split("#")[0]?.trim() ?? "");

  it("draws each count as its own control beside the disclosure", async () => {
    await renderCounted();
    const head = [
      ...container.querySelectorAll<HTMLButtonElement>(".ref-section__head")
    ].find((node) => node.textContent?.includes("Branches"))!;
    // The counts left the disclosure: clicking them no longer folds it.
    expect(head.textContent).not.toContain("↑");
    // Words, not arrows: these count branches, and the arrows are commits.
    expect(button("Show 2 branches with commits to push")?.textContent).toBe(
      "2 ahead"
    );
    expect(button("Show 1 branch behind the branch they track")?.textContent).toBe(
      "1 behind"
    );
    expect(
      button("Show 2 branches whose remote branch was deleted")?.textContent
    ).toBe("2 gone");
  });

  // "on main" sat beside the total and read as one phrase with the counts
  // after it ("on main 2 ahead"). The counts follow the total now, and the
  // pair sits at the heading's far end.
  it("puts the counts after the total and the pair at the end", async () => {
    await renderCounted();
    const wrap = container.querySelector(".ref-section__head-wrap--on")!;
    const parts = [...wrap.children].map((node) => node.className);
    expect(parts).toEqual([
      "ref-section__head",
      "ref-section__chips",
      "ref-section__on"
    ]);
    expect(wrap.querySelector(".ref-section__on")?.textContent).toBe("on main");
    // Still in the disclosure's name, where the visible copy no longer is.
    expect(wrap.querySelector(".ref-section__head")?.textContent).toContain(", on main");
    // And still folds the section, as the whole heading did.
    const head = wrap.querySelector<HTMLButtonElement>(".ref-section__head")!;
    expect(head.getAttribute("aria-expanded")).toBe("false");
    await act(async () =>
      wrap.querySelector<HTMLElement>(".ref-section__on")?.click()
    );
    expect(head.getAttribute("aria-expanded")).toBe("true");
  });

  // The block's ladder folds gone, then behind, then ahead into a +N chip
  // (section-fit.tsx); which chip shows is CSS. Each step's chip is drawn,
  // holds exactly what that step has folded, and opens Branches unfiltered.
  it("draws a +N chip per fold step, naming what it holds", async () => {
    await renderCounted();
    const ranks = [
      ...container.querySelectorAll<HTMLElement>(".ref-section__chip[data-rank]")
    ].map((chip) => `${chip.textContent}:${chip.dataset["rank"]}`);
    expect(ranks).toEqual(["2 ahead:1", "1 behind:2", "2 gone:3"]);
    const more = [
      ...container.querySelectorAll<HTMLButtonElement>(".ref-section__chip.is-more")
    ];
    expect(more.map((chip) => [chip.dataset["fold"], chip.textContent])).toEqual([
      ["1", "+1"],
      ["2", "+2"],
      ["3", "+3"]
    ]);
    expect(more[1]?.getAttribute("aria-label")).toBe(
      "+2 more: 1 behind, 2 gone. Show branches"
    );
    // Inside the chips line, so the heading's three parts stay three.
    expect(more[0]?.parentElement?.className).toBe("ref-section__chips");
    await act(async () => more[2]?.click());
    expect(document.querySelector(".refs-status-chip.is-active")?.textContent).toMatch(
      /^All/
    );
  });

  it("gives every heading a glyph and keeps its words in the name", async () => {
    await renderCounted();
    const heads = [
      ...container.querySelectorAll<HTMLButtonElement>(".ref-section__head")
    ];
    for (const word of ["Branches", "Tags", "Remotes"]) {
      const head = heads.find((node) => node.textContent?.includes(word));
      expect(head?.querySelector(".ref-section__glyph svg")).not.toBeNull();
      // Every heading is a row the block's fit test reads, Tags included.
      expect(head?.parentElement?.classList.contains("ref-section__head-wrap")).toBe(
        true
      );
    }
  });

  it("opens the refs browser on the branches the ↑ count means", async () => {
    await renderCounted();
    await act(async () =>
      button("Show 2 branches with commits to push")?.click()
    );
    const active = document.querySelector(".refs-status-chip.is-active");
    expect(active?.textContent).toBe("To push 2");
    expect(active?.getAttribute("aria-pressed")).toBe("true");
    expect(rowNames()).toEqual(["feat/range", "fix/legend"]);
  });

  it("leads the Gone view with its way out, and hands off to the clean-up", async () => {
    const onCleanUp = vi.fn();
    await renderCounted(onCleanUp);
    await act(async () =>
      button("Show 2 branches whose remote branch was deleted")?.click()
    );
    expect(rowNames()).toEqual(["fix/tooltip", "spike/lazy"]);
    const banner = document.querySelector(".refs-gone-banner");
    expect(banner?.textContent).toContain(
      "1 of these has a merged pull request."
    );
    const cleanUp = [...banner!.querySelectorAll("button")].find(
      (node) => node.textContent === "Clean up finished branches…"
    )!;
    await act(async () => cleanUp.click());
    expect(onCleanUp).toHaveBeenCalledOnce();
    // The dialog replaces the browser rather than stacking on it.
    expect(document.querySelector(".refs-browser")).toBeNull();
  });
});

describe("RepoRefsSections forge links", () => {
  it("keeps browser links separate from the remote disclosure", async () => {
    const original = dispatchMock.getMockImplementation()!;
    dispatchMock.mockImplementation((channel: string) => channel === "repo:refs"
      ? Promise.resolve(ok({ ...refs, remotes: [{
          ...remote("origin", "git@github.com:example/demo.git"),
          pushUrl: "git@gitlab.com:example/demo.git"
        }] }))
      : original(channel));
    await render(primary);
    await act(async () => remotesHead()?.click());
    const disclosure = remoteMain("origin")!;
    const links = [...disclosure.parentElement!.querySelectorAll<HTMLAnchorElement>("a.forge-chip")];
    expect(links).toHaveLength(2);
    expect(disclosure.querySelector("a, button, [role=link]")).toBeNull();
    expect(disclosure.textContent).not.toContain("Open repository");
    for (const link of links) {
      expect(link.parentElement).toBe(disclosure.parentElement);
      expect(link.getAttribute("aria-label")).toContain(link.href);
      await act(async () => link.click());
      expect(dispatchMock).toHaveBeenCalledWith("shell:openExternal", { url: link.href });
      expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    }
    await act(async () => disclosure.click());
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
  });
});

describe("published tags in the sidebar", () => {
  const tagsHead = (): HTMLButtonElement | undefined =>
    [...container.querySelectorAll<HTMLButtonElement>(".ref-section__head")].find(
      (head) => head.textContent?.includes("Tags")
    );

  it("draws one line only when the stored comparison found tags that differ, and it opens Differ", async () => {
    let attention: RepoRefs["tagAttention"] = { remote: "origin", differs: 2 };
    const original = dispatchMock.getMockImplementation()!;
    dispatchMock.mockImplementation((channel: string, request?: { filter?: string }) => {
      if (channel === "repo:refs") {
        return Promise.resolve(ok({ ...refs, tagCount: 3, ...(attention === undefined ? {} : { tagAttention: attention }) }));
      }
      if (channel === "forge:hosts") return Promise.resolve(ok({ hosts: [], overrides: {} }));
      if (channel === "repo:tagStatus") {
        return Promise.resolve(ok({ rows: [], total: 0, counts: null, source: null, filter: request?.filter }));
      }
      if (channel === "pr:openList") {
        return Promise.resolve(ok({ forge: null, fetchedAt: null, truncated: false, entries: [], remotes: [] }));
      }
      return original(channel);
    });
    await render(primary);
    await act(async () => tagsHead()?.click());
    const line = container.querySelector<HTMLButtonElement>(".ref-tag-attention");
    expect(line?.textContent).toBe("2 tags differ from originReview…");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => line?.click());
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    vi.useRealTimers();
    const asked = dispatchMock.mock.calls.filter(([channel]) => channel === "repo:tagStatus");
    expect(asked.at(-1)?.[1]).toMatchObject({ filter: "differs" });

    await act(async () => root.unmount());
    root = createRoot(container);
    attention = undefined;
    await render(primary);
    await act(async () => tagsHead()?.click());
    expect(container.querySelector(".ref-tag-attention")).toBeNull();
  });

  // Upstream Tags After Moving On 3a: the count leaves a hidden remote's tags
  // out, so the section says where they went and opens their filter.
  it("says how many tags a hidden remote's setting left out, and opens their filter", async () => {
    const original = dispatchMock.getMockImplementation()!;
    dispatchMock.mockImplementation((channel: string, request?: { filter?: string }) => {
      if (channel === "repo:refs") {
        return Promise.resolve(ok({ ...refs, tagCount: 24, hiddenTags: { count: 2, remotes: ["upstream"] } }));
      }
      if (channel === "forge:hosts") return Promise.resolve(ok({ hosts: [], overrides: {} }));
      if (channel === "repo:tagStatus") {
        return Promise.resolve(ok({ rows: [], total: 0, counts: null, source: null, filter: request?.filter }));
      }
      if (channel === "pr:openList") {
        return Promise.resolve(ok({ forge: null, fetchedAt: null, truncated: false, entries: [], remotes: [] }));
      }
      return original(channel);
    });
    await render(primary);
    await act(async () => tagsHead()?.click());
    expect(tagsHead()?.textContent).toContain("24");
    const line = container.querySelector<HTMLButtonElement>(".ref-view-all--hidden-tags");
    expect(line?.textContent).toBe("2 from upstream hidden");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => line?.click());
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    vi.useRealTimers();
    const asked = dispatchMock.mock.calls.filter(([channel]) => channel === "repo:tagStatus");
    expect(asked.at(-1)?.[1]).toMatchObject({ filter: "hidden" });
  });

  // Moved Tags 2a. Before this, a re-cut tag's row read exactly as a current
  // one: the only signal was the count line under the list.
  it("marks a preview row whose tag moved on the publisher, and its chip takes the published value", async () => {
    const tag = (name: string, objectId: string, targetId: string) => ({
      name,
      fullName: `refs/tags/${name}`,
      kind: "annotated" as const,
      objectId,
      objectType: "tag" as const,
      targetId,
      targetType: "commit" as const
    });
    const moved = { remote: "origin", objectId: "e".repeat(40), targetId: "0e7e3db".padEnd(40, "0"), kind: "annotated" as const };
    const original = dispatchMock.getMockImplementation()!;
    dispatchMock.mockImplementation((channel: string) => {
      if (channel === "repo:refs") {
        return Promise.resolve(ok({
          ...refs,
          tagCount: 2,
          previewTags: [tag("v1.4.1", "3".repeat(40), "10f7471".padEnd(40, "0")), tag("v1.4.0", "5".repeat(40), "afb18d4".padEnd(40, "0"))],
          tagAttention: { remote: "origin", differs: 1 },
          tagMoves: { "v1.4.1": moved }
        }));
      }
      if (channel === "tag:adoptRemote") {
        return Promise.resolve(ok({ name: "v1.4.1", objectId: moved.objectId, targetId: moved.targetId, replacedRef: "refs/pwrgit/replaced-tags/1/v1.4.1" }));
      }
      if (channel === "pr:openList") {
        return Promise.resolve(ok({ forge: null, fetchedAt: null, truncated: false, entries: [], remotes: [] }));
      }
      return original(channel);
    });
    await render(primary);
    await act(async () => tagsHead()?.click());

    const rows = [...container.querySelectorAll<HTMLElement>(".ref-tag-row")];
    expect(rows.map((row) => row.classList.contains("is-moved"))).toEqual([true, false]);
    const chip = rows[0]!.querySelector<HTMLButtonElement>(".ref-tag-moved");
    expect(chip?.textContent).toBe("origin 0e7e3db");
    expect(chip?.getAttribute("aria-label")).toBe("v1.4.1 moved on origin to 0e7e3db. Take origin's…");
    expect(rows[1]!.querySelector(".ref-tag-moved")).toBeNull();

    await act(async () => chip?.click());
    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
      title: "Replace local tag v1.4.1 with origin's?",
      confirmLabel: "Take origin's"
    }));
    // Leased on both reviewed objects, exactly as the Tags tab's Take.
    expect(dispatchMock).toHaveBeenCalledWith("tag:adoptRemote", {
      repoId: repo.id,
      name: "v1.4.1",
      remote: "origin",
      expectedRemoteObjectId: moved.objectId,
      expectedLocalObjectId: "3".repeat(40)
    });
    expect(toastMocks.showInfoToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Took origin's v1.4.1" }));
  });
});

describe("a reload keeps the last answer on screen", () => {
  const branch = (name: string): RepoRefs["branches"][number] => ({
    name,
    fullName: `refs/heads/${name}`,
    head: "a".repeat(40),
    upstream: `origin/${name}`,
    ahead: 0,
    behind: 0,
    tracking: "up_to_date",
    checkedOutWorktreeIds: []
  });
  const withBranches = (count: number): RepoRefs => ({
    ...refs,
    branches: Array.from({ length: count }, (_, i) => branch(`b${i}`))
  });
  const rerender = async (next: Repo): Promise<void> => {
    await act(async () => {
      root.render(
        <RepoRefsSections
          repo={next}
          now={0}
          focusedWorktree={primary}
          onRevealWorktree={() => undefined}
          onCreateWorktree={() => undefined}
          onFork={() => undefined}
        />
      );
    });
  };
  const branchesHead = (): string =>
    [...container.querySelectorAll(".ref-section__head")].find((head) =>
      head.textContent?.includes("Branches")
    )?.textContent ?? "";

  it("never blanks the counts while every repo reloads (a bulk fetch)", async () => {
    // Each `repo:changed` hands every row a new Repo object, which reloads
    // its refs. The counts must not flash "…" while the reload is out.
    const answers: Array<(value: unknown) => void> = [];
    dispatchMock.mockImplementation((channel: string) =>
      Promise.resolve(
        channel === "repo:refs"
          ? ok(withBranches(3))
          : ok({ hosts: [], overrides: {} })
      )
    );
    await rerender(repo);
    expect(branchesHead()).toContain("3");

    dispatchMock.mockImplementation((channel: string) =>
      channel === "repo:refs"
        ? new Promise((resolve) => answers.push(resolve))
        : Promise.resolve(ok({ hosts: [], overrides: {} }))
    );
    await rerender({ ...repo });
    expect(branchesHead()).toContain("3");
    expect(branchesHead()).not.toContain("…");

    // Two reloads in flight: the newer answer wins even if the older lands
    // last.
    await rerender({ ...repo });
    expect(answers).toHaveLength(2);
    await act(async () => answers[1]!(ok(withBranches(5))));
    await act(async () => answers[0]!(ok(withBranches(4))));
    expect(branchesHead()).toContain("5");
  });
});
