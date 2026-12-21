import { ChangeRequestGlyph } from "../../lib/ChangeRequestGlyph";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ASSUMED_FORGE_KIND,
  ok,
  changeRequestLabel,
  changeRequestNoun,
  changeRequestNumberQuery,
  forgeRepoKey,
  searchNameKey,
  searchNamesBegin,
  type ChangeRequestLocation,
  type Commit,
  type DiscoveredRemoteBranch,
  type FileSearchHit,
  type HiddenRepo,
  type RepoSearchHit,
  type SearchHitStatus
} from "@pwrgit/shared";
import { createAsyncFill } from "../../lib/asyncFill";
import { BranchGlyph } from "../../lib/BranchGlyph";
import { EyeGlyph } from "../../lib/EyeGlyph";
import { showInfoToast } from "../../lib/toast";
import { copyText } from "../../lib/copyText";
import {
  currentPlatform,
  hasPrimaryModifier,
  isMacPlatform,
  shortcutLabel
} from "../../lib/platform";
import { dispatch, subscribe, windowProfileId } from "../../lib/pwrgit";
import { useRelativeClock } from "../../lib/useRelativeClock";
import { WorktreeGlyph } from "../../lib/WorktreeGlyph";
import {
  hoverTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import { shortWhen } from "../graph/graph-view";
import { trackingRemote } from "./change-request-groups";
import { commitHashQuery, searchCommits } from "./commit-search";
import { ContextMenu } from "../shell/ContextMenu";
import { SettingsSegmented } from "../settings/SettingsLayout";
import { PrChip } from "./PrChip";
import { worktreeFolderLabel } from "./repo-view";
import {
  requestShowHiddenRepos,
  unhideRepo,
  useHiddenRepos
} from "../../state/useHiddenRepos";
import { PinIcon } from "./WorktreeRow";
import { CloseGlyph } from "../../lib/CloseGlyph";
import { DotGlyph } from "../../lib/DotGlyph";

// The kind's own identity within its repo: a worktree id, a fetched ref, or —
// for a local branch, which carries neither — the branch name itself. Two local
// branches in one repo would otherwise share a React key.
// A change request's name is its title, which two PRs can share; its number
// cannot be — within its forge repository. A fork checkout lists the fork's
// and the original's, and both can have a #14.
const hitKey = (hit: RepoSearchHit): string =>
  `${hit.kind}:${hit.repoId}:${
    hit.worktreeId ??
    hit.remoteRef ??
    (hit.kind === "change_request"
      ? `${hit.pr?.repoPath ?? ""}#${hit.pr?.number ?? hit.name}`
      : hit.name)
  }`;

/**
 * The highlighted row after a branch row resolved to the checkout that holds
 * it. `resolvePaletteHits` swaps the row in place, under the checkout's key,
 * so a highlight on the branch must follow it there — or the old key matches
 * nothing, the highlight falls back to the first row, and Enter opens
 * something the reader never pointed at.
 */
export function selectionAfterResolve(
  selectedKey: string | null,
  branch: RepoSearchHit,
  resolved: RepoSearchHit | null
): string | null {
  if (resolved === null || selectedKey !== hitKey(branch)) return selectedKey;
  return hitKey(resolved);
}

export function resolvePaletteHits(
  hits: RepoSearchHit[],
  resolved: ReadonlyMap<string, RepoSearchHit | null>
): RepoSearchHit[] {
  const seen = new Set<string>();
  return hits.map((hit) => resolved.get(hitKey(hit)) ?? hit).filter((hit) => {
    const key = hitKey(hit);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A branch hit with no worktree behind it: nothing to pin, no status to fill,
 *  and picking it opens the New worktree modal instead of selecting a row. */
const isWorktreelessBranch = (hit: RepoSearchHit): boolean =>
  hit.kind === "remote_branch" || hit.kind === "local_branch";

/** Nothing on disk to pin or read status from: a bare branch, or an open
 *  change request whose head is not in this checkout at all. */
const hasNoCheckout = (hit: RepoSearchHit): boolean =>
  isWorktreelessBranch(hit) || hit.kind === "change_request";

/** What pinning a hit pins. A local branch can be pinned though no worktree
 *  holds it (`pinned_branches`); a remote-tracking one has no local name to pin,
 *  and a change request neither. */
const canPin = (hit: RepoSearchHit): boolean =>
  !hasNoCheckout(hit) || hit.kind === "local_branch";

/** The noun the pin control names. */
const pinNoun = (hit: RepoSearchHit): string =>
  hit.kind === "worktree"
    ? "worktree"
    : hit.kind === "local_branch"
      ? "branch"
      : "repo";

/** The forge's own word for a hit's change request ("Pull request"). */
const changeRequestWord = (hit: RepoSearchHit): string =>
  changeRequestLabel(hit.pr?.forge ?? ASSUMED_FORGE_KIND);

/** The directory a worktree hit lives in, when its branch name doesn't say.
 *  Paths are indexed too (0008_search_fts weights them below names), so a query
 *  typed from a shell prompt matches a worktree whose branch has since been
 *  renamed — and without this the row that came back named a branch the user
 *  had never heard of, with nothing to connect it to what they searched for. */
const hitFolderLabel = (hit: RepoSearchHit): string | null =>
  hit.kind === "worktree"
    ? worktreeFolderLabel(hit.name, hit.path, [hit.repoName])
    : null;

/** The word the row's leading glyph stands for.
 *  Both the glyph's tooltip and the first thing the row says to a screen
 *  reader: `.overlay-result` is a `role="option"`, so its accessible name is
 *  built from its subtree, and the kind is otherwise unsaid for two of the
 *  four kinds — `.overlay-result__meta` names the repo for a worktree and the
 *  worktree count for a repo, never the kind itself. */
const hitKindLabel = (hit: RepoSearchHit): string =>
  hit.kind === "worktree"
    ? "Worktree"
    : hit.kind === "local_branch"
    ? "Local branch"
    : hit.kind === "remote_branch"
    ? "Remote branch"
    : hit.kind === "change_request"
    ? changeRequestWord(hit)
    : "Repo";

export type PaletteItem =
  | { kind: "commit"; commit: Commit }
  | { kind: "file"; hit: FileSearchHit }
  | { kind: "repo"; hit: RepoSearchHit }
  /** An unfetched remote branch advertised by the focused repository's remotes. */
  | {
      kind: "remote-advertised";
      repoId: string;
      repoName: string;
      branch: DiscoveredRemoteBranch;
    }
  /** Explicit name-only remote branch check strictly scoped to the focused repository. */
  | {
      kind: "check-remotes";
      repoId: string;
      repoName: string;
      query: string;
      refreshed: boolean;
    }
  /** A hidden repository the query names in full. Main leaves hidden repos
   *  out of the search entirely, so this is the only way one shows here. */
  | { kind: "hidden"; entry: HiddenRepo }
  /** "Show hidden repositories": opens the sidebar's Hidden list. */
  | { kind: "show-hidden"; count: number; profileName: string };

/** A palette row's own name, for the labels that name it. */
export const paletteItemName = (item: PaletteItem): string =>
  item.kind === "commit"
    ? item.commit.shortHash
    : item.kind === "remote-advertised"
      ? item.branch.qualifiedName
      : item.kind === "check-remotes"
        ? `Check remotes in ${item.repoName}`
        : item.kind === "hidden"
          ? item.entry.name
          : item.kind === "show-hidden"
            ? "Show hidden repositories"
            : item.hit.name;

const SHOW_HIDDEN_PHRASES = ["show hidden repositories", "hidden repositories"];

/** The command answers a query that starts spelling it out: "hidd", "show h". */
export function namesShowHidden(query: string): boolean {
  const q = query.trim().toLowerCase().replace(/\s+/g, " ");
  return q.length >= 4 && SHOW_HIDDEN_PHRASES.some((phrase) => phrase.startsWith(q));
}

/** A row's menu entry: copy a value, or open a URL in the browser. */
type CopyAction = { label: string; value: string; open?: true };

function paletteCopyActions(item: PaletteItem | undefined): CopyAction[] {
  if (item === undefined) return [];
  if (item.kind === "commit") {
    return [{ label: "Copy commit hash", value: item.commit.hash }];
  }
  if (item.kind === "file") {
    return [{ label: "Copy file path", value: item.hit.path }];
  }
  if (item.kind === "hidden") {
    return [{ label: "Copy repo path", value: item.entry.path }];
  }
  if (item.kind === "remote-advertised") {
    return [
      { label: "Copy branch name", value: item.branch.name },
      { label: `Copy ${item.branch.qualifiedName}`, value: item.branch.qualifiedName }
    ];
  }
  if (item.kind === "show-hidden" || item.kind === "check-remotes") return [];
  const hit = item.hit;
  if (hit.kind === "repo") {
    return [
      { label: "Copy repo name", value: hit.name },
      { label: "Copy repo path", value: hit.path }
    ];
  }
  const actions: CopyAction[] = [];
  // A change request's name is its title; its branch is the head. A fork's
  // head is a branch in somebody else's repository, so there is no name here
  // worth copying until it has been fetched as `pr/N`.
  const branch =
    hit.kind === "change_request"
      ? hit.pr?.headRepoPath === undefined
        ? hit.pr?.headRefName
        : undefined
      : hit.kind !== "worktree" || !hit.name.startsWith("detached@")
        ? hit.name
        : undefined;
  if (branch !== undefined) {
    actions.push({ label: "Copy branch name", value: branch });
  }
  // Branch-only hits carry the repository path, not a checked-out worktree.
  if (hit.kind === "worktree") {
    actions.push({ label: "Copy worktree path", value: hit.path });
  }
  if (hit.pr?.url) {
    // The forge's own noun, in both: "Copy PR URL" over "Open merge request
    // #12" is one menu contradicting itself.
    const noun = changeRequestNoun(hit.pr.forge ?? ASSUMED_FORGE_KIND);
    actions.push({ label: `Copy ${noun} URL`, value: hit.pr.url });
    actions.push({
      label: `Open ${noun} #${hit.pr.number}`,
      value: hit.pr.url,
      open: true
    });
  }
  return actions;
}

