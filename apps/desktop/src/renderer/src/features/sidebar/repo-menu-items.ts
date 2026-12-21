import type { AutomaticSyncPause, Repo, RepoIdentity } from "@pwrgit/shared";
import { copyText } from "../../lib/copyText";
import { ariaKeyShortcuts, shortcutLabel } from "../../lib/platform";
import type { MenuItem } from "../shell/ContextMenu";
import { revealLabel, revealPath } from "../shell/reveal";
import { forkMenuLabel } from "../shell/worktree-menu-items";
import { cpuSecondsLabel } from "./automatic-sync-pauses";
import { repoWebUrl } from "./remote-info";

export type RepoMenuActions = {
  onTogglePin: () => void;
  /** One step among the pins the lens shows (⌘⇧↑/↓). */
  onMove: (direction: "up" | "down") => void;
  onFork: () => void;
  /** Full per-repository fetch (`remote:fetchRepo`) to discover new remote branches and prune stale ones. */
  onFetchAllRemotes: () => void;
  onManageRemotes: () => void;
  /** The refs browser on its Watched tab: remote branches PwrGit keeps
   *  fetched whichever branch is focused. */
  onWatchedBranches: () => void;
  onOpenSetup: () => void;
  /** Consolidate this checkout with another checkout of the same project. */
  onConsolidate: () => void;
  onRefreshForgeInfo: () => void;
  /** Manually pause scheduled fetch and pull for this repository. */
  onPauseScheduledSync: () => void;
  /** Clear a scheduled-sync pause and keep this repository resumed. */
  onResumeScheduledSync: () => void;
  onHide: () => void;
  onRemove: () => void;
};

/** Copy forge URL once the forge has named the repository, and Copy fork
 *  parent URL when it is a fork. The page is the one the row's forge chip
 *  links to (`repoWebUrl`): no identity, or one that is not a forge or fails
 *  its safety checks, offers no URL rather than one guessed. */
function copyUrlItems(identity: RepoIdentity | undefined): MenuItem[] {
  const url = repoWebUrl(identity);
  if (identity === undefined || url === null) return [];
  const parent = identity.parent;
  return [
    {
      type: "item",
      label: "Copy forge URL",
      onSelect: () => void copyText(url)
    },
    ...(parent === undefined
      ? []
      : [
          {
            type: "item",
            label: "Copy fork parent URL",
            onSelect: () => void copyText(parent.url)
          } satisfies MenuItem
        ])
  ];
}

/**
 * One repository's actions, in one order, for every surface that offers them:
 * the tree row's kebab, its right-click and Menu key, and a right-click on its
 * name in the repository index. PwrAgnt's project index opens the project
 * header's own menu the same way (`openProjectIndexContextMenu`), so the two
 * can never offer different lists.
 *
 * The order is PwrAgnt's: pin first (and, for a pin, the moves), then the
 * path, then the repository's own verbs, and leaving the list last.
 * Design: `design/Repo Index Context Menu - UX Review.dc.html`, 2a and 2b;
 * density and the copy entries: `design/Compact Menus - UX Review.dc.html`,
 * 1b and 2a.
 */
export function repoMenuItems({
  repo,
  platform,
  arrangeable,
  moveRoom,
  syncPause = null,
  otherCheckouts = 0,
  actions
}: {
  repo: Pick<Repo, "name" | "path" | "pinned" | "identity">;
  platform: string;
  /** The repository is pinned, so it has a place in the hand order and moves. */
  arrangeable: boolean;
  /** Whether a pin has a neighbour above and below it in the lens. */
  moveRoom: { up: boolean; down: boolean };
  /** Main paused scheduled fetch and pull for this repository. */
  syncPause?: AutomaticSyncPause | null;
  /** Other checkouts of this project (same root commit) in the profile. */
  otherCheckouts?: number;
  actions: RepoMenuActions;
}): MenuItem[] {
  const move = (direction: "up" | "down"): MenuItem => {
    const chord = { key: direction === "up" ? "ArrowUp" : "ArrowDown", shift: true };
    return {
      type: "item",
      label: direction === "up" ? "Move up" : "Move down",
      disabled: !moveRoom[direction],
      shortcut: shortcutLabel(chord, platform),
      keyshortcuts: ariaKeyShortcuts(chord, platform),
      onSelect: () => actions.onMove(direction)
    };
  };
  return [
    {
      type: "item",
      label: repo.pinned ? "Unpin repository" : "Pin repository",
      onSelect: actions.onTogglePin
    },
    ...(arrangeable ? [move("up"), move("down")] : []),
    { type: "sep" },
    {
      type: "item",
      label: revealLabel(platform),
      onSelect: () => revealPath(repo.path)
    },
    { type: "item", label: "Copy path", onSelect: () => void copyText(repo.path) },
    ...copyUrlItems(repo.identity),
    { type: "sep" },
    { type: "item", label: forkMenuLabel(repo), onSelect: actions.onFork },
    { type: "item", label: "Fetch all remotes", onSelect: actions.onFetchAllRemotes },
    { type: "item", label: "Manage remotes…", onSelect: actions.onManageRemotes },
    {
      type: "item",
      label: "Watched branches…",
      onSelect: actions.onWatchedBranches
    },
    { type: "item", label: "Repository setup…", onSelect: actions.onOpenSetup },
    // The card's consolidate row, reachable from the keyboard. Kept when there
    // is nothing to consolidate, disabled, so the verb is findable before it
    // is needed (design 1c).
    {
      type: "item",
      label: "Consolidate checkouts…",
      disabled: otherCheckouts === 0,
      ...(otherCheckouts === 0 ? { hint: "No other checkout of this project" } : {}),
      onSelect: actions.onConsolidate
    },
    { type: "sep" },
    {
      type: "item",
      label: "Refresh forge info",
      onSelect: actions.onRefreshForgeInfo
    },
    {
      type: "item",
      label: "Pause scheduled sync",
      checked: syncPause !== null,
      // The check says a pause the user set; one main set says why.
      ...(syncPause === null || syncPause.source === "manual"
        ? {}
        : { hint: `Paused after Git used ${cpuSecondsLabel(syncPause.cpuMs)}` }),
      onSelect:
        syncPause === null ? actions.onPauseScheduledSync : actions.onResumeScheduledSync
    },
    { type: "sep" },
    { type: "item", label: "Hide repository", onSelect: actions.onHide },
    {
      type: "item",
      label: "Remove repository…",
      danger: true,
      onSelect: actions.onRemove
    }
  ];
}
