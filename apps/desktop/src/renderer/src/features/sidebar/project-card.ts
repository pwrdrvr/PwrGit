import {
  preferredKeeper,
  type ProjectCardCheckout,
  type ProjectCardRemote
} from "@pwrgit/shared";
import { pathTail } from "../../lib/platform";

/** `.pr-status-card`'s width, and the gap and edge padding
 *  `placeBesideTooltip` keeps. */
export const PROJECT_CARD_WIDTH = 272;
const CARD_GAP = 8;
const CARD_PADDING = 12;

/**
 * How long the pointer rests on a project (index name or repository row)
 * before its card opens. Matches PwrAgnt's `PROJECT_CARD_HOVER_DELAY_MS`:
 * longer than a small chip's tooltip because project rows and index names are
 * large, densely packed targets the pointer crosses constantly. Once a project
 * card is already up, browsing to another project swaps after the shorter
 * `HOVER_CARD_SWAP_REST_MS` rest.
 */
export const PROJECT_CARD_HOVER_DELAY_MS = 600;

/** The card opens beside its region (`.repo-index` or `.pane--sidebar`) or
 *  not at all. Where the window has no room to the region's right (a sidebar
 *  filling the window), placement would clamp the card back over the rows and
 *  swallow their clicks, so it stays shut; the row's own name tooltip still
 *  answers. */
export function cardFitsBeside(regionRight: number, viewportWidth: number): boolean {
  return regionRight + CARD_GAP + PROJECT_CARD_WIDTH + CARD_PADDING <= viewportWidth;
}

/** A path split for middle truncation: the head gives way first, so the
 *  folder name stays readable (PwrAgnt's `splitProjectPath`). */
export function splitCardPath(path: string): { head: string; tail: string } {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (cut <= 0 || cut === path.length - 1) return { head: "", tail: path };
  return { head: path.slice(0, cut + 1), tail: path.slice(cut + 1) };
}

/** The Remotes row's state column. A plain remote is labelled by its name,
 *  which is what the rest of PwrGit shows; a mirror says how level it is,
 *  from tracking refs only (design 1b: "mirror · in sync"). */
export function remoteStateLabel(remote: ProjectCardRemote): string {
  if (remote.role !== "mirror") return remote.name;
  const state = remote.mirrorState;
  switch (state?.kind) {
    case "in_sync":
      return "mirror · in sync";
    case "behind":
      return `mirror · ${state.behind} behind`;
    case "diverged":
      return "mirror · diverged";
    default:
      // Never "in sync" by assumption: nothing has been fetched to prove it.
      return "mirror";
  }
}

/** What the other checkout is, read from this card's side. */
export function checkoutStateLabel(checkout: ProjectCardCheckout): string {
  const counts = checkout.counts;
  switch (checkout.relation) {
    case "contains":
      return counts === undefined || counts.here === 0
        ? "behind"
        : `${counts.here} behind`;
    case "contained":
      return "newer";
    case "identical":
      return "same history";
    case "diverged":
      return counts === undefined
        ? "diverged"
        : `diverged ↑${counts.there} ↓${counts.here}`;
    default:
      return "unrelated";
  }
}

export type ConsolidateOffer = {
  label: string;
  /** The checkout that stays, or null when the dialog must ask (diverged). */
  keptId: string | null;
};

/**
 * The card's consolidate row for one other checkout. The direction comes from
 * the default branches, so the wording says which way things move and no
 * card needs a direction picker (design turn 4d). Null when the two are not
 * the same project.
 */
export function consolidateOffer(
  here: { id: string; worktrees: number },
  checkout: ProjectCardCheckout,
  platform?: string
): ConsolidateOffer | null {
  if (checkout.relation === "unrelated") return null;
  const keptId = preferredKeeper(checkout.relation, here, {
    id: checkout.repoId,
    worktrees: checkout.worktrees
  });
  if (keptId === null) return { label: "Consolidate…", keptId: null };
  if (keptId === here.id) return { label: "Bring it into this checkout…", keptId };
  return {
    label: `Consolidate into ${pathTail(checkout.path, 2, platform)}…`,
    keptId
  };
}