export const paletteItemKey = (item: PaletteItem): string =>
  item.kind === "commit"
    ? `commit:${item.commit.hash}`
    : item.kind === "file"
      ? `file:${item.hit.path}`
      : item.kind === "remote-advertised"
        ? `remote-advertised:${item.repoId}:${item.branch.qualifiedName}`
        : item.kind === "check-remotes"
          ? `command:check-remotes:${item.repoId}`
          : item.kind === "hidden"
            ? `hidden:${item.entry.path}`
            : item.kind === "show-hidden"
              ? "command:show-hidden"
              : hitKey(item.hit);

export function selectedPaletteItemIndex(
  items: PaletteItem[],
  selectedKey: string | null
): number {
  if (selectedKey === null) return 0;
  const index = items.findIndex((item) => paletteItemKey(item) === selectedKey);
  return index < 0 ? 0 : index;
}

export function buildPaletteItems(
  commits: Commit[],
  results: RepoSearchHit[],
  query: string,
  files: FileSearchHit[] = [],
  focusedRepoId: string | null = null,
  hidden: { entries: HiddenRepo[]; profileName: string } = { entries: [], profileName: "" },
  advertised: {
    repoId: string;
    repoName: string;
    branches: readonly DiscoveredRemoteBranch[];
    offerCheck: boolean;
    refreshed: boolean;
  } | null = null
): PaletteItem[] {
  // `searchNameKey` is main's and the search SQL's test too: a row main
  // ranked as exactly named must lead here as well, in any script.
  const exactName = searchNameKey(query);
  // Only the full name, in any case or accent: typing part of a name you hid
  // should not bring it back into view, but naming it is asking for it.
  const hiddenExact: PaletteItem[] =
    exactName === ""
      ? []
      : hidden.entries
          .filter(
            (entry) =>
              !entry.missing && searchNameKey(entry.name) === exactName
          )
          .map((entry) => ({ kind: "hidden" as const, entry }));
  const showHidden: PaletteItem[] =
    hidden.entries.length > 0 && namesShowHidden(query)
      ? [{ kind: "show-hidden", count: hidden.entries.length, profileName: hidden.profileName }]
      : [];
  // `106` names change request #106 as surely as a repo's full name names the
  // repo, and a bare number also looks like a commit hash prefix and a path —
  // so whatever holds #106 leads, above both.
  const prNumber = changeRequestNumberQuery(query);
  const exactRepos: RepoSearchHit[] = [];
  const numberedChangeRequests: RepoSearchHit[] = [];
  const focusedBranches: RepoSearchHit[] = [];
  const begunRepos: RepoSearchHit[] = [];
  const otherResults: RepoSearchHit[] = [];
  for (const hit of results) {
    if (hit.kind === "repo" && exactName !== "" && searchNameKey(hit.name) === exactName) {
      exactRepos.push(hit);
    } else if (prNumber !== null && hit.pr?.number === prNumber) {
      numberedChangeRequests.push(hit);
    } else if (
      // Typing `main` in a focused repo means that repo's `main`. It leads
      // everything but a repository of that name — `main.rs` files included —
      // so type, Enter, and you are on it; the same rows in other repos stay
      // where the ranking put them.
      focusedRepoId !== null &&
      hit.repoId === focusedRepoId &&
      hit.kind !== "repo" &&
      hit.kind !== "change_request" &&
      exactName !== "" &&
      searchNameKey(hit.name) === exactName
    ) {
      focusedBranches.push(hit);
    } else if (
      hit.kind === "repo" &&
      searchNamesBegin(hit.kind, hit.name, hit.path, exactName)
    ) {
      // The first letters of a repository's name: switching repositories is
      // what ⌘K is for, so these sit above the file and commit matches.
      begunRepos.push(hit);
    } else {
      otherResults.push(hit);
    }
  }

  // The order main ranked them in stands within each group: among
  // same-named repositories, the one you are in, then this profile's
  // (`RepoIndexer.searchAll`). Files sit above commits: the query that
  // produces them is a literal path substring, so a hit is a strong signal,
  // and the main process caps the list short enough that it cannot crowd the
  // other kinds out.
  const repoItems = (hits: RepoSearchHit[]): PaletteItem[] =>
    hits.map((hit) => ({ kind: "repo" as const, hit }));
  const exactAdvertised: PaletteItem[] = [];
  const otherAdvertised: PaletteItem[] = [];
  if (advertised !== null) {
    const existingRemoteRefs = new Set<string>();
    const existingRemoteKeys = new Set<string>();
    for (const hit of results) {
      if (hit.repoId !== advertised.repoId || hit.kind !== "remote_branch") continue;
      if (hit.remoteRef !== undefined) existingRemoteRefs.add(hit.remoteRef);
      if (hit.remoteName !== undefined) {
        existingRemoteKeys.add(`${hit.remoteName}\0${hit.name}`);
      }
    }
    for (const branch of advertised.branches) {
      if (
        (branch.trackingRef !== undefined && existingRemoteRefs.has(branch.trackingRef)) ||
        existingRemoteKeys.has(`${branch.remote}\0${branch.name}`)
      ) {
        continue;
      }
      const item: PaletteItem = {
        kind: "remote-advertised",
        repoId: advertised.repoId,
        repoName: advertised.repoName,
        branch
      };
      if (
        exactName !== "" &&
        (searchNameKey(branch.name) === exactName ||
          searchNameKey(branch.qualifiedName) === exactName)
      ) {
        exactAdvertised.push(item);
      } else {
        otherAdvertised.push(item);
      }
    }
  }
  const checkRemotesItem: PaletteItem[] =
    advertised !== null && advertised.offerCheck
      ? [
          {
            kind: "check-remotes",
            repoId: advertised.repoId,
            repoName: advertised.repoName,
            query: query.trim(),
            refreshed: advertised.refreshed
          }
        ]
      : [];
  return [
    ...repoItems(exactRepos),
    ...repoItems(numberedChangeRequests),
    ...repoItems(focusedBranches),
    ...exactAdvertised,
    ...showHidden,
    ...hiddenExact,
    ...repoItems(begunRepos),
    ...files.map((hit) => ({ kind: "file" as const, hit })),
    ...commits.map((commit) => ({ kind: "commit" as const, commit })),
    ...repoItems(otherResults),
    ...otherAdvertised,
    ...checkRemotesItem
  ];
}

function SearchIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m21 21-4.3-4.3" />
    </svg>
  );
}

function CommitIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M3 12h6M15 12h6" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

/** Lucide `eye-off`: a hidden repository, and the command that lists them. */
function EyeOffIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M10.7 5.1A10.7 10.7 0 0 1 12 5c7 0 10 7 10 7a13.2 13.2 0 0 1-1.7 2.7" />
      <path d="M14.1 14.2a3 3 0 0 1-4.2-4.2" />
      <path d="M17.5 17.5A10.8 10.8 0 0 1 12 19c-7 0-10-7-10-7a13.2 13.2 0 0 1 4.5-5.5" />
      <path d="m2 2 20 20" />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" />
      <path d="M14 3v5h5" />
    </svg>
  );
}

/**
 * The hit a change request becomes once its head is here: the worktree,
 * local branch or remote ref that holds it, carrying the PR along. The
 * caller's existing path for that kind does the rest — select, or offer a
 * new worktree.
 */
export function hitForLocation(
  hit: RepoSearchHit,
  location: ChangeRequestLocation
): RepoSearchHit | null {
  // The spread carries `pr` along: the located branch is the same hit, moved.
  const base = { ...hit };
  switch (location.kind) {
    case "worktree":
      return { ...base, kind: "worktree", name: location.branch, worktreeId: location.worktreeId };
    case "local":
      return { ...base, kind: "local_branch", name: location.branch };
    case "remote":
      return {
        ...base,
        kind: "remote_branch",
        name: location.branch,
        remoteRef: location.fullName,
        remoteName: trackingRemote(location)
      };
    default:
      return null;
  }
}

