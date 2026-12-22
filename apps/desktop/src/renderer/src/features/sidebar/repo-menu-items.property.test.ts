import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { RepoIdentity } from "@pwrgit/shared";
import type { MenuItem } from "../shell/ContextMenu";
import { repoMenuItems } from "./repo-menu-items";

const copied = vi.hoisted(() => [] as string[]);
vi.mock("../../lib/copyText", () => ({
  copyText: async (text: string) => {
    copied.push(text);
  }
}));

const noop = (): void => undefined;
const ACTIONS = {
  onTogglePin: noop,
  onMove: noop,
  onFork: noop,
  onFetchAllRemotes: noop,
  onManageRemotes: noop,
  onWatchedBranches: noop,
  onOpenSetup: noop,
  onConsolidate: noop,
  onRefreshForgeInfo: noop,
  onPauseScheduledSync: noop,
  onResumeScheduledSync: noop,
  onHide: noop,
  onRemove: noop
};

type Entry = Extract<MenuItem, { type: "item" }>;
const entries = (items: MenuItem[]): Entry[] =>
  items.filter((item): item is Entry => item.type === "item");

const input = fc.record({
  pinned: fc.boolean(),
  arrangeable: fc.boolean(),
  up: fc.boolean(),
  down: fc.boolean(),
  platform: fc.constantFrom("darwin", "win32", "linux"),
  name: fc.string({ minLength: 1, maxLength: 12 }),
  pauseState: fc.constantFrom("none" as const, "cpu" as const, "manual" as const),
  forge: fc.constantFrom("unknown" as const, "other" as const, "repo" as const, "fork" as const),
  hostname: fc.constantFrom("github.com", "gitlab.example.com", "bitbucket.org"),
  owner: fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/),
  others: fc.nat({ max: 3 })
});

type Input = {
  pinned: boolean;
  arrangeable: boolean;
  up: boolean;
  down: boolean;
  platform: string;
  name: string;
  pauseState: "none" | "cpu" | "manual";
  forge: "unknown" | "other" | "repo" | "fork";
  hostname: string;
  owner: string;
  others: number;
};

const PARENT_URL = "https://github.com/upstream-org/project";

// "other" is an origin no forge product claims: the row's chip has no link
// for it, so the menu offers none either.
const identityOf = (i: Input): RepoIdentity => ({
  host: i.forge === "other" ? "other" : "github",
  hostname: i.hostname,
  owner: i.owner,
  name: "project",
  nameWithOwner: `${i.owner}/project`,
  visibility: "public",
  ...(i.forge === "fork"
    ? { parent: { nameWithOwner: "upstream-org/project", url: PARENT_URL } }
    : {})
});

const ACTIONS_SPY = {
  ...ACTIONS,
  onPauseScheduledSync: vi.fn(),
  onResumeScheduledSync: vi.fn()
};

const build = (i: Input, actions = ACTIONS) =>
  repoMenuItems({
    repo: {
      name: i.name,
      path: `/code/${i.name}`,
      pinned: i.pinned,
      ...(i.forge === "unknown" ? {} : { identity: identityOf(i) })
    },
    platform: i.platform,
    arrangeable: i.arrangeable,
    moveRoom: { up: i.up, down: i.down },
    otherCheckouts: i.others,
    syncPause:
      i.pauseState === "none"
        ? null
        : {
            repoId: "r1",
            repoName: i.name,
            pausedAtMs: 0,
            source: i.pauseState,
            mode: "fetch",
            cpuMs: i.pauseState === "manual" ? 0 : 18_400,
            command: i.pauseState === "manual" ? "" : "fetch"
          },
    actions
  });

