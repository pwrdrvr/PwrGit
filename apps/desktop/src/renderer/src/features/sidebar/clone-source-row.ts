import {
  forgeLabel,
  forgeWebUrl,
  isForgeKind,
  type CloneRepository,
  type ForgeRepoRef
} from "@pwrgit/shared";
import type { MenuItem } from "../shell/ContextMenu";

/**
 * What a Clone result row offers besides being picked: the page it lives on,
 * where you have already forked it, and its menu.
 *
 * Drawn in `design/Clone Results You Can Tell Apart - UX Review.dc.html`.
 * Pure, so the menu and the chip are tested without the dialog.
 */

/** The repository's page on its forge, or null for a local source, which has
 *  none. Built from the slug and the instance, never from a clone URL. */
export function cloneSourceWebUrl(repository: CloneRepository): string | null {
  if (repository.localPath !== undefined || !isForgeKind(repository.host)) return null;
  return forgeWebUrl(repository.hostname, repository.nameWithOwner);
}

/** "Open on GitHub", or on the forge the row came from. */
export function cloneSourceOpenLabel(repository: CloneRepository): string {
  return isForgeKind(repository.host) ? `Open on ${forgeLabel(repository.host)}` : "Open in browser";
}

/** The account each fork lives in. GitLab owners can be nested groups, so
 *  everything before the last slash. */
function forkOwner(fork: ForgeRepoRef): string {
  const slash = fork.nameWithOwner.lastIndexOf("/");
  return slash > 0 ? fork.nameWithOwner.slice(0, slash) : fork.nameWithOwner;
}

/**
 * The "your fork" chip: the first fork's account, then a count; the tooltip
 * names every fork in full. Null when there is nothing to say, including when
 * the forge was not asked (`viewerForks` absent), which is never "no fork".
 */
export function viewerForkChip(
  forks: readonly ForgeRepoRef[] | undefined
): { label: string; tooltip: string } | null {
  if (forks === undefined || forks.length === 0) return null;
  const first = forkOwner(forks[0]!);
  const more = forks.length - 1;
  return {
    label: more > 0 ? `your fork · ${first} +${more}` : `your fork · ${first}`,
    tooltip: `${forks.length === 1 ? "Your fork" : "Your forks"}:\n${forks
      .map((fork) => fork.nameWithOwner)
      .join("\n")}`
  };
}

/**
 * The row's right-click menu. Opening a page never picks the row.
 * A local source has no page, so it offers only its path.
 */
export function cloneSourceMenuItems(
  repository: CloneRepository,
  actions: { open: (url: string) => void; copy: (text: string) => void }
): MenuItem[] {
  if (repository.localPath !== undefined) {
    const path = repository.localPath;
    return [{ type: "item", label: "Copy path", onSelect: () => actions.copy(path) }];
  }
  const url = cloneSourceWebUrl(repository);
  const items: MenuItem[] = [];
  if (url !== null) {
    items.push({
      type: "item",
      label: cloneSourceOpenLabel(repository),
      hint: url.replace(/^https?:\/\//, ""),
      onSelect: () => actions.open(url)
    });
  }
  const forks = repository.viewerForks ?? [];
  if (forks.length > 0) {
    if (items.length > 0) items.push({ type: "sep" });
    items.push({ type: "heading", label: forks.length === 1 ? "Your fork" : "Your forks" });
    for (const fork of forks) {
      items.push({
        type: "item",
        label: `Open ${fork.nameWithOwner}`,
        onSelect: () => actions.open(fork.url)
      });
    }
  }
  if (items.length > 0) items.push({ type: "sep" });
  if (url !== null) {
    items.push({ type: "item", label: "Copy link", onSelect: () => actions.copy(url) });
  }
  items.push({
    type: "item",
    label: "Copy owner/name",
    onSelect: () => actions.copy(repository.nameWithOwner)
  });
  return items;
}