export function RepoSwitcherOverlay({
  commits,
  commitContext,
  onClose,
  onPick,
  onPickCommit,
  onPickFile,
  onOpenSetup,
  profileCount,
  platform = currentPlatform()
}: {
  commits: Commit[];
  commitContext: {
    repoId: string;
    repoName: string;
    branch: string;
    worktreeId: string;
    profileId?: string;
  } | null;
  onClose: () => void;
  onPick: (hit: RepoSearchHit) => void;
  onPickCommit: (commit: Commit) => void;
  onPickFile: (path: string) => void;
  onOpenSetup?: () => void;
  /** How many profiles exist. The scope toggle only appears with two or more:
   *  with one, "this profile" and "all profiles" are the same search. */
  profileCount: number;
  /** Explicit only in deterministic platform component tests. */
  platform?: string;
}) {
  const now = useRelativeClock();
  const [copyStatus, setCopyStatus] = useState<{ key: string; message: string } | null>(null);
  const [menu, setMenu] = useState<{ item: PaletteItem; x: number; y: number } | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [query, setQuery] = useState("");
  const showSetupCommand = onOpenSetup !== undefined && /^(repository\s+setup|setup)(?:\s|$)/i.test(query.trim());
  const [results, setResults] = useState<RepoSearchHit[]>([]);
  // General → Search all profiles; null until the first read lands. The scope
  // toggle writes that same setting rather than keeping its own, so the
  // palette and Settings can never disagree about what ⌘K searches.
  const [allProfiles, setAllProfiles] = useState<boolean | null>(null);
  const [files, setFiles] = useState<FileSearchHit[]>([]);
  const [searchEpoch, setSearchEpoch] = useState(0);
  const [advertisedState, setAdvertisedState] = useState<{
    repoId: string;
    query: string;
    rows: DiscoveredRemoteBranch[];
    fromCache: boolean;
    remotesChecked: string[];
    checkedLive: boolean;
  } | null>(null);
  const [discoveringRemotes, setDiscoveringRemotes] = useState(false);
  const [cacheEpoch, setCacheEpoch] = useState(0);
  const discoverSeqRef = useRef(0);
  const latestQueryRef = useRef("");
  const latestRepoIdRef = useRef<string | null>(null);
  const [fetchingAdvertised, setFetchingAdvertised] = useState<{
    key: string;
    watch: boolean;
  } | null>(null);
  const [selectedItemKey, setSelectedItemKey] = useState<string | null>(null);
  const [statuses, setStatuses] = useState<Map<string, SearchHitStatus>>(
    () => new Map()
  );
  const [lookedUpCommit, setLookedUpCommit] = useState<{
    query: string;
    commit: Commit | null;
  } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const setupCommandRef = useRef<HTMLButtonElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const resolvedBranches = useRef(new Map<string, RepoSearchHit | null>());
  const [branchError, setBranchError] = useState<string | null>(null);
  const resolveBranch = useCallback(async (hit: RepoSearchHit) => {
    const r = await dispatch("search:branchWorktree", {
      repoId: hit.repoId,
      branch: hit.name
    });
    if (!r.ok) return r;
    // The worktree's own PR comes from `branch_pr`, which knows nothing of a
    // fork's `pr/N` branch — keep the one the search found.
    const resolved =
      r.value !== null && r.value.pr === undefined && hit.pr !== undefined
        ? { ...r.value, pr: hit.pr }
        : r.value;
    if (mounted.current) {
      const key = hitKey(hit);
      resolvedBranches.current.set(key, resolved);
      setResults((prev) => resolvePaletteHits(prev, resolvedBranches.current));
      setSelectedItemKey((prev) => selectionAfterResolve(prev, hit, resolved));
    }
    return ok(resolved);
  }, []);
  const idPrefix = useId();
  const resultsId = `${idPrefix}-results`;
  const rowId = (index: number): string => `${idPrefix}-result-${index}`;
  const commitWorktreeId = commitContext?.worktreeId ?? null;
  const focusedRepoId = commitContext?.repoId ?? null;
  const commitResults = useMemo(
    () => searchCommits(commits, query),
    [commits, query]
  );
  const hashQuery = commitHashQuery(query);
  const directCommit =
    hashQuery !== null && lookedUpCommit?.query === hashQuery
      ? lookedUpCommit.commit
      : null;
  const allCommitResults = useMemo(
    () =>
      directCommit === null ||
      commitResults.some((commit) => commit.hash === directCommit.hash)
        ? commitResults
        : [directCommit, ...commitResults],
    [commitResults, directCommit]
  );
  const windowProfile = windowProfileId();
  const { hidden } = useHiddenRepos(windowProfile ?? undefined);
  const hiddenScope = useMemo(
    () => ({ entries: hidden, profileName: hidden[0]?.profileName ?? "" }),
    [hidden]
  );
  const trimmedQuery = query.trim();
  latestQueryRef.current = trimmedQuery;
  latestRepoIdRef.current = focusedRepoId;
  const advertisedScope = useMemo(() => {
    if (commitContext === null || trimmedQuery.length < 2) return null;
    const active =
      advertisedState !== null &&
      advertisedState.repoId === commitContext.repoId &&
      advertisedState.query === trimmedQuery
        ? advertisedState
        : null;
    return {
      repoId: commitContext.repoId,
      repoName: commitContext.repoName,
      branches: active?.rows ?? [],
      offerCheck: true,
      refreshed: active !== null && (active.checkedLive || active.fromCache)
    };
  }, [advertisedState, commitContext, trimmedQuery]);
  const items = useMemo<PaletteItem[]>(
    () =>
      buildPaletteItems(
        allCommitResults,
        results,
        query,
        files,
        focusedRepoId,
        hiddenScope,
        advertisedScope
      ),
    [allCommitResults, results, query, files, focusedRepoId, hiddenScope, advertisedScope]
  );
  const sel = selectedPaletteItemIndex(items, selectedItemKey);
  const selectedResult = (index: number): boolean => index === sel && (!showSetupCommand || selectedItemKey !== null);
  useEffect(() => {
    setCopyStatus(null);
    setMenu(null);
  }, [query]);
  useEffect(() => {
    if (copyStatus === null) return;
    const timer = window.setTimeout(() => setCopyStatus(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copyStatus]);

  const closeMenu = useCallback(() => {
    setMenu(null);
    inputRef.current?.focus();
  }, []);

  const copy = async (item: PaletteItem, action: CopyAction): Promise<void> => {
    const key = paletteItemKey(item);
    if (action.open === true) {
      void dispatch("shell:openExternal", { url: action.value });
      return;
    }
    try {
      await copyText(action.value);
      setCopyStatus({ key, message: "Copied" });
    } catch {
      setCopyStatus({ key, message: "Could not copy. Try again." });
    }
  };

  const rowActions = (item: PaletteItem) => {
    const key = paletteItemKey(item);
    const name = paletteItemName(item);
    return (
      <>
        {copyStatus?.key === key && <span role="status" className="overlay-result__meta">{copyStatus.message}</span>}
        <button
          type="button"
          className="kebab__btn overlay-result__actions"
          tabIndex={-1}
          aria-label={`Copy actions for ${name}`}
          title={`Copy actions for ${name}`}
          aria-haspopup="menu"
          aria-expanded={menu !== null && paletteItemKey(menu.item) === key}
          onClick={(event) => {
            event.stopPropagation();
            if (menu !== null && paletteItemKey(menu.item) === key) {
              closeMenu();
              return;
            }
            menuTriggerRef.current = event.currentTarget;
            const bounds = event.currentTarget.getBoundingClientRect();
            setSelectedItemKey(key);
            setMenu({ item, x: bounds.left, y: bounds.bottom + 4 });
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="12" cy="5" r="2.3" />
            <circle cx="12" cy="12" r="2.3" />
            <circle cx="12" cy="19" r="2.3" />
          </svg>
        </button>
      </>
    );
  };

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Toggle the hit's pin optimistically; the sidebar picks up the change via
  // the handler's repo:changed event, and our copy keeps results stable (no
  // re-query, so rows don't jump while the overlay is open).
  const togglePin = (hit: RepoSearchHit) => {
    if (!canPin(hit)) return;
    const pinned = !hit.pinned;
    setResults((prev) =>
      prev.map((h) => (hitKey(h) === hitKey(hit) ? { ...h, pinned } : h))
    );
    if (hit.kind === "worktree" && hit.worktreeId !== undefined) {
      void dispatch("worktree:setPin", { worktreeId: hit.worktreeId, pinned });
    } else if (hit.kind === "local_branch") {
      void dispatch("branch:setPin", {
        repoId: hit.repoId,
        branch: hit.name,
        pinned
      });
    } else {
      void dispatch("repo:setPin", { repoId: hit.repoId, pinned });
    }
  };

  useEffect(() => {
    let active = true;
    void dispatch("settings:read", undefined).then((r) => {
      if (active && r.ok) setAllProfiles(r.value.general.searchAllProfiles);
    });
    const off = subscribe("settings:changed", (snapshot) => {
      setAllProfiles(snapshot.general.searchAllProfiles);
    });
    return () => {
      active = false;
      off();
    };
  }, []);

  const showScope = profileCount > 1 && allProfiles !== null;
  const chooseScope = (next: boolean): void => {
    if (allProfiles === null || next === allProfiles) return;
    setAllProfiles(next);
    void dispatch("settings:update", {
      patch: { general: { searchAllProfiles: next } }
    }).then((r) => {
      if (!r.ok) setAllProfiles(!next);
    });
  };

  useEffect(() => {
    let active = true;
    // This window's profile decides the scope. The toggle's value travels with
    // the query so the answer matches the scope shown even while the
    // setting is still being saved; before the first read, main uses its own.
    const profileId = windowProfileId();
    void dispatch("repo:search", {
      query,
      ...(profileId === null ? {} : { profileId }),
      ...(allProfiles === null ? {} : { allProfiles }),
      ...(focusedRepoId === null ? {} : { focusedRepoId })
    }).then((r) => {
      if (active && r.ok) {
        setResults(resolvePaletteHits(r.value, resolvedBranches.current));
      }
    });
    return () => {
      active = false;
    };
  }, [query, allProfiles, focusedRepoId, searchEpoch]);

  // Cached name-only remote branch matches for ONLY the focused repository.
  // Zero network or Git spawns while typing: live ls-remote runs only when the
  // user explicitly activates "Check remotes in <repoName>".
  useEffect(() => {
    if (focusedRepoId === null || trimmedQuery.length < 2) {
      setAdvertisedState(null);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      void dispatch("remote:discoverBranches", {
        repoId: focusedRepoId,
        query: trimmedQuery,
        cachedOnly: true,
        limit: 20
      }).then((result) => {
        if (!active || !result.ok) return;
        setAdvertisedState((prev) => {
          // Don't overwrite a fresher explicit check for the exact same query.
          if (
            prev !== null &&
            prev.repoId === focusedRepoId &&
            prev.query === trimmedQuery &&
            prev.checkedLive
          ) {
            return prev;
          }
          return {
            repoId: focusedRepoId,
            query: trimmedQuery,
            rows: result.value.rows,
            fromCache: result.value.fromCache === true,
            remotesChecked: result.value.remotesChecked,
            checkedLive: false
          };
        });
      });
    }, cacheEpoch > 0 ? 0 : 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [focusedRepoId, trimmedQuery, cacheEpoch]);

  // Tracked files in the selected worktree. This is the only way into a file
  // that has not changed recently: the app has no file browser, so history and
  // blame were otherwise reachable only for files that turned up in a diff.
  useEffect(() => {
    if (commitWorktreeId === null || query.trim() === "") {
      setFiles([]);
      return;
    }
    let active = true;
    // Debounced like the commit lookup below: every keystroke otherwise cost an
    // IPC round trip that ranked the worktree's whole tracked-path list.
    const timer = window.setTimeout(() => {
      void dispatch("file:search", {
        worktreeId: commitWorktreeId,
        query
      }).then((result) => {
        if (active) setFiles(result.ok ? result.value : []);
      });
    }, 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [commitWorktreeId, query]);

  useEffect(() => {
    if (hashQuery === null || commitWorktreeId === null) {
      setLookedUpCommit(null);
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      void dispatch("commit:lookup", {
        worktreeId: commitWorktreeId,
        hash: hashQuery
      }).then((result) => {
        if (active) {
          setLookedUpCommit({
            query: hashQuery,
            commit: result.ok ? result.value : null
          });
        }
      });
    }, 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [commitWorktreeId, hashQuery]);

  // Keyboard selection remains virtual so the query keeps focus. Keep the
  // active descendant visible when arrows move beyond the scroll viewport.
  useEffect(() => {
    const selected = resultsRef.current?.querySelector(
      ".overlay-result.is-selected"
    );
    if (typeof selected?.scrollIntoView === "function") {
      selected.scrollIntoView({ block: "nearest" });
    }
  }, [sel, items.length]);

  /** Return on a hidden repository: unhide it, then open it as any other
   *  repository hit. The reveal waits for the tree to list it again. */
  const pickHidden = async (entry: HiddenRepo): Promise<void> => {
    const failure = await unhideRepo(entry);
    if (failure !== null) {
      setBranchError(failure);
      return;
    }
    if (entry.repoId === null) {
      onClose();
      return;
    }
    onPick({
      kind: "repo",
      repoId: entry.repoId,
      name: entry.name,
      path: entry.path,
      profileId: entry.profileId,
      profileName: entry.profileName,
      worktreeCount: entry.worktreeCount,
      pinned: false
    });
  };

  const checkFocusedRemotes = async (): Promise<void> => {
    if (commitContext === null || trimmedQuery.length < 2 || discoveringRemotes) return;
    const seq = ++discoverSeqRef.current;
    const targetRepoId = commitContext.repoId;
    const targetQuery = trimmedQuery;
    setDiscoveringRemotes(true);
    setBranchError(null);
    const result = await dispatch("remote:discoverBranches", {
      repoId: targetRepoId,
      query: targetQuery,
      force: true,
      limit: 20
    });
    if (!mounted.current || discoverSeqRef.current !== seq) return;
    setDiscoveringRemotes(false);
    // If the user switched repos or kept typing while ls-remote was in flight,
    // never steal selection or flash a stale error; instead re-query the newly
    // populated main-process cache for the current query on the same repo.
    const sameRepo = latestRepoIdRef.current === targetRepoId;
    const sameQuery = sameRepo && latestQueryRef.current === targetQuery;
    if (!result.ok) {
      if (sameQuery) {
        setBranchError(result.error.message.split("\n")[0] ?? result.error.message);
      }
      return;
    }
    if (!sameQuery) {
      if (sameRepo) setCacheEpoch((value) => value + 1);
      return;
    }
    setAdvertisedState({
      repoId: targetRepoId,
      query: targetQuery,
      rows: result.value.rows,
      fromCache: false,
      remotesChecked: result.value.remotesChecked,
      checkedLive: true
    });
    if (result.value.failures.length > 0 && result.value.rows.length === 0) {
      setBranchError(result.value.failures[0]!.message);
      return;
    }
    const first = result.value.rows[0];
    if (first !== undefined) {
      setSelectedItemKey(`remote-advertised:${targetRepoId}:${first.qualifiedName}`);
    }
  };

  const fetchAdvertisedBranch = async (
    item: Extract<PaletteItem, { kind: "remote-advertised" }>,
    watch: boolean
  ): Promise<void> => {
    if (fetchingAdvertised !== null) return;
    const key = paletteItemKey(item);
    setBranchError(null);
    setFetchingAdvertised({ key, watch });
    const result = await dispatch("remote:fetchBranch", {
      repoId: item.repoId,
      remote: item.branch.remote,
      branch: item.branch.name,
      ...(watch ? { watch: true } : {})
    });
    if (!mounted.current) return;
    setFetchingAdvertised(null);
    if (!result.ok) {
      setBranchError(result.error.message.split("\n")[0] ?? result.error.message);
      return;
    }
    setAdvertisedState((prev) =>
      prev === null
        ? null
        : {
            ...prev,
            rows: prev.rows.filter(
              (entry) => entry.qualifiedName !== item.branch.qualifiedName
            )
          }
    );
    if (watch) {
      setSearchEpoch((value) => value + 1);
      showInfoToast({
        title: `Fetched and watching ${item.branch.qualifiedName}`,
        message: "Included in future targeted syncs.",
        subject: { repoId: item.repoId }
      });
      return;
    }
    onPick({
      kind: "remote_branch",
      repoId: item.repoId,
      name: result.value.branch,
      path: "",
      profileId: commitContext?.profileId ?? windowProfile ?? "",
      profileName: "",
      worktreeCount: 0,
      pinned: false,
      repoName: item.repoName,
      remoteRef: result.value.trackingRef,
      remoteName: result.value.remote
    });
  };

  const pickItem = (item: PaletteItem | undefined): void => {
    if (item?.kind === "check-remotes") {
      void checkFocusedRemotes();
      return;
    }
    if (item?.kind === "remote-advertised") {
      void fetchAdvertisedBranch(item, false);
      return;
    }
    if (item?.kind === "hidden") {
      void pickHidden(item.entry);
      return;
    }
    if (item?.kind === "show-hidden") {
      onClose();
      requestShowHiddenRepos();
      return;
    }
    if (item?.kind === "commit") onPickCommit(item.commit);
    else if (item?.kind === "file") onPickFile(item.hit.path);
    else if (item?.kind === "repo") {
      if (item.hit.kind === "change_request") {
        void pickChangeRequest(item.hit);
        return;
      }
      if (item.hit.kind !== "local_branch") {
        onPick(item.hit);
        return;
      }
      pickLocalBranch(item.hit);
    }
  };

  // Enter/click can beat the visibility debounce. Resolve through the same
  // backend cache before offering to create a checkout.
  const pickLocalBranch = (hit: RepoSearchHit): void => {
    setBranchError(null);
    void resolveBranch(hit).then((result) => {
      if (!mounted.current) return;
      if (result.ok) onPick(result.value ?? hit);
      else setBranchError(result.error.message);
    });
  };

  /**
   * A change request nothing here holds: fetch its head (origin's branch, or
   * a fork's as `pr/N`), then carry on exactly as for the branch that fetch
   * produced — the New worktree offer, or the worktree if one appeared.
   */
  const [fetchingPr, setFetchingPr] = useState<string | null>(null);
  const pickChangeRequest = async (hit: RepoSearchHit): Promise<void> => {
    const pr = hit.pr;
    if (pr === undefined || fetchingPr !== null) return;
    setBranchError(null);
    setFetchingPr(hitKey(hit));
    // The listing repository says whose #N this is when a checkout lists
    // more than one (a fork and its original).
    const result = await dispatch("pr:fetchHead", {
      repoId: hit.repoId,
      number: pr.number,
      ...(pr.host === undefined || pr.repoPath === undefined
        ? {}
        : { forgeRepo: forgeRepoKey(pr.host, pr.repoPath) })
    });
    if (!mounted.current) return;
    setFetchingPr(null);
    if (!result.ok) {
      setBranchError(result.error.message);
      return;
    }
    const next = hitForLocation(hit, result.value);
    if (next === null) {
      setBranchError(`${changeRequestWord(hit)} #${pr.number} has no branch to check out.`);
      return;
    }
    if (next.kind === "local_branch") pickLocalBranch(next);
    else onPick(next);
  };

  /** One card for the whole result list — see `hoverTooltip`. The palette
   *  owns Escape and claims it from a React handler, which runs ahead of this
   *  hook's window listener, so dismissing the palette still beats dismissing
   *  a card that happens to be open over it. */
  const tip = useViewportTooltip();

  const selectItem = (index: number): void => {
    if (menu !== null) return;
    const item = items[index];
    setSelectedItemKey(item === undefined ? null : paletteItemKey(item));
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    // A nested menu may already have consumed Escape in the capture phase.
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (
      showScope &&
      hasPrimaryModifier(event, platform) &&
      event.shiftKey &&
      event.key.toLowerCase() === "a"
    ) {
      event.preventDefault();
      chooseScope(allProfiles !== true);
      return;
    }
    // Tab reaches the selected row's visible action, then returns to search.
    if (event.key === "Tab") {
      event.preventDefault();
      if (event.target === inputRef.current) {
        if (showSetupCommand) { setupCommandRef.current?.focus(); return; }
        const button = resultsRef.current?.querySelector<HTMLButtonElement>(
          ".overlay-result.is-selected .overlay-result__actions"
        );
        (button ?? inputRef.current)?.focus();
      } else {
        inputRef.current?.focus();
      }
      return;
    }
    if ((event.target as HTMLElement).closest("button") !== null) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (showSetupCommand && selectedItemKey === null && items.length > 0) { selectItem(0); return; }
      selectItem(Math.min(sel + 1, Math.max(0, items.length - 1)));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (showSetupCommand && sel === 0) { setSelectedItemKey(null); return; }
      selectItem(Math.max(sel - 1, 0));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (showSetupCommand && selectedItemKey === null) { onOpenSetup?.(); return; }
      pickItem(items[sel]);
      return;
    }
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      event.key.toLowerCase() === "p"
    ) {
      event.preventDefault();
      const item = items[sel];
      if (item?.kind === "repo") togglePin(item.hit);
    }
  };

  // Lazily fill per-hit status (tip age + dirty/ahead/behind when cached) as
  // rows become VISIBLE — debounced so a fast scroll doesn't rip through the
  // whole list, canceled the moment a row scrolls back out. Statuses are
  // memoized for the overlay's lifetime, so revisiting a row is free.
  const fill = useMemo(
    () => createAsyncFill<string>({ concurrency: 3, debounceMs: 200 }),
    []
  );
  const statusesRef = useRef(statuses);
  statusesRef.current = statuses;
  useEffect(() => () => fill.cancelAll(), [fill]);
  useEffect(() => {
    const root = resultsRef.current;
    if (root === null || results.length === 0) return;
    const byKey = new Map(results.map((h) => [hitKey(h), h]));
    const observer = new IntersectionObserver(
      (obsEntries) => {
        for (const e of obsEntries) {
          const key = (e.target as HTMLElement).dataset["hitKey"];
          if (key === undefined) continue;
          if (!e.isIntersecting) {
            fill.cancel(key);
            continue;
          }
          if (statusesRef.current.has(key)) continue;
          const hit = byKey.get(key);
          if (hit === undefined) continue;
          if (hit.kind === "local_branch") {
            if (!resolvedBranches.current.has(key)) {
              fill.request(key, async () => {
                await resolveBranch(hit);
              });
            }
            continue;
          }
          if (hasNoCheckout(hit)) continue;
          fill.request(key, async () => {
            const r = await dispatch("search:status", {
              repoId: hit.repoId,
              ...(hit.worktreeId !== undefined
                ? { worktreeId: hit.worktreeId }
                : {})
            });
            if (r.ok) {
              setStatuses((prev) => new Map(prev).set(key, r.value));
            }
          });
        }
      },
      { root }
    );
    for (const el of root.querySelectorAll("[data-hit-key]")) {
      observer.observe(el);
    }
    return () => {
      observer.disconnect();
      for (const key of byKey.keys()) fill.cancel(key);
    };
  }, [results, fill, resolveBranch]);

  return (
    <div className="overlay-backdrop" onClick={onClose} onKeyDown={(event) => {
      // ContextMenu's window listener closes on Tab; retain focus in the palette.
      if (event.key === "Tab" && (event.target as HTMLElement).closest('[role="menu"]')) {
        event.preventDefault();
      }
    }}>
      <div
        className="overlay-panel repo-switcher"
        role="dialog"
        aria-modal="true"
        aria-label="Jump to repo, branch, commit, or file"
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
        onMouseDown={(event) => {
          if (event.target === inputRef.current) return;
          event.preventDefault();
          inputRef.current?.focus();
        }}
      >
        <div className="overlay-search">
          <SearchIcon />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedItemKey(null);
              setBranchError(null);
            }}
            aria-label="Jump to repo, branch, commit, or file"
            aria-controls={items.length > 0 ? resultsId : undefined}
            aria-activedescendant={
              items.length > 0 && (!showSetupCommand || selectedItemKey !== null) ? rowId(sel) : undefined
            }
            autoComplete="off"
            spellCheck={false}
            placeholder="Search repos, branches, commits & files…"
          />
          {showScope && (
            // Beside the query it qualifies, and above the list, so the
            // control stays under the pointer when the results change height.
            <div
              className="overlay-search__scope"
              {...hoverTooltip(
                tip,
                `Which profiles to search (${shortcutLabel(
                  { key: "A", shift: true },
                  platform
                )})`
              )}
            >
              <SettingsSegmented
                aria-label="Search scope"
                // Tab never reaches this control (it cycles the query and the
                // row's actions), so the shortcut must be announced here too.
                aria-keyshortcuts={
                  isMacPlatform(platform) ? "Meta+Shift+A" : "Control+Shift+A"
                }
                options={[
                  { value: "this", label: "This profile" },
                  { value: "all", label: "All profiles" }
                ]}
                value={allProfiles ? "all" : "this"}
                onChange={(value) => chooseScope(value === "all")}
              />
            </div>
          )}
          <button
            type="button"
            className="overlay-close"
            aria-label="Close"
            onClick={onClose}
            {...hoverTooltip(tip, "Close (Esc)")}
          >
            <CloseGlyph />
          </button>
        </div>

        {branchError !== null && (
          <div className="modal__error" role="alert">{branchError}</div>
        )}
        {showSetupCommand && <button ref={setupCommandRef} type="button" className="repository-setup__command" onClick={onOpenSetup}>Repository setup… <span>Hooks and ignore rules for this repository</span></button>}
        <div
          className="overlay-results"
          id={resultsId}
          role="listbox"
          aria-label="Repositories, branches, commits, and files"
          ref={resultsRef}
        >
          {items.map((item, i) => {
            if (item.kind === "commit") {
              const commit = item.commit;
              const rowTip = hoverTooltip(
                tip,
                commitContext === null
                  ? commit.hash
                  : `${commitContext.repoName} · ${commitContext.branch} · ${commit.hash}`
              );
              return (
                <div
                  key={`commit:${commit.hash}`}
                  id={rowId(i)}
                  role="option"
                  aria-selected={selectedResult(i)}
                  tabIndex={-1}
                  className={`overlay-result${selectedResult(i) ? " is-selected" : ""}`}
                  {...rowTip}
                  // The row already moves the selection on enter, so the card's
                  // own handler is called rather than spread over it.
                  onMouseEnter={(event) => {
                    selectItem(i);
                    rowTip.onMouseEnter(event);
                  }}
                  onClick={() => onPickCommit(commit)}
                >
                  <CommitIcon />
                  <span className="overlay-result__name">{commit.subject}</span>
                  <span className="overlay-result__meta">{commit.authorName}</span>
                  <span className="hit-status__age">
                    {shortWhen(commit.committedAt, now)}
                  </span>
                  <span className="overlay-result__profile">
                    {commit.shortHash}
                  </span>
                  {rowActions(item)}
                </div>
              );
            }
            if (item.kind === "file") {
              const file = item.hit;
              const rowTip = hoverTooltip(
                tip,
                `${file.path} — open its history and blame`
              );
              return (
                <div
                  key={`file:${file.path}`}
                  id={rowId(i)}
                  role="option"
                  aria-selected={selectedResult(i)}
                  tabIndex={-1}
                  className={`overlay-result${selectedResult(i) ? " is-selected" : ""}`}
                  {...rowTip}
                  onMouseEnter={(event) => {
                    selectItem(i);
                    rowTip.onMouseEnter(event);
                  }}
                  onClick={() => onPickFile(file.path)}
                >
                  <FileIcon />
                  <span className="overlay-result__name">{file.name}</span>
                  <span className="overlay-result__folder">
                    <span className="overlay-result__folder-name">
                      {file.dir === "" ? "repository root" : file.dir}
                    </span>
                  </span>
                  <span style={{ flex: 1 }} />
                  <span className="overlay-result__meta">file history</span>
                  {rowActions(item)}
                </div>
              );
            }
            if (item.kind === "remote-advertised") {
              const key = paletteItemKey(item);
              const busyThis = fetchingAdvertised?.key === key;
              const blocked = fetchingAdvertised !== null && !busyThis;
              return (
                <div
                  key={key}
                  id={rowId(i)}
                  role="option"
                  aria-selected={selectedResult(i)}
                  aria-busy={busyThis}
                  aria-disabled={blocked}
                  tabIndex={-1}
                  className={`overlay-result overlay-result--remote-advertised${selectedResult(i) ? " is-selected" : ""}`}
                  onMouseEnter={() => selectItem(i)}
                  onClick={() => {
                    if (!blocked && !busyThis) void fetchAdvertisedBranch(item, false);
                  }}
                >
                  <span className="a11y-sr-only">Unfetched remote branch</span>
                  <span
                    className="overlay-result__kind"
                    {...hoverTooltip(tip, "Unfetched remote branch")}
                  >
                    <BranchGlyph size={15} />
                  </span>
                  <div className="overlay-result__details">
                    <span className="overlay-result__name">{item.branch.name}</span>
                    <span className="overlay-result__meta">
                      {busyThis
                        ? fetchingAdvertised?.watch
                          ? "fetching & watching…"
                          : "fetching…"
                        : `${item.repoName} · ${item.branch.remote} · not fetched`}
                    </span>
                    <span className="overlay-result__profile">
                      {item.branch.head.slice(0, 7)}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="refs-watch"
                    tabIndex={-1}
                    aria-label={`Fetch and watch ${item.branch.qualifiedName}`}
                    aria-disabled={busyThis || blocked}
                    {...hoverTooltip(
                      tip,
                      `Fetch ${item.branch.qualifiedName} and watch it for future syncs`
                    )}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (!busyThis && !blocked) void fetchAdvertisedBranch(item, true);
                    }}
                  >
                    <EyeGlyph filled={false} size={12} />
                  </button>
                  {rowActions(item)}
                </div>
              );
            }
            if (item.kind === "check-remotes") {
              const activeLive =
                advertisedState !== null &&
                advertisedState.repoId === item.repoId &&
                advertisedState.query === item.query &&
                advertisedState.checkedLive;
              const liveRemotes = activeLive
                ? advertisedState.remotesChecked.join(", ") || "remotes"
                : "";
              return (
                <div
                  key={paletteItemKey(item)}
                  id={rowId(i)}
                  role="option"
                  aria-selected={selectedResult(i)}
                  aria-busy={discoveringRemotes}
                  aria-disabled={discoveringRemotes}
                  tabIndex={-1}
                  className={`overlay-result overlay-result--command${selectedResult(i) ? " is-selected" : ""}`}
                  onMouseEnter={() => selectItem(i)}
                  onClick={() => void checkFocusedRemotes()}
                >
                  <span className="a11y-sr-only">Command</span>
                  <span className="overlay-result__kind" aria-hidden="true">
                    <BranchGlyph size={15} />
                  </span>
                  <span className="overlay-result__name">
                    {discoveringRemotes
                      ? `Checking remotes in ${item.repoName}…`
                      : item.refreshed
                        ? `Refresh remote branches in ${item.repoName}`
                        : `Check remotes in ${item.repoName} for "${item.query}"`}
                  </span>
                  <span style={{ flex: 1 }} />
                  <span className="overlay-result__meta">
                    {discoveringRemotes
                      ? "names only"
                      : activeLive && advertisedState.rows.length === 0
                        ? `Checked ${liveRemotes} · none unfetched`
                        : "names only · fetch on select"}
                  </span>
                </div>
              );
            }
            if (item.kind === "hidden" || item.kind === "show-hidden") {
              const hiddenItem = item.kind === "hidden";
              return (
                <div
                  key={paletteItemKey(item)}
                  id={rowId(i)}
                  role="option"
                  aria-selected={selectedResult(i)}
                  tabIndex={-1}
                  className={`overlay-result${hiddenItem ? " overlay-result--hidden" : " overlay-result--command"}${selectedResult(i) ? " is-selected" : ""}`}
                  onMouseEnter={() => selectItem(i)}
                  onClick={() => pickItem(item)}
                >
                  <span className="a11y-sr-only">{hiddenItem ? "Hidden repo" : "Command"}</span>
                  <span className="overlay-result__kind" aria-hidden="true">
                    <EyeOffIcon />
                  </span>
                  <span className="overlay-result__name">
                    {hiddenItem ? item.entry.name : "Show hidden repositories"}
                  </span>
                  <span className="overlay-result__meta">
                    {hiddenItem
                      ? "hidden"
                      : `${item.count} in ${item.profileName}`}
                  </span>
                  <span style={{ flex: 1 }} />
                  {hiddenItem && (
                    <span className="overlay-result__meta">Return to unhide</span>
                  )}
                </div>
              );
            }
            const r = item.hit;
            return (
              // A div, not a button: the pin star inside is a real <button>,
              // and buttons can't nest.
              <div
                // Kind-prefixed: a repo and its PRIMARY worktree share the same
                // hash-of-path id, and duplicate keys strand ghost rows in the
                // DOM across re-renders.
                key={hitKey(r)}
                id={rowId(i)}
                data-hit-key={hitKey(r)}
                role="option"
                aria-selected={selectedResult(i)}
                tabIndex={-1}
                className={`overlay-result${selectedResult(i) ? " is-selected" : ""}`}
                onMouseEnter={() => selectItem(i)}
                onClick={() => pickItem(item)}
              >
              {/* The kind, said twice: once to the pointer and once to the
                  accessibility tree. The glyph carried neither, and for a
                  worktree and a repo it is the row's ONLY marker of kind —
                  `__meta` names their repo and worktree count, never the kind
                  — so a screen reader was told nothing and a sighted user got
                  a 15px mark with nothing to ask. The sr-only span is what
                  lands in the name: the row is a `role="option"`, so the name
                  comes from its subtree. Wrapped in a span rather than spread
                  onto the <svg> because `hoverTooltip`'s handlers are typed
                  for HTMLElement; the folder beside it is wrapped likewise. */}
              <span className="a11y-sr-only">{hitKindLabel(r)}</span>
              <span
                className="overlay-result__kind"
                {...hoverTooltip(tip, hitKindLabel(r))}
              >
                {isWorktreelessBranch(r) ? (
                  <BranchGlyph size={15} />
                ) : r.kind === "change_request" ? (
                  <ChangeRequestGlyph />
                ) : r.kind === "worktree" ? (
                  <WorktreeGlyph size={15} />
                ) : (
                  <svg
                    width="15"
                    height="15"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                  </svg>
                )}
              </span>
              <div className="overlay-result__details">
                <span className="overlay-result__name">{r.name}</span>
                {(() => {
                  const folder = hitFolderLabel(r);
                  if (folder === null) return null;
                  return (
                    <>
                      <span className="a11y-sr-only">in folder</span>
                      {/* The hit's name too: it is the half of the row that
                          truncates first, and this is the element the pointer is
                          over. The path stays WHOLE here, unlike the sidebar's:
                          a worktree can come back because the query matched a
                          directory deep inside its path, and this tooltip is the
                          only place that shows it — eliding the middle would
                          hide the very segment that explains the row. */}
                      <span
                        className="overlay-result__folder"
                        {...hoverTooltip(
                          tip,
                          `${r.name}\nWorktree folder — ${r.path}`
                        )}
                      >
                        <svg
                          width="11"
                          height="11"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.7"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
                        </svg>
                        <span className="overlay-result__folder-name">{folder}</span>
                      </span>
                    </>
                  );
                })()}
                {(() => {
                  const s = statuses.get(hitKey(r));
                  if (s === undefined) return null;
                  return (
                    <span className="hit-status">
                      {s.dirty !== null && s.dirty > 0 && (
                        <span className="hit-status__b hit-status__b--warn">
                          <DotGlyph size={9.5} />
                          {s.dirty}
                        </span>
                      )}
                      {s.ahead !== null && s.ahead > 0 && (
                        <span className="hit-status__b hit-status__b--ok">
                          ↑{s.ahead}
                        </span>
                      )}
                      {s.behind !== null && s.behind > 0 && (
                        <span className="hit-status__b hit-status__b--warn">
                          ↓{s.behind}
                        </span>
                      )}
                      {s.lastActivityAt !== null && (
                        <span
                          className="hit-status__age"
                          {...hoverTooltip(tip, `Last commit ${s.lastActivityAt}`)}
                        >
                          {shortWhen(s.lastActivityAt, now)}
                        </span>
                      )}
                    </span>
                  );
                })()}
                <span className="overlay-result__meta">
                  {fetchingPr === hitKey(r)
                    ? "fetching…"
                    : r.kind === "remote_branch"
                    ? `${r.repoName ?? ""} · ${r.remoteName ?? "remote"}`
                    : r.kind === "local_branch"
                    ? `${r.repoName ?? ""} · no worktree`
                    : r.kind === "change_request"
                    ? `${r.repoName ?? ""} · ${r.pr?.headRepoPath !== undefined ? "fork" : "not fetched"}`
                    : r.kind === "worktree"
                    ? (r.repoName ?? "")
                    : `${r.worktreeCount} ${r.worktreeCount === 1 ? "wt" : "wts"}`}
                </span>
                <span className="overlay-result__profile" {...hoverTooltip(tip, r.profileName)}>
                  {r.profileName}
                </span>
              </div>
              {canPin(r) && (
                <button
                  type="button"
                  className={`pin${r.pinned ? " is-pinned" : ""}`}
                  {...hoverTooltip(
                    tip,
                    `${r.pinned ? "Unpin" : "Pin"} ${pinNoun(r)}`
                  )}
                  aria-label={`${r.pinned ? "Unpin" : "Pin"} ${pinNoun(r)}`}
                  tabIndex={-1}
                  onClick={(e) => {
                    e.stopPropagation();
                    togglePin(r);
                  }}
                >
                  <PinIcon filled={r.pinned} size={12} />
                </button>
              )}
              {r.pr !== undefined && <PrChip pr={r.pr} />}
              {rowActions(item)}
              </div>
            );
          })}
          {items.length === 0 && !showSetupCommand && (
            <div className="overlay-empty">
              {query.trim() === ""
                ? "No repos indexed yet"
                : `Nothing matches "${query}"`}
            </div>
          )}
        </div>

        <div className="overlay-foot">
          <span>↑↓ navigate</span>
          <span>
            {items[sel]?.kind === "remote-advertised"
              ? "↵ fetch & open"
              : items[sel]?.kind === "check-remotes"
                ? "↵ check remotes"
                : "↵ open"}
          </span>
          {items.length > 0 && <span>tab actions</span>}
          {items[sel]?.kind === "repo" &&
            canPin(items[sel].hit) && (
              <span>{shortcutLabel({ key: "P" }, platform)} pin</span>
            )}
          <span style={{ flex: 1 }} />
          <span>
            {items.length + (showSetupCommand ? 1 : 0)} {items.length + (showSetupCommand ? 1 : 0) === 1 ? "result" : "results"}
          </span>
        </div>
      </div>
      {tip.tooltipNode}
      {menu !== null && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label={`Copy actions for ${paletteItemName(menu.item)}`}
          triggerRef={menuTriggerRef}
          onClose={closeMenu}
          items={[
            ...(menu.item.kind === "remote-advertised"
              ? [
                  {
                    type: "item" as const,
                    label: "Fetch and watch branch",
                    disabled: fetchingAdvertised !== null,
                    onSelect: () => void fetchAdvertisedBranch(menu.item as Extract<PaletteItem, { kind: "remote-advertised" }>, true)
                  },
                  { type: "sep" as const }
                ]
              : []),
            ...paletteCopyActions(menu.item).map((action) => ({
              type: "item" as const,
              label: action.label,
              onSelect: () => void copy(menu.item, action)
            }))
          ]}
        />
      )}
    </div>
  );
}