// Repo Index Context Menu, 2a and 2b: PwrAgnt's order, one list for the tree
// row and the index name alike.
describe("repoMenuItems", () => {
  it("leads with the pin, says the pin's state, and moves only a pin", () => {
    fc.assert(
      fc.property(input, (i) => {
        const items = entries(build(i));
        expect(items[0]?.label).toBe(i.pinned ? "Unpin repository" : "Pin repository");
        const moves = items.filter((item) => item.label.startsWith("Move "));
        if (!i.arrangeable) {
          expect(moves).toEqual([]);
          return;
        }
        expect(moves.map((m) => m.label)).toEqual(["Move up", "Move down"]);
        expect(items.slice(1, 3)).toEqual(moves);
        // Disabled exactly where there is no neighbour to swap with.
        expect(moves[0]?.disabled).toBe(!i.up);
        expect(moves[1]?.disabled).toBe(!i.down);
        // The hint is the platform's chord, and is announced as one.
        const mac = i.platform === "darwin";
        expect(moves[0]?.shortcut).toBe(mac ? "⇧⌘↑" : "Ctrl+Shift+↑");
        expect(moves[1]?.keyshortcuts).toBe(
          `${mac ? "Meta" : "Control"}+Shift+ArrowDown`
        );
      })
    );
  });

  it("keeps every other entry, in one order, and ends with leaving the list", () => {
    fc.assert(
      fc.property(input, (i) => {
        const items = build(i);
        const rest = entries(items)
          .map((item) => item.label)
          .filter((label) => !/^(Un)?[Pp]in repository$|^Move /.test(label));
        const copies = [
          ...(i.forge === "repo" || i.forge === "fork" ? ["Copy forge URL"] : []),
          ...(i.forge === "fork" ? ["Copy fork parent URL"] : [])
        ];
        expect(rest.slice(2)).toEqual([
          ...copies,
          `Fork ${i.forge === "unknown" ? i.name : `${i.owner}/project`}…`,
          "Fetch all remotes",
          "Manage remotes…",
          "Watched branches…",
          "Repository setup…",
          "Consolidate checkouts…",
          "Refresh forge info",
          "Pause scheduled sync",
          "Hide repository",
          "Remove repository…"
        ]);
        expect(rest[1]).toBe("Copy path");
        // No entry carries an explanatory paragraph; Hide and Remove explain
        // themselves in the Hidden list and the review dialog.
        const hinted = entries(items).filter((item) => item.hint !== undefined);
        // Consolidate stays when there is nothing to consolidate, disabled,
        // and says why: the menu's rule for an entry that can't run.
        expect(hinted.map((item) => item.label)).toEqual([
          ...(i.others === 0 ? ["Consolidate checkouts…"] : []),
          ...(i.pauseState === "cpu" ? ["Pause scheduled sync"] : [])
        ]);
        const consolidate = entries(items).find(
          (item) => item.label === "Consolidate checkouts…"
        );
        expect(consolidate?.disabled).toBe(i.others === 0);
        // Separators only between groups: never first, last or doubled.
        expect(items[0]?.type).toBe("item");
        expect(items.at(-1)?.type).toBe("item");
        items.forEach((item, at) => {
          if (item.type === "sep") expect(items[at + 1]?.type).not.toBe("sep");
        });
      })
    );
  });

  it("is one checkbox for the pause: the check says paused, choosing it flips it", () => {
    fc.assert(
      fc.property(input, (i) => {
        ACTIONS_SPY.onPauseScheduledSync.mockClear();
        ACTIONS_SPY.onResumeScheduledSync.mockClear();
        const sync = entries(build(i, ACTIONS_SPY)).find(
          (item) => item.label === "Pause scheduled sync"
        );
        expect(sync?.checked).toBe(i.pauseState !== "none");
        expect(sync?.radio).toBeUndefined();
        // Only a pause main set says why; the user knows why they paused.
        if (i.pauseState === "cpu") expect(sync?.hint).toBe("Paused after Git used 18.4 CPU-seconds");
        else expect(sync?.hint).toBeUndefined();
        sync?.onSelect();
        expect(ACTIONS_SPY.onPauseScheduledSync).toHaveBeenCalledTimes(i.pauseState === "none" ? 1 : 0);
        expect(ACTIONS_SPY.onResumeScheduledSync).toHaveBeenCalledTimes(i.pauseState === "none" ? 0 : 1);
      })
    );
  });

  describe("copy entries", () => {
    it("copy the repository's forge page and, for a fork, its parent's", () => {
      fc.assert(
        fc.property(input, (i) => {
          copied.length = 0;
          const items = entries(build(i));
          const forge = items.find((item) => item.label === "Copy forge URL");
          const parent = items.find((item) => item.label === "Copy fork parent URL");
          // Nothing guessed before the forge has answered, or off a forge.
          expect(forge === undefined).toBe(i.forge === "unknown" || i.forge === "other");
          expect(parent === undefined).toBe(i.forge !== "fork");
          forge?.onSelect();
          parent?.onSelect();
          expect(copied).toEqual([
            ...(i.forge === "repo" || i.forge === "fork"
              ? [`https://${i.hostname}/${i.owner}/project`]
              : []),
            ...(i.forge === "fork" ? [PARENT_URL] : [])
          ]);
        })
      );
    });
  });
});
