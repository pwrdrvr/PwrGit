import { useEffect, useMemo, useRef, useState } from "react";
import { SUGGESTED_ROOTS, type NewRootChoice } from "@pwrgit/shared";
import { tildeFor, useSuggestedRoots } from "../onboarding/NewRootPicker";
import { NoFolderDestination, useNoFolderDestination } from "./NoFolderDestination";
import {
  forgeCapabilities,
  forgeLabel,
  searchableForgeInstances,
  isForgeKind,
  type CloneDestination,
  type CloneProgress,
  type CloneProtocol,
  type CloneRepository,
  type ClonedRepo,
  type ForgeHost,
  type ForgeKind,
  type ForgeOwner,
  type ForkPreflight,
  type ForkProgress,
  type Profile,
  type Repo
} from "@pwrgit/shared";
import { dispatch, subscribe } from "../../lib/pwrgit";
import {
  clampedTooltip,
  hoverTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import { joinDisplayPath } from "../../lib/platform";
import {
  cloneDestinationLabel,
  cloneDestinationSelectionIndex,
  cloneSearchInstances,
  defaultHostname,
  exactRepository,
  filterCloneDestinations,
  localRepositoryPath,
  moveCloneSelection,
  rankCloneRepositories,
  skippedInstancesLine,
  sshHostCardStance,
  sshHostVerificationCommand,
  type SshHostCardStance,
  unverifiedCloneRepository
} from "./clone-dialog";
import {
  cliProtocolLabel,
  defaultForkTarget,
  defaultUpstream,
  forkAction,
  forkTargets,
  FORK_PROGRESS_LABELS,
  ownerKindLabel,
  sourceEmptyMessage,
  statusFor,
  forgeCanAnswerDialog
} from "./fork-dialog";
import {
  canPushOriginal,
  cloneForkTarget,
  cloneFromDefault,
  cloneLineageSource,
  cloneUpstream,
  cloneUpstreamChoiceDetail,
  cloneUpstreamChoices,
  forkCardDetail,
  forkCardPill,
  forkCardState,
  forkOriginRepository,
  offersCloneFrom,
  originalCardDetail,
  type CloneFrom,
  type ForkCardState,
  viewerForkIn
} from "./clone-from";
import {
  cloneSourceMenuItems,
  cloneSourceOpenLabel,
  cloneSourceWebUrl,
  viewerForkChip
} from "./clone-source-row";
import { ContextMenu, type MenuItem } from "../shell/ContextMenu";
import { copyText } from "../../lib/copyText";
import { ExternalGlyph } from "../../lib/ExternalGlyph";
import { useForgeHostMap } from "../../lib/useForgeHostMap";
import { useModal } from "../../lib/useModal";
import { cloneSearchKey, FORGE_UNASKED_CODES, useCloneCatalog, useCloneSearch } from "./useCloneSearch";
import { autoPickCloneSource } from "./clone-auto-pick";
import { SshHostTrustCard, sshPrimaryAction, useSshHostTrust } from "./SshHostTrustPanel";
import { RepoIdentityChips } from "./RepoIdentityMarks";
import { CloseGlyph } from "../../lib/CloseGlyph";
import { prefersReducedMotion } from "../../lib/reducedMotion";
import { cloneHistoryChoice, INITIAL_CLONE_HISTORY } from "./clone-history";
import { CloneHistoryRow } from "./CloneHistoryRow";
import { CloneScopeSelect } from "./CloneScopeSelect";

const PROTOCOL_IDS = ["ssh", "https", "cli"] as const;

function CloneIcon() {
  return (
    <svg
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M5 21h14" />
    </svg>
  );
}

function destinationMeta(destination: CloneDestination): string {
  if (destination.lastUsedAt !== undefined) return "recent";
  if (destination.relativePath === "") return "registered root";
  return `${destination.repoCount} ${
    destination.repoCount === 1 ? "repo" : "repos"
  }`;
}

function checkoutPath(
  destination: CloneDestination,
  repository: CloneRepository
): string {
  return joinDisplayPath(destination.path, repository.name);
}

function protocolLabel(protocol: CloneProtocol, host: ForgeHost | null): string {
  if (protocol === "ssh") return "SSH";
  if (protocol === "https") return "HTTPS";
  return host === null ? "Forge CLI" : cliProtocolLabel(host).label;
}

function protocolDetail(
  protocol: CloneProtocol,
  repository: CloneRepository | null,
  host: ForgeHost | null,
  hostname?: string
): string {
  if (repository === null) {
    if (host === null) {
      if (protocol === "cli") return "Repository’s forge CLI";
      return protocol === "ssh" ? "SSH clone URL" : "HTTPS clone URL";
    }
    if (protocol === "ssh") return `git@${hostname ?? defaultHostname(host)}`;
    if (protocol === "https") return `https://${hostname ?? defaultHostname(host)}`;
    return cliProtocolLabel(host).detail("owner/name");
  }
  if (protocol === "ssh") return repository.sshUrl;
  if (protocol === "https") return repository.httpsUrl;
  return cliProtocolLabel(repository.host).detail(repository.nameWithOwner);
}

const CLONE_PROGRESS_LABELS: Record<CloneProgress["phase"], string> = {
  starting: "Preparing clone",
  counting: "Counting objects",
  compressing: "Compressing objects",
  receiving: "Receiving objects",
  resolving: "Resolving deltas",
  checking_out: "Checking out files",
  adding_upstream: "Adding upstream remote",
  indexing: "Adding repository to PwrGit"
};

/** One forge instance's accounts, as a cache key. The lookup the typing
 *  starts and the one the pick needs must spell it identically, or the pick
 *  asks again and its answer lands after the pick. */
function ownersInstanceKey(host: ForgeKind, hostname: string | null): string {
  return `${host}|${hostname ?? ""}`;
}

/** One forge repository, as a string an effect can be keyed on. */
function forgeRepoKey(repository: CloneRepository): string {
  return `${repository.host}|${repository.hostname}|${repository.nameWithOwner}`;
}

/** One row of the source list, as the identity the highlight follows. */
function sourceRowKey(row: CloneRepository): string {
  return row.localPath ?? forgeRepoKey(row).toLowerCase();
}

function rankAndDedupeCloneRows(
  repositories: CloneRepository[],
  query: string
): { rows: CloneRepository[]; keys: ReadonlySet<string> } {
  const ranked = rankCloneRepositories(repositories, query);
  const keys = new Set<string>();
  const rows: CloneRepository[] = [];
  for (const row of ranked) {
    const key = sourceRowKey(row);
    if (keys.has(key)) continue;
    keys.add(key);
    rows.push(row);
  }
  return { rows, keys };
}

function prependLeadingCloneRows(
  ranked: { rows: CloneRepository[]; keys: ReadonlySet<string> },
  ...candidates: (CloneRepository | null)[]
): CloneRepository[] {
  const leading: CloneRepository[] = [];
  const seen = new Set<string>();
  for (const row of candidates) {
    if (row === null) continue;
    const key = sourceRowKey(row);
    if (ranked.keys.has(key) || seen.has(key)) continue;
    seen.add(key);
    leading.push(row);
  }
  return leading.length > 0 ? [...leading, ...ranked.rows] : ranked.rows;
}

function CloneFromSection({
  selectedRepository,
  forking,
  busy,
  tip,
  originalCanPush,
  forkCard,
  forkPreflight,
  forkTarget,
  forkTargetList,
  forkUpstream,
  defaultBranchOnly,
  setDefaultBranchOnly,
  onSelectTarget,
  onSelectFrom
}: {
  selectedRepository: CloneRepository;
  forking: boolean;
  busy: boolean;
  tip: ReturnType<typeof useViewportTooltip>;
  originalCanPush: boolean | undefined;
  forkCard: ForkCardState;
  forkPreflight: ForkPreflight | null;
  forkTarget: ForgeOwner | null;
  forkTargetList: ForgeOwner[] | null;
  forkUpstream: string | null;
  defaultBranchOnly: boolean | undefined;
  setDefaultBranchOnly: (checked: boolean) => void;
  onSelectTarget: (owner: ForgeOwner) => void;
  onSelectFrom: (choice: CloneFrom) => void;
}) {
  const pill = forkCardPill(forkCard, selectedRepository.host);
  return (
    <section className="clone-section">
      <div className="clone-label clone-from__label">
        <span id="clone-from-label">Clone from</span>
        <span className="clone-label__hint" id="clone-from-hint">
          {forking && forkPreflight && !forkPreflight.existing && defaultBranchOnly !== undefined ? (
            <label>
              <input
                type="checkbox"
                checked={defaultBranchOnly}
                disabled={busy}
                onChange={(event) => setDefaultBranchOnly(event.target.checked)}
              /> Copy the default branch only
            </label>
          ) : "origin is the one you pick"}
        </span>
        {/* Only where there is a choice to make, and only once it is
            the fork being cloned. Renaming stays in Fork…, where the
            name field and its collision check live. It sits on the
            label's line, which it fits, and keeps its place hidden
            while the original is chosen: preflight can switch the
            default to an existing fork ~1s after the pick, and a row
            appearing under the cards then moved everything below. */}
        {forkTargetList !== null && forkTargetList.length > 1 && (
          <span
            className={`clone-from__into${forking ? "" : " is-held"}`}
            aria-hidden={forking ? undefined : true}
            inert={!forking}
          >
            {/* A select, not a pill per account: an account in a dozen
                organizations drew a line of pills ~1,000px wide, and
                while held it was invisible but still scrolled the
                dialog sideways. */}
            <label htmlFor="clone-fork-into">Fork into</label>
            <select
              id="clone-fork-into"
              className="clone-from__select"
              disabled={busy}
              value={forkTarget?.login ?? ""}
              {...hoverTooltip(
                tip,
                forkTarget === null ? "" : ownerKindLabel(forkTarget)
              )}
              onChange={(event) => {
                const owner = forkTargetList.find(
                  (candidate) => candidate.login === event.target.value
                );
                if (owner !== undefined) onSelectTarget(owner);
              }}
            >
              {forkTargetList.map((owner) => (
                <option key={owner.login} value={owner.login}>
                  {viewerForkIn(selectedRepository.viewerForks, owner.login) === null
                    ? owner.login
                    : `${owner.login} · has fork`}
                </option>
              ))}
            </select>
          </span>
        )}
      </div>
      {/* Two cards that show both answers, the way the protocol cards
          below do — never one toggle that swaps its own label. */}
      <div
        className="clone-from"
        role="group"
        aria-labelledby="clone-from-label clone-from-hint"
      >
        <button
          type="button"
          className={`clone-from__card${forking ? "" : " is-active"}`}
          aria-pressed={!forking}
          disabled={busy}
          onClick={() => onSelectFrom("original")}
        >
          <span className="clone-from__top">
            <span className="clone-from__radio" aria-hidden="true" />
            <strong>The original</strong>
            {originalCanPush === false && (
              <span className="clone-chip clone-chip--nopush">read-only</span>
            )}
            {originalCanPush === true && (
              <span className="clone-chip clone-chip--muted">can push</span>
            )}
          </span>
          <code className="clone-from__slug">
            {selectedRepository.nameWithOwner}
          </code>
          <small>{originalCardDetail(originalCanPush)}</small>
        </button>
        <button
          type="button"
          className={`clone-from__card${forking ? " is-active" : ""}`}
          aria-pressed={forking}
          disabled={busy || forkCard.kind === "unavailable"}
          onClick={() => onSelectFrom("fork")}
        >
          <span className="clone-from__top">
            <span className="clone-from__radio" aria-hidden="true" />
            <strong>Your fork</strong>
            <span
              className={
                pill.tone === "accent"
                  ? "clone-chip"
                  : `clone-chip clone-chip--${pill.tone}`
              }
            >
              {pill.label}
            </span>
          </span>
          <code className="clone-from__slug">
            {forkPreflight?.target.nameWithOwner ??
              `${forkTarget?.login ?? "you"}/${selectedRepository.name}`}
          </code>
          <small>
            {forkCardDetail(forkCard, selectedRepository.host, forkUpstream)}
          </small>
        </button>
      </div>
    </section>
  );
}

function KeepUpstreamOption({
  keepUpstream, setKeepUpstream, upstreamPending, upstreamChoices, busy
}: {
  keepUpstream: boolean;
  setKeepUpstream: (checked: boolean) => void;
  upstreamPending: boolean;
  upstreamChoices: { nameWithOwner: string }[];
  busy: boolean;
}) {
  return (
    <label className={`fork-option${keepUpstream ? " is-on" : ""}`}>
      <input
        type="checkbox"
        checked={keepUpstream}
        disabled={busy}
        onChange={(event) => setKeepUpstream(event.target.checked)}
      />
      <span>
        <strong>
          Add <code>upstream</code>
          {upstreamPending ? (
            <>
              {" → "}
              {/* Same element and line box as the slug it
                  stands in for, so the answer changes words,
                  not the row's height. */}
              <code className="fork-option__target is-pending">
                checking…
              </code>
            </>
          ) : upstreamChoices.length === 1 && (
            <>
              {" → "}
              <code className="fork-option__target">
                {upstreamChoices[0]!.nameWithOwner}
              </code>
            </>
          )}
        </strong>
        <small>
          {upstreamPending || upstreamChoices.length === 1
            ? "The repository this one was forked from. "
            : ""}
          Fetch and rebase on it without leaving PwrGit.{" "}
          <code>origin</code> stays your fork.
        </small>
      </span>
    </label>
  );
}

export function CloneRepoDialog({
  profile,
  onCloned,
  onReveal,
  onClose
}: {
  profile: Profile;
  onCloned: (repo: Repo) => void;
  /** Your fork is already checked out: the answer is that checkout, not a
   *  second clone of it. Same contract as `ForkRepoDialog`'s. */
  onReveal: (path: string) => void;
  onClose: () => void;
}) {
  // Card 5a: with no repository folder yet, the destination step offers to
  // create one; main creates and adds it only when the operation starts.
  // Decided at open: the folder joins the profile while the clone runs, and
  // the step must not turn into the destination list under the user.
  const [noFolder] = useState(() => profile.roots.length === 0);
  const [newRoot, setNewRoot] = useState<NewRootChoice>({
    kind: "suggested",
    name: SUGGESTED_ROOTS[0]
  });
  const suggestedRoots = useSuggestedRoots(noFolder);
  const tilde = useMemo(() => tildeFor(suggestedRoots), [suggestedRoots]);
  const noFolderDestination = useNoFolderDestination(newRoot, suggestedRoots);
  const tip = useViewportTooltip();
  /** The card for one destination row. Named so the row's own `onMouseEnter`
   *  can call it rather than overwrite it — see the call site. */
  const destinationTip = (destination: CloneDestination) =>
    hoverTooltip(tip, destination.path);
  const { catalog, catalogError } = useCloneCatalog(profile.id);
  const [destinations, setDestinations] = useState<CloneDestination[]>([]);
  const [destinationsLoading, setDestinationsLoading] = useState(true);
  const [destinationsError, setDestinationsError] = useState<string | null>(
    null
  );
  const [sourceQuery, setSourceQuery] = useState("");
  const [selectedRepository, setSelectedRepository] =
    useState<CloneRepository | null>(null);
  const [pickedBy, setPickedBy] = useState<"auto" | "user" | null>(null);
  const [checkedAnswer, setCheckedAnswer] = useState<{
    target: string;
    repository: CloneRepository | null;
    error: string | null;
    /** The failure's code, so a 404 can offer the forge's sign-in. */
    errorCode?: string;
  } | null>(null);
  /** Exact-check answer for what is typed in the box, kept independent of any
   *  follow-up check triggered by stepping across `selectedRepository` rows. */
  const [inputCheckedAnswer, setInputCheckedAnswer] = useState<{
    target: string;
    repository: CloneRepository | null;
  } | null>(null);
  /** The row the user steered the highlight to (arrows, hover, a pick), by
   *  identity rather than index: rows are held while the next answer comes
   *  and are reordered or dropped when it does, and an index then pointed at
   *  a different repository, or at none while Enter still picked the top one.
   *  Null follows the top row. */
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  /** Row steered by ArrowUp / ArrowDown since the last edit. Hover never sets
   *  this, so a pointer resting over the list cannot hijack an automatic pick. */
  const [arrowedKey, setArrowedKey] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [protocol, setProtocol] = useState<CloneProtocol>("ssh");
  const selectedProtocol = protocol;
  /** "Recent history only": off is a full clone, the default. */
  const [historyState, setHistoryState] = useState(INITIAL_CLONE_HISTORY);
  const [scopeHostname, setScopeHostname] = useState<string | null>(null);
  const instances = useMemo(() => searchableForgeInstances(catalog?.forges ?? []), [catalog]);
  /** Every instance a CLI knows, searched or not, for the box to list before
   *  anything is typed. */
  const inventory = useMemo(() => cloneSearchInstances(catalog?.forges ?? []), [catalog]);
  const scope = scopeHostname === null && instances.length === 1
    ? instances[0]
    : instances.find((instance) => instance.hostname === scopeHostname);
  const scopeUnavailable = scopeHostname !== null && scope === undefined;
  const host = scope?.host ?? instances[0]?.host ?? inventory[0]?.host ?? "github";
  const [destinationQuery, setDestinationQuery] = useState("");
  const [selectedDestination, setSelectedDestination] =
    useState<CloneDestination | null>(null);
  const [destinationSelectionPath, setDestinationSelectionPath] = useState<
    string | null
  >(null);
  const [busy, setBusy] = useState(false);
  /** Cloned, but the fork's original could not be added as a remote. The
   *  checkout exists, so the button shows it instead of offering a retry
   *  that would fail on the folder it just made. */
  const [clonedRepo, setClonedRepo] = useState<ClonedRepo | null>(null);
  const [canceling, setCanceling] = useState(false);
  // Typed as the fork's progress, which is a superset: when "Clone from" is
  // your fork the same panel follows `repo:fork`, whose phases include every
  // clone phase plus the forge-side ones in front.
  const [cloneProgress, setCloneProgress] = useState<ForkProgress | null>(null);
  /** Which command the running operation is — the progress labels, the
   *  busy button and Cancel all depend on it. */
  const [operation, setOperation] = useState<"clone" | "fork">("clone");
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [hostVerificationCommand, setHostVerificationCommand] = useState<string | null>(null);
  /** How the SSH card opens before anything is checked: calm with a green
   *  check for a first connection to github.com or gitlab.com, red only for
   *  a key that changed. Fixed at the failure, from the URL that failed. */
  const [sshStance, setSshStance] = useState<SshHostCardStance | null>(null);
  /** Counts SSH host-key failures, so a retry that fails again checks the
   *  server again instead of showing the answer to the previous attempt. */
  const [sshAttempt, setSshAttempt] = useState(0);
  const activeCloneIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const sourceInputRef = useRef<HTMLInputElement>(null);
  const destinationInputRef = useRef<HTMLInputElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const submitErrorRef = useRef<HTMLDivElement>(null);

  // The failure card is the body's last child, and the button that failed is
  // in the footer. With the destination list open, the card landed below the
  // fold and the dialog looked as if nothing had happened. Every submit clears
  // the message first, so each failure is a fresh non-null value here, and a
  // retry that fails again scrolls again. Focus stays on the button; the
  // card's `role="alert"` already announces it.
  useEffect(() => {
    if (submitError === null) return;
    const card = submitErrorRef.current;
    // Guarded as `FileInsightsPane` guards it: jsdom elements carry no
    // scrollIntoView.
    if (typeof card?.scrollIntoView !== "function") return;
    card.scrollIntoView({
      block: "nearest",
      behavior: prefersReducedMotion() ? "auto" : "smooth"
    });
  }, [submitError]);

  // Escape, the focus trap, and handing focus back to whatever opened this —
  // the contract ForkCheckoutDialog already had. It refuses while a clone is
  // running, the same answer the disabled Close button gives. Without it Tab
  // walked off the footer into the window behind the dialog (SC 2.4.3), and
  // Escape worked only from the two search fields, each of which called
  // onClose itself.
  const modalRef = useModal<HTMLDivElement>({
    onClose: () => {
      if (!busy) onClose();
    },
    initialFocusRef: sourceInputRef
  });

  useEffect(
    () =>
      subscribe("repo:cloneProgress", (event) => {
        if (
          event.profileId === profile.id &&
          event.operationId === activeCloneIdRef.current
        ) {
          setCloneProgress(event.progress);
        }
      }),
    [profile.id]
  );
  useEffect(
    () =>
      subscribe("repo:forkProgress", (event) => {
        if (
          event.profileId === profile.id &&
          event.operationId === activeCloneIdRef.current
        ) {
          setCloneProgress(event.progress);
        }
      }),
    [profile.id]
  );

  useEffect(() => {
    let active = true;
    let expansionFrame: number | null = null;
    setDestinations([]);
    setDestinationsLoading(true);
    setDestinationsError(null);

    const loadExpanded = (): void => {
      void dispatch("repo:cloneDestinations", {
        profileId: profile.id,
        includeNested: true
      }).then((result) => {
        if (!active) return;
        setDestinationsLoading(false);
        if (result.ok) {
          setDestinations(result.value);
          setDestinationsError(null);
        } else {
          setDestinationsError(result.error.message);
        }
      });
    };

    void dispatch("repo:cloneDestinations", {
      profileId: profile.id,
      includeNested: false
    }).then((result) => {
      if (!active) return;
      if (result.ok) setDestinations(result.value);
      else setDestinationsError(result.error.message);

      // Let the priority results paint before the broader prefix scan begins.
      expansionFrame = window.requestAnimationFrame(loadExpanded);
    });

    return () => {
      active = false;
      if (expansionFrame !== null) {
        window.cancelAnimationFrame(expansionFrame);
      }
    };
  }, [profile.id]);

  // Which forge runs at a pasted URL's host. Only main knows — the list is
  // what `gh`/`glab` are signed in to plus what the user added in Settings —
  // so without it a self-managed instance reads as `other` and the dialog
  // falls back to SSH/HTTPS instead of asking its CLI.
  const forgeHosts = useForgeHostMap();
  // Only a URL or CLI command can name its own forge. A bare slug in All
  // forges has no single instance to confirm until the user picks a row.
  const explicitRepo = useMemo(() => exactRepository(sourceQuery, null, forgeHosts), [sourceQuery, forgeHosts]);
  const inputExactRepo = useMemo(() => {
    if (explicitRepo !== null) return explicitRepo;
    if (
      catalog === null ||
      scopeUnavailable ||
      (scope === undefined && (instances.length > 1 || inventory.length > 1)) ||
      (profile.forgeHosts !== undefined && inventory.length === 0)
    ) return null;
    return exactRepository(sourceQuery, host, forgeHosts, scope?.hostname ?? inventory[0]?.hostname);
  }, [sourceQuery, host, forgeHosts, explicitRepo, catalog, instances, inventory, profile.forgeHosts, scope, scopeUnavailable]);
  const exactRepo = useMemo(() => {
    if (selectedRepository !== null && pickedBy === "user" && selectedRepository.localPath === undefined) {
      return selectedRepository;
    }
    return inputExactRepo;
  }, [selectedRepository, pickedBy, inputExactRepo]);
  // Key the debounced check on the instance and slug it will actually read.
  const exactNameWithOwner = exactRepo?.nameWithOwner ?? null;
  const exactHostname = exactRepo?.hostname ?? null;
  const exactHost = exactRepo?.host ?? null;
  const localSourcePath = useMemo(
    () => localRepositoryPath(sourceQuery),
    [sourceQuery]
  );
  const checkTarget =
    localSourcePath !== null
      ? `local|${localSourcePath}`
      : exactNameWithOwner !== null
        ? `forge|${exactHost}|${exactHostname ?? ""}|${exactNameWithOwner}`
        : null;
  const inputCheckTarget =
    localSourcePath !== null
      ? `local|${localSourcePath}`
      : inputExactRepo !== null
        ? `forge|${inputExactRepo.host}|${inputExactRepo.hostname}|${inputExactRepo.nameWithOwner}`
        : null;
  const inputCheckedRepository =
    inputCheckTarget !== null && inputCheckedAnswer?.target === inputCheckTarget
      ? inputCheckedAnswer.repository
      : null;
  const checkedRepository =
    checkTarget !== null && checkedAnswer?.target === checkTarget
      ? checkedAnswer.repository
      : null;
  const checkError =
    checkTarget !== null && checkedAnswer?.target === checkTarget
      ? checkedAnswer.error
      : null;
  /** The product whose sign-in a "no repository your account can see" answer
   *  points at. A 404 is also what a private repository answers to an account
   *  that cannot see it, so the answer offers Settings → Forges, where
   *  sign-in is shown and fixed. Main's sentence stays as it is: MCP clients
   *  read it too, and for them `gh auth status` is the right advice. */
  const notFoundKind =
    checkError !== null &&
    checkedAnswer?.errorCode === "repository_not_found" &&
    exactHost !== null &&
    isForgeKind(exactHost)
      ? exactHost
      : null;
  useEffect(() => {
    setInputCheckedAnswer(null);
  }, [inputCheckTarget]);

  const localSelected = selectedRepository?.localPath !== undefined;
  const activeHost = localSelected ? host : (selectedRepository?.host ?? exactHost ?? host);
  // The instance the CLI would actually be pointed at. Asking about the SaaS
  // host instead greyed out `gh repo clone` for a user signed in only to their
  // company's Enterprise instance — the exact case the hostname plumbing
  // exists to serve.
  const activeHostname = localSelected
    ? undefined
    : (selectedRepository?.hostname ??
      exactHostname ?? scope?.hostname ??
      (activeHost === "other" ? undefined : defaultHostname(activeHost)));
  const forgeStatus = statusFor(catalog?.forges ?? [], activeHost);
  const protocolHost =
    scope === undefined && instances.length > 1 && selectedRepository === null && exactRepo === null
      ? null
      : activeHost;
  const cliDisabled =
    protocolHost !== null && catalog !== null && !forgeCanAnswerDialog(forgeStatus, activeHostname);

  // ── Clone from: the original, or your fork ──────────────────────────────
  // Asked only once a forge repository is picked, never per keystroke: the
  // accounts a fork could land in (one forge call per instance), then one
  // `repo:forkPreflight` for the default account. Drawn in
  // design/Fork While Cloning - UX Review.dc.html, turns 2a and 3.
  const forgeSource =
    selectedRepository !== null &&
    selectedRepository.localPath === undefined &&
    isForgeKind(selectedRepository.host)
      ? selectedRepository
      : null;
  const forkOwnersHost: ForgeKind | null =
    forgeSource !== null && isForgeKind(forgeSource.host) ? forgeSource.host : null;
  const forkOwnersHostname = forgeSource?.hostname ?? null;
  /** Accounts per forge instance, kept for the dialog's life. Editing the
   *  query deselects the source, and keying a fetch on the selection spent a
   *  fresh `gh` lookup on every re-pick of a repository on the same host. */
  const [ownersByInstance, setOwnersByInstance] = useState<
    Record<string, ForgeOwner[] | "failed">
  >({});
  const ownersKey =
    forkOwnersHost === null ? null : ownersInstanceKey(forkOwnersHost, forkOwnersHostname);
  const ownersAnswer = ownersKey === null ? undefined : ownersByInstance[ownersKey];
  /** Null while loading — the pair waits for it, so it is drawn once rather
   *  than appearing and then vanishing for a repository the user owns. */
  const forkOwners: ForgeOwner[] | null =
    ownersAnswer === undefined ? null : ownersAnswer === "failed" ? [] : ownersAnswer;
  /** The account the user chose for THIS source: another source may hold a
   *  fork elsewhere, and a pick made for the last one must not hide it. */
  const [forkTargetPick, setForkTargetPick] = useState<{ source: string | null; owner: ForgeOwner } | null>(null);
  const [forkPreflight, setForkPreflight] = useState<ForkPreflight | null>(null);
  const [forkCheckError, setForkCheckError] = useState<string | null>(null);
  /** The user's own choice; null follows `cloneFromDefault`. */
  const [cloneFromPick, setCloneFromPick] = useState<CloneFrom | null>(null);

  // Keyed on strings, for the reason ForkRepoDialog's preflight is: the
  // source object is replaced by every pick, the slug it names is not.
  const forkSourceKey = forgeSource === null ? null : forgeRepoKey(forgeSource);
  const forkTargetList = useMemo(
    () => (forkOwners === null ? null : forkTargets(forkOwners, forgeSource)),
    [forkOwners, forgeSource]
  );
  const forkTarget =
    forkTargetList === null
      ? null
      : forkTargetPick !== null &&
          forkTargetPick.source === forkSourceKey &&
          forkTargetList.some((owner) => owner.login === forkTargetPick.owner.login)
        ? forkTargetPick.owner
        : cloneForkTarget(forkTargetList, forgeSource?.viewerForks, defaultForkTarget);
  // A failed lookup leaves nothing to fork into AND nothing to tell whether
  // the repository is the user's own, so the pair would only ever offer a
  // dead card — on their own repositories too. It stays away instead.
  const offerPair =
    ownersAnswer !== "failed" &&
    offersCloneFrom({
      source: forgeSource,
      owners: forkOwners,
      preflight: forkPreflight
    });

  const userPicked = pickedBy === "user";
  const forkTargetLogin = forkTarget?.login ?? null;
  // The fork's own name when the search found one in this account: a fork
  // renamed on the forge is not at `account/<source name>`, and asking about
  // that name would offer to create a second one.
  const forkTargetName =
    forkTargetLogin === null ? null : (viewerForkIn(forgeSource?.viewerForks, forkTargetLogin)?.name ?? null);
  const forkOwnersLoaded = forkOwners !== null;
  const preflightKey =
    forgeSource === null || !forkOwnersLoaded || forkTargetLogin === null
      ? null
      : `${forkSourceKey}|${forkTargetLogin}|${forkTargetName ?? ""}`;
  const preflightDispatchedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    preflightDispatchedKeyRef.current = null;
    setForkPreflight(null);
    setForkCheckError(null);
  }, [preflightKey, profile.id]);
  useEffect(() => {
    if (
      preflightKey === null ||
      forgeSource === null ||
      forkTargetLogin === null ||
      preflightDispatchedKeyRef.current === preflightKey
    ) {
      return undefined;
    }
    const key = preflightKey;
    const timeout = window.setTimeout(() => {
      preflightDispatchedKeyRef.current = key;
      void dispatch("repo:forkPreflight", {
        profileId: profile.id,
        source: forgeSource.nameWithOwner,
        host: forgeSource.host,
        hostname: forgeSource.hostname,
        targetOwner: forkTargetLogin,
        ...(forkTargetName === null ? {} : { targetName: forkTargetName })
      }).then((result) => {
        if (!mountedRef.current || preflightDispatchedKeyRef.current !== key) return;
        if (result.ok) setForkPreflight(result.value);
        else setForkCheckError(result.error.message);
      });
    }, userPicked ? 0 : 300);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [preflightKey, userPicked, profile.id]);

  const forkCard = forkCardState({
    preflight: forkPreflight,
    checkError: forkCheckError,
    targets: forkTargetList,
    cliLabel: cliProtocolLabel(forgeSource?.host ?? host).label
  });
  const originalCanPush =
    selectedRepository === null
      ? undefined
      : canPushOriginal(selectedRepository, forkPreflight);
  // An explicit pick is honoured even when the fork turns out to be
  // unavailable: the card says why and the button stays disabled, rather than
  // quietly relabelling itself to clone the original the user just declined.
  const cloneFrom: CloneFrom = !offerPair
    ? "original"
    : (cloneFromPick ??
      (forkCard.kind === "unavailable"
        ? "original"
        : cloneFromDefault(originalCanPush, forkCard)));
  const [defaultBranchOnly, setDefaultBranchOnly] = useState(true);
  const offerScope = selectedRepository !== null && isForgeKind(selectedRepository.host) &&
    forgeCapabilities(selectedRepository.host).forkDefaultBranchOnly;
  const forking = cloneFrom === "fork";
  const history = cloneHistoryChoice(historyState, {
    forking,
    local: localSelected,
    protocol,
    host: activeHost
  });
  const forkStep = forkAction(forkPreflight);
  const forkUpstream = defaultUpstream(forkPreflight);

  // ── Upstream, when the picked repository is itself a fork ───────────────
  // Drawn in design/Upstream When Cloning a Fork - UX Review.dc.html, 2a and
  // 3. A search row carries no lineage. The exact-name check and preflight
  // both read the repository itself, and either answers; your own fork gets
  // no preflight when there is no other account to fork into, so it is read
  // once more for exactly that case — never per keystroke.
  const [lineageAnswer, setLineageAnswer] = useState<{
    key: string;
    repository: CloneRepository | null;
  } | null>(null);
  const lineageAnswered = lineageAnswer !== null && lineageAnswer.key === forkSourceKey;
  const pickNamesParent = forgeSource?.parent !== undefined;
  // A GitHub search row says whether it is a fork, not of what. That is
  // enough to draw the upstream row at the pick and fill in its target when
  // the lineage lands, instead of inserting the row ~1s later; and a row that
  // says it is not a fork needs no lookup at all.
  const pickSaysFork = pickNamesParent || forgeSource?.isFork === true;
  const pickSaysNotFork = !pickNamesParent && forgeSource?.isFork === false;
  // Preflight about the repository picked now, never one left from the last pick.
  const pickPreflight =
    forkPreflight !== null &&
    forgeSource !== null &&
    forgeRepoKey(forkPreflight.source).toLowerCase() === forgeRepoKey(forgeSource).toLowerCase()
      ? forkPreflight
      : null;
  const preflightWillAnswer =
    forkOwners === null ||
    (forkTargetLogin !== null && ownersAnswer !== "failed" && forkCheckError === null);
  const lineageDispatchedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    lineageDispatchedKeyRef.current = null;
  }, [forkSourceKey, profile.id]);
  useEffect(() => {
    if (
      forgeSource === null ||
      forkSourceKey === null ||
      pickNamesParent ||
      pickSaysNotFork ||
      lineageAnswered ||
      preflightWillAnswer ||
      lineageDispatchedKeyRef.current === forkSourceKey
    ) {
      return undefined;
    }
    const key = forkSourceKey;
    const timeout = window.setTimeout(() => {
      lineageDispatchedKeyRef.current = key;
      void dispatch("repo:checkCloneSource", {
        profileId: profile.id,
        nameWithOwner: forgeSource.nameWithOwner,
        host: forgeSource.host,
        hostname: forgeSource.hostname
      }).then((result) => {
        // A failure settles it too: the dialog stops waiting and adds nothing.
        if (!mountedRef.current || lineageDispatchedKeyRef.current !== key) return;
        setLineageAnswer({ key, repository: result.ok ? result.value : null });
      });
    }, userPicked ? 0 : 300);
    return () => {
      window.clearTimeout(timeout);
    };
  }, [forkSourceKey, pickNamesParent, pickSaysNotFork, lineageAnswered, preflightWillAnswer, userPicked, profile.id]);
  const [keepUpstream, setKeepUpstream] = useState(true);
  const [upstreamPick, setUpstreamPick] = useState<string | null>(null);
  const lineageSource = cloneLineageSource(
    forgeSource,
    pickPreflight,
    lineageAnswered ? lineageAnswer.repository : null
  );
  /** Whether the dialog knows if the pick is a fork. Clone waits for it, or a
   *  quick Enter would clone a fork without the upstream that defaults on. */
  const lineageKnown =
    forgeSource === null ||
    lineageSource !== null ||
    pickSaysNotFork ||
    lineageAnswered ||
    pickPreflight !== null;
  // The fork card adds the original itself, and a reveal clones nothing.
  const upstreamChoices = forking ? [] : cloneUpstreamChoices(lineageSource);
  /** A fork whose parent is not known yet: the row is drawn, waiting for its
   *  target, so the answer lands inside it instead of above Clone with. */
  const upstreamPending = !forking && pickSaysFork && !lineageKnown;
  const cloneUpstreamSlug = cloneUpstream(upstreamChoices, keepUpstream, upstreamPick);
  /** What `origin` will be: the picked repository, or the fork. Null while
   *  the fork's name is still being looked up. Every surface that names the
   *  new checkout reads this — the protocol cards, "Will create", and the
   *  SSH recovery card — so none of them describes the wrong repository. */
  const originRepository: CloneRepository | null = forking
    ? forkPreflight === null
      ? null
      : forkOriginRepository(forkPreflight)
    : selectedRepository;
  /** Your fork is already on disk: nothing is cloned, so the clone sections
   *  step aside and the button reveals it. */
  const revealing = forking && forkStep.kind === "reveal_existing";
  // Picking a source moves focus to the destination field, and the forge's
  // answer can then remove that field. Hand focus to the button that now does
  // the work rather than letting it fall to <body>.
  useEffect(() => {
    if (!revealing) return;
    const active = document.activeElement;
    if (active === null || active === document.body) submitRef.current?.focus();
  }, [revealing]);

  // Nothing is asked of the forge until the box settles — and never on open.
  // The catalog this replaced listed every known owner's repositories up
  // front, which is one CLI round trip per account before the first paint.
  const searchHost = scope?.host ?? "all";
  const searchInstanceSet = (scope === undefined ? instances : [scope])
    .map((i) => `${i.host}|${i.hostname}`)
    .join(",");
  const searchEnabled =
    !scopeUnavailable && instances.length > 0 && localSourcePath === null && explicitRepo === null;
  const currentSearchKey = cloneSearchKey({
    query: sourceQuery,
    host: searchHost,
    hostname: scope?.hostname,
    instanceSet: searchInstanceSet
  });
  const search = useCloneSearch({
    profileId: profile.id,
    query: sourceQuery,
    host: searchHost,
    hostname: scope?.hostname,
    // Always the instances this search asks, also while a pick holds the
    // list, so a row from an instance that signed out meanwhile is dropped.
    instanceSet: searchInstanceSet,
    enabled: searchEnabled,
    // Only a manual pick holds the list across its box rewrite; an automatic
    // pick keeps the typed query intact, so late discovery can still re-search.
    hold: pickedBy === "user",
    // Clone draws where you already forked each row, and ranks those first.
    viewerForks: true
  });
  const searchSettled =
    searchEnabled && !search.searching && search.answeredKey === currentSearchKey;

  useEffect(() => {
    setCheckedAnswer(null);
    if (checkTarget === null) {
      setChecking(false);
      return;
    }

    setChecking(true);
    let active = true;
    const target = checkTarget;
    const answersInput = target === inputCheckTarget;
    const timeout = window.setTimeout(() => {
      const checked =
        localSourcePath === null
          ? dispatch("repo:checkCloneSource", {
              profileId: profile.id,
              nameWithOwner: exactNameWithOwner!,
              // Non-null for the same reason `exactNameWithOwner` is: this
              // branch is only reached when `exactRepo` parsed.
              host: exactHost!,
              // The instance, not just the forge. Sending only the kind had
              // main answer from github.com/gitlab.com, so a self-managed
              // project was confirmed — and then cloned — as whatever repo
              // shares its slug on the SaaS instance.
              ...(exactHostname === null ? {} : { hostname: exactHostname }),
              // This row is drawn, so it says where you forked it.
              viewerForks: true
            })
          : dispatch("repo:checkLocalCloneSource", {
              profileId: profile.id,
              path: localSourcePath
            });
      void checked.then((result) => {
        if (!active) return;
        setChecking(false);
        if (result.ok) {
          setCheckedAnswer({ target, repository: result.value, error: null });
          if (answersInput) setInputCheckedAnswer({ target, repository: result.value });
          // The forge's own read of the repository: whether it is a fork is
          // answered, and the lineage lookup need not ask again.
          if (result.value.localPath === undefined) {
            setLineageAnswer({ key: forgeRepoKey(result.value), repository: result.value });
          }
        } else if (FORGE_UNASKED_CODES.has(result.error.code)) {
          // Built from the already-parsed `ExactRepository`, never re-parsed
          // from the query: `chooseRepository` rewrites `sourceQuery` to the
          // bare slug, and a slug has lost which instance it came from — a
          // re-parse would hand back clone URLs pointing at the SaaS host.
          const unverified = unverifiedCloneRepository(exactRepo);
          setCheckedAnswer({ target, repository: unverified, error: null });
          if (answersInput) setInputCheckedAnswer({ target, repository: unverified });
        } else {
          setCheckedAnswer({
            target,
            repository: null,
            error: result.error.message,
            errorCode: result.error.code
          });
          if (answersInput) setInputCheckedAnswer({ target, repository: null });
        }
      });
    }, 300);
    return () => {
      active = false;
      window.clearTimeout(timeout);
    };
    // Keyed on what the request actually carries. `sourceQuery` is
    // deliberately NOT a dependency: it changes for edits that resolve to the
    // same repository (a trailing space, a `.git` suffix) and again when
    // `chooseRepository` rewrites it, each costing a redundant CLI round trip.
    // `host` is NOT a dependency: it is only read through `exactHost`, which
    // already moves with it. Keeping it re-dispatched an identical
    // `repo:checkLocalCloneSource` and blanked a confirmed local row every
    // time the forge toggle moved.
  }, [checkTarget, exactNameWithOwner, exactHost, exactHostname, localSourcePath, profile.id]);

  const rankQuery = search.query || sourceQuery;
  const rankedSearch = useMemo(
    () => rankAndDedupeCloneRows(search.repositories, rankQuery),
    [search.repositories, rankQuery]
  );
  const sourceResults = useMemo(
    () => prependLeadingCloneRows(rankedSearch, inputCheckedRepository, selectedRepository, checkedRepository),
    [rankedSearch, inputCheckedRepository, checkedRepository, selectedRepository]
  );
  const steeredIndex = highlightKey === null
    ? -1
    : sourceResults.findIndex((row) => sourceRowKey(row) === highlightKey);
  const sourceSelection = Math.max(0, steeredIndex);
  /** The row Enter or Tab picks. A row left from an earlier query (held
   *  while this one is asked) is picked only when the user steered onto it:
   *  typing past an answer and pressing Enter used to clone whatever topped
   *  the previous one. The exact name and the current pick answer this query. */
  const keyboardPick = (): CloneRepository | undefined => {
    const row = sourceResults[sourceSelection];
    if (row === undefined) return undefined;
    const answersQuery = search.query === "" || search.query === sourceQuery.trim();
    return steeredIndex >= 0 || answersQuery || row === checkedRepository || row === selectedRepository
      ? row
      : undefined;
  };
  /** Slugs listed on more than one instance: their hostname is what tells
   *  the rows apart, so it is drawn louder there. */
  const ambiguousSlugs = useMemo(() => {
    const hosts = new Map<string, Set<string>>();
    for (const row of sourceResults) {
      if (row.localPath !== undefined) continue;
      const slug = row.nameWithOwner.toLowerCase();
      hosts.set(slug, (hosts.get(slug) ?? new Set()).add(row.hostname));
    }
    return new Set([...hosts].filter(([, set]) => set.size > 1).map(([slug]) => slug));
  }, [sourceResults]);

  // Asked once the box is asking that forge anything, not when a row is
  // picked. Whether the pick is yours decides whether the pair is drawn, and
  // an answer that landed after the pick pushed Clone with and Check out to
  // ~100px down under a user who had already moved on to them. Still one call
  // per instance for the dialog's life, and still never on open.
  //
  // Searching every instance names none, so the instance of the row the
  // keyboard or pointer is on stands in: it is the likeliest pick, and its
  // accounts then land before the pick rather than after it, where they
  // inserted the "Clone from" pair under a user already reading Clone with.
  const highlighted = selectedRepository === null ? sourceResults[sourceSelection] : undefined;
  const highlightedForge =
    highlighted !== undefined && highlighted.localPath === undefined && isForgeKind(highlighted.host)
      ? { host: highlighted.host, hostname: highlighted.hostname }
      : null;
  const queryHost: ForgeKind | null =
    localSourcePath !== null || sourceQuery.trim() === ""
      ? null
      : exactHost === null
        ? scope?.host ?? highlightedForge?.host ?? null
        : isForgeKind(exactHost)
          ? exactHost
          : null;
  const queryHostname =
    queryHost === null
      ? null
      : (exactHostname ?? scope?.hostname ?? highlightedForge?.hostname ?? defaultHostname(queryHost));
  const ownersTarget: { host: ForgeKind; hostname: string | null; key: string } | null =
    forkOwnersHost !== null && ownersKey !== null
      ? { host: forkOwnersHost, hostname: forkOwnersHostname, key: ownersKey }
      : queryHost !== null &&
          queryHostname !== null &&
          catalog !== null &&
          forgeCanAnswerDialog(statusFor(catalog.forges, queryHost), queryHostname)
        ? { host: queryHost, hostname: queryHostname, key: ownersInstanceKey(queryHost, queryHostname) }
        : null;
  const ownersTargetKnown =
    ownersTarget !== null && ownersByInstance[ownersTarget.key] !== undefined;
  // Keyed on the instance alone, so a lookup the typing started is the one
  // the pick waits for rather than a second call for the same answer. Only an
  // explicit user pick bypasses the 300ms debounce; arrow-stepping automatic
  // picks waits for navigation to settle.
  const ownersTargetPicked = userPicked && ownersTarget !== null && ownersTarget.key === ownersKey;
  /** Instances asked and not yet answered. An answer is stored under its own
   *  key, so editing the query away and back keeps it rather than asking the
   *  forge a second time and making the pick wait on that. */
  const ownersInFlight = useRef(new Set<string>());
  useEffect(() => {
    if (ownersTarget === null || ownersTargetKnown) return undefined;
    const { key, host: targetHost, hostname: targetHostname } = ownersTarget;
    if (ownersInFlight.current.has(key)) return undefined;
    const timeout = window.setTimeout(() => {
      ownersInFlight.current.add(key);
      void dispatch("repo:forkTargets", {
        host: targetHost,
        ...(targetHostname === null ? {} : { hostname: targetHostname })
      }).then((result) => {
        ownersInFlight.current.delete(key);
        setOwnersByInstance((current) => ({
          ...current,
          [key]: result.ok ? result.value : "failed"
        }));
      });
    }, ownersTargetPicked ? 0 : 300);
    return () => window.clearTimeout(timeout);
  }, [ownersTarget?.key, ownersTargetKnown, ownersTargetPicked]);


  const searchOwners = [...new Set((catalog?.owners ?? [])
    .filter((owner) => scope === undefined || owner.hostname === scope.hostname)
    .map((owner) => owner.login))];

  // One line for every reason the list is empty, so the states cannot
  // contradict each other. `checkError` wins over a bare "no matches": when
  // the box holds an exact slug, why THAT lookup failed is the useful answer.
  // "No repositories match" is not true of a search no instance answered.
  const searchFailure = search.error ?? (
    search.repositories.length === 0 &&
    search.skipped.length > 0 &&
    instances.every((i) => search.skipped.some((skip) => skip.hostname === i.hostname))
      ? "No forge instance could be searched."
      : null
  );
  const profileForgeEmpty =
    catalog !== null &&
    catalogError === null &&
    exactRepo === null &&
    localSourcePath === null &&
    inventory.length === 0 &&
    profile.forgeHosts !== undefined
      ? profile.forgeHosts.length === 0
        ? "No forges are enabled for this profile. Edit the profile to choose forges, or paste a clone URL."
        : "Selected forges for this profile are unavailable. Edit the profile or check Settings → Forges."
      : null;
  const emptyMessage =
    checkError ??
    (scopeUnavailable ? `${scopeHostname} is unavailable. Choose another forge to search.` : null) ??
    profileForgeEmpty ??
    sourceEmptyMessage({
      catalogLoaded: catalog !== null,
      catalogError,
      status: forgeStatus,
      hostname: exactHostname ?? scope?.hostname ?? instances[0]?.hostname ?? inventory[0]?.hostname,
      cliLabel: cliProtocolLabel(activeHost).label,
      query: sourceQuery,
      searching: search.searching,
      searchError: searchFailure,
      owners: searchOwners
    });

  /** What the results box says while it holds no row. The check in flight
   *  says so in the box itself: leaving the box empty drew a 10px sliver that
   *  then grew to the row or the error the forge sent back. */
  const slotMessage = checking
    ? `Checking ${exactNameWithOwner ?? localSourcePath ?? "repository"}…`
    : emptyMessage;
  /** Before anything is typed, the box says where a search will look: every
   *  instance a CLI knows, the ones "All" skips muted with the reason. */
  const showInventory =
    sourceQuery.trim() === "" &&
    sourceResults.length === 0 &&
    catalog !== null &&
    catalogError === null &&
    inventory.length > 0 &&
    !scopeUnavailable;
  /** Every instance the answered All search asked that failed. Without it a
   *  lapsed Enterprise sign-in beside github.com's rows read as "that
   *  repository does not exist". */
  const skippedLine =
    showInventory || (checking && selectedRepository === null)
      ? null
      : skippedInstancesLine(search.skipped);
  const scopeLead = instances.length === 0
    ? "No signed-in forge to search"
    : scope !== undefined && instances.length > 1
      ? `Searches ${scope.hostname} only`
      : instances.length === 1
        ? `Searches ${instances[0]!.hostname}`
        : `Searches ${instances.length} signed-in instances`;
  const allLabel = catalog === null
    ? "Checking forges…"
    : instances.length === 0
      ? "No signed-in forge"
      : instances.length === 1
        ? instances[0]!.hostname
        : `All signed-in (${instances.length})`;

  const destinationResults = useMemo(
    () => filterCloneDestinations(destinations, destinationQuery),
    [destinations, destinationQuery]
  );
  const destinationSelection = cloneDestinationSelectionIndex(
    destinationResults,
    destinationSelectionPath
  );

  useEffect(() => setDestinationSelectionPath(null), [destinationQuery]);

  /** One reset for the whole failure card. The SSH recovery affordances hang
   *  off `submitError`, so clearing the message alone would leave a stale
   *  terminal command and a stale verdict behind the next one. */
  const clearSubmitError = (): void => {
    setSubmitError(null);
    setHostVerificationCommand(null);
    setSshStance(null);
  };

  /** Make `repository` the selected source without rewriting the box or moving
   *  focus — used by automatic picks and arrow stepping through settled rows. */
  const selectRepository = (repository: CloneRepository, by: "auto" | "user"): void => {
    const same =
      selectedRepository !== null &&
      sourceRowKey(selectedRepository) === sourceRowKey(repository);
    setSelectedRepository(repository);
    setPickedBy(by);
    if (!same) {
      setCloneFromPick(null);
      setUpstreamPick(null);
    }
    clearSubmitError();
  };

  const chooseRepository = (repository: CloneRepository): void => {
    const key = sourceRowKey(repository);
    setHighlightKey(key);
    setArrowedKey(key);
    selectRepository(repository, "user");
    setSourceQuery(repository.localPath ?? repository.nameWithOwner);
    window.requestAnimationFrame(() => destinationInputRef.current?.focus());
  };

  // A result row's own menu: open it (or your fork of it) on the forge, or
  // copy it. Opening a page never picks the row.
  const [rowMenu, setRowMenu] = useState<
    { x: number; y: number; label: string; items: MenuItem[] } | null
  >(null);
  const rowMenuReturnRef = useRef<HTMLElement | null>(null);
  const openExternal = (url: string): void => {
    void dispatch("shell:openExternal", { url }).catch(() => {});
  };
  /** Settings → Forges, on one product's card: where a host is added and its
   *  sign-in shown. The dialog stays open behind it. */
  const openForgeSettings = (kind: ForgeKind): void => {
    void dispatch("settings:open", { page: "forges", sub: kind }).catch(() => {});
  };
  const openRowMenu = (
    repository: CloneRepository,
    x: number,
    y: number,
    row: HTMLElement
  ): void => {
    rowMenuReturnRef.current = row;
    setRowMenu({
      x,
      y,
      label: `Actions for ${repository.localPath ?? repository.nameWithOwner}`,
      items: cloneSourceMenuItems(repository, {
        open: openExternal,
        copy: (text) => { void copyText(text).catch(() => {}); }
      })
    });
  };

  // A settled search or exact-name / local-path check that found something
  // picks the row Enter would take, keeping the typed text and focus intact.
  // Passing null for `picked` while `pickedBy !== "user"` keeps ArrowUp /
  // ArrowDown stepping declarative and clears stale auto-picks whenever no
  // active search or input check backs them (sign-out, scope unavailable, or
  // late discovery), while never disturbing an active clone or manual pick.
  const inputCheckSettled =
    inputCheckTarget !== null && inputCheckedAnswer?.target === inputCheckTarget;
  const autoPick = autoPickCloneSource({
    query: sourceQuery,
    rows: sourceResults,
    arrowedKey,
    keyOf: sourceRowKey,
    searchEnabled,
    searchSettled,
    checkEnabled: inputCheckTarget !== null,
    checkSettled: inputCheckSettled,
    picked: userPicked ? selectedRepository : null
  });
  const autoPickKey = autoPick === null ? null : sourceRowKey(autoPick);
  const selectedKey = selectedRepository === null ? null : sourceRowKey(selectedRepository);
  useEffect(() => {
    if (busy || userPicked) return;
    if (autoPick === null) {
      if (pickedBy === "auto") {
        setSelectedRepository(null);
        setPickedBy(null);
      }
      return;
    }
    if (autoPickKey !== selectedKey) {
      selectRepository(autoPick, "auto");
    }
  }, [autoPickKey, selectedKey, pickedBy, userPicked, busy]);

  const activeDestination = noFolder
    ? noFolderDestination
    : selectedDestination ?? destinationResults[destinationSelection] ?? null;

  /** Starts the clone or fork. `protocol` overrides the selected one for a
   *  retry the SSH card asks for (HTTPS, the forge CLI), whose `setProtocol`
   *  has not rendered yet. */
  const submit = async (
    options: { destination?: CloneDestination | null; protocol?: CloneProtocol } = {}
  ): Promise<void> => {
    const destination = options.destination === undefined ? activeDestination : options.destination;
    const protocol = options.protocol ?? selectedProtocol;
    if (clonedRepo !== null) {
      onCloned(clonedRepo);
      return;
    }
    if (selectedRepository === null || busy) return;
    if (!forking && !lineageKnown) return;
    if (revealing && forkStep.kind === "reveal_existing") {
      onReveal(forkStep.path);
      return;
    }
    if (destination === null || originRepository === null) return;
    if (history.blocksSubmit) return;
    if (
      forking &&
      (forkPreflight === null || forkTarget === null || forkStep.kind === "blocked")
    ) {
      return;
    }
    const operationId = window.crypto.randomUUID();
    activeCloneIdRef.current = operationId;
    setOperation(forking ? "fork" : "clone");
    setBusy(true);
    setCanceling(false);
    setCloneProgress({ phase: "starting", percent: null });
    clearSubmitError();
    const result =
      forking && forkPreflight !== null && forkTarget !== null
        ? await dispatch("repo:fork", {
            operationId,
            profileId: profile.id,
            source: selectedRepository.nameWithOwner,
            host: selectedRepository.host,
            hostname: selectedRepository.hostname,
            targetOwner: forkTarget.login,
            targetOwnerKind: forkTarget.kind,
            // Whatever preflight answered about — the existing fork, or the
            // name the service will create — never re-derived here.
            targetName: forkPreflight.target.name,
            protocol,
            parentPath: destination.path,
            defaultBranchOnly: offerScope && !forkPreflight.existing && defaultBranchOnly,
            upstream: forkUpstream,
            ...(noFolder ? { newRoot } : {})
          })
        : await dispatch("repo:clone", {
            operationId,
            profileId: profile.id,
            nameWithOwner: selectedRepository.nameWithOwner,
            ...(selectedRepository.localPath === undefined
              ? {}
              : { sourcePath: selectedRepository.localPath }),
            protocol,
            parentPath: destination.path,
            host: selectedRepository.host,
            hostname: selectedRepository.hostname,
            ...(cloneUpstreamSlug === null ? {} : { upstream: cloneUpstreamSlug }),
            ...(noFolder ? { newRoot } : {}),
            ...(history.history === undefined ? {} : { history: history.history })
          });
    activeCloneIdRef.current = null;
    setBusy(false);
    setCanceling(false);
    // Only `repo:clone` answers with this; a fork's failure stays an error.
    const cloned: ClonedRepo | null = result.ok ? result.value : null;
    if (cloned?.upstreamFailure !== undefined) {
      // Cloned and indexed; only the remote is missing. Say so here, and
      // let the button take the user to the checkout rather than retry.
      setCloneProgress(null);
      setClonedRepo(cloned);
      setSubmitError(cloned.upstreamFailure);
    } else if (result.ok) onCloned(result.value);
    else {
      setCloneProgress(null);
      setSubmitError(result.error.message);
      const command = protocol === "ssh"
        ? sshHostVerificationCommand(result.error.message, originRepository.sshUrl)
        : null;
      setHostVerificationCommand(command);
      if (command !== null) setSshAttempt((value) => value + 1);
      setSshStance(command === null
        ? null
        : sshHostCardStance(
            result.error.message,
            originRepository.sshUrl,
            selectedRepository.host,
            selectedRepository.hostname
          ));
    }
  };

  // ── The SSH card ────────────────────────────────────────────────────────
  // Open after `Host key verification failed`: it checks the server's key at
  // once, and the footer button becomes whatever the answer allows (design:
  // design/SSH First Connection - UX Review.dc.html, 2c).
  const sshTarget =
    hostVerificationCommand !== null && selectedRepository !== null && isForgeKind(selectedRepository.host)
      ? { kind: selectedRepository.host, hostname: selectedRepository.hostname, attempt: sshAttempt }
      : null;
  const sshTrust = useSshHostTrust(sshTarget, () => { void submit(); });
  const sshAction = sshTarget === null ? null : sshPrimaryAction(sshTrust.state, forking ? "fork" : "clone");
  const cloneOverHttps = (): void => {
    setProtocol("https");
    void submit({ protocol: "https" });
  };
  const runSshFooterAction = (): void => {
    if (sshAction?.kind === "trust") sshTrust.trust();
    else if (sshAction?.kind === "https") cloneOverHttps();
  };
  const cloneWithCli = (): void => {
    setProtocol("cli");
    void submit({ protocol: "cli" });
  };
  // The card opens short ("checking") and grows when the answer lands, so the
  // reveal the failure did is redone for the answer; otherwise the verdict
  // and the other ways forward sit under the footer.
  const sshPhase = sshTarget === null ? null : sshTrust.state.phase;
  useEffect(() => {
    if (sshPhase === null || sshPhase === "checking") return;
    const card = submitErrorRef.current;
    if (typeof card?.scrollIntoView !== "function") return;
    card.scrollIntoView({ block: "nearest", behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }, [sshPhase, sshTrust.state.proposal?.id]);
  // When the answer lands, the footer button is the next step: put focus
  // there, unless the user has already moved it somewhere in the dialog.
  const sshReady = sshAction !== null && sshAction.kind !== "checking";
  useEffect(() => {
    if (!sshReady) return;
    const active = document.activeElement;
    if (active === null || active === document.body || active === submitRef.current) {
      submitRef.current?.focus({ preventScroll: true });
    }
  }, [sshReady, sshTrust.state.proposal?.id]);

  const cancel = async (): Promise<void> => {
    if (!busy) {
      onClose();
      return;
    }
    const operationId = activeCloneIdRef.current;
    if (operationId === null || canceling) return;
    setCanceling(true);
    if (operation === "fork") await dispatch("repo:cancelFork", { operationId });
    else await dispatch("repo:cancelClone", { operationId });
  };

  const progressLabel = (phase: ForkProgress["phase"]): string =>
    operation === "fork"
      ? FORK_PROGRESS_LABELS[phase]
      : CLONE_PROGRESS_LABELS[phase as CloneProgress["phase"]];
  const submitDisabled =
    clonedRepo === null &&
    (busy ||
      selectedRepository === null ||
      (revealing
        ? false
        : history.blocksSubmit ||
          activeDestination === null ||
          originRepository === null ||
          (!forking && !lineageKnown) ||
          (forking && (forkTarget === null || forkStep.kind === "blocked"))));
  const submitLabel = clonedRepo !== null
    ? "Show repository"
    : busy
    ? operation === "fork"
      ? `${FORK_PROGRESS_LABELS[cloneProgress?.phase ?? "starting"]}${
          typeof cloneProgress?.percent === "number"
            ? ` ${cloneProgress.percent}%`
            : ""
        }…`
      : typeof cloneProgress?.percent === "number"
        ? `Cloning ${cloneProgress.percent}%…`
        : "Cloning…"
    : forking
      ? forkStep.label
      : "Clone repository";

  return (
    // A click on the backdrop does nothing: this is a form, and closing it
    // throws away what was typed. A stray click past the panel's edge is
    // easy, so only Close, Cancel and Escape leave.
    <div className="overlay-backdrop clone-backdrop">
      <div
        ref={modalRef}
        tabIndex={-1}
        className="overlay-panel clone-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Clone a repository"
      >
        <div className="clone-dialog__title">
          <span className="clone-dialog__icon">
            <CloneIcon />
          </span>
          <span>
            <strong>Clone a repository</strong>
            <small className="clone-search-summary">
              {instances.length > 0
                ? `Search ${scopeHostname ?? scope?.hostname ?? instances.map((i) => i.hostname).join(" · ")}`
                : "Search for a repository or paste a clone URL"}
            </small>
          </span>
          <button
            type="button"
            className="clone-dialog__close"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
          >
            <CloseGlyph />
          </button>
        </div>

        <div className="clone-dialog__body">
          <section className="clone-section">
            <div className="clone-label clone-label--source">
              <label htmlFor="clone-source">Repository</label>
              {searchOwners.length > 0 && <span className="clone-label__hint">{searchOwners.join(" · ")}</span>}
              {/* Drawn from the first frame at one fixed size, whatever the
                  inventory holds: discovery that lands while the dialog is
                  open changes its options, never the field under it. It
                  appeared with the second instance and pushed the focused
                  search field down 12px. */}
              <CloneScopeSelect
                value={scopeHostname}
                disabled={busy}
                allLabel={allLabel}
                unavailable={scopeUnavailable}
                instances={instances}
                onScope={(hostname) => {
                  setScopeHostname(hostname);
                  setSelectedRepository(null);
                  setPickedBy(null);
                  setHighlightKey(null);
                  setArrowedKey(null);
                  clearSubmitError();
                }}
                onSettings={openForgeSettings}
              />
            </div>
            <div className="clone-input-wrap">
              <CloneIcon />
              <input
                id="clone-source"
                ref={sourceInputRef}
                value={sourceQuery}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                placeholder="Search, enter owner/name, or paste a local path…"
                onChange={(event) => {
                  const next = event.target.value;
                  setSourceQuery(next);
                  if (pickedBy !== "auto" || next.trim() !== sourceQuery.trim()) {
                    setSelectedRepository(null);
                    setPickedBy(null);
                    setHighlightKey(null);
                    setArrowedKey(null);
                  }
                  clearSubmitError();
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    const row = sourceResults[moveCloneSelection(sourceSelection, 1, sourceResults.length)];
                    if (row !== undefined) {
                      const key = sourceRowKey(row);
                      setHighlightKey(key);
                      setArrowedKey(key);
                    }
                  } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    const row = sourceResults[moveCloneSelection(sourceSelection, -1, sourceResults.length)];
                    if (row !== undefined) {
                      const key = sourceRowKey(row);
                      setHighlightKey(key);
                      setArrowedKey(key);
                    }
                  } else if (event.key === "Enter") {
                    const repository = keyboardPick();
                    if (repository !== undefined) {
                      event.preventDefault();
                      chooseRepository(repository);
                    }
                  } else if (event.key === "Tab" && !event.shiftKey && selectedRepository !== null) {
                    // Already picked: move on without picking again, which
                    // reset a Clone from / upstream choice made below.
                    event.preventDefault();
                    (destinationInputRef.current ?? submitRef.current)?.focus();
                  } else if (event.key === "Tab" && !event.shiftKey) {
                    const repository = keyboardPick();
                    if (repository !== undefined) {
                      event.preventDefault();
                      chooseRepository(repository);
                    }
                  }
                }}
              />
              {((checking && selectedRepository === null) || search.searching) && (
                <span className="clone-input-status">
                  {checking && selectedRepository === null ? "checking…" : "searching…"}
                </span>
              )}
              {/* The box now holds only owner/name, which two instances can
                  share; the instance the pick came from stays in view. */}
              {forgeSource !== null && (
                <span className="clone-input-host" {...hoverTooltip(tip, `Cloning from ${forgeSource.hostname}`)}>
                  {forgeSource.hostname}
                </span>
              )}
            </div>

            <div
              className={`clone-source-results clone-source-results--fixed${search.searching && sourceResults.length > 0 ? " is-stale" : ""}`}
              role="listbox"
              aria-label="Repositories"
              aria-busy={search.searching}
            >
              {sourceResults.map((repository, index) => {
                const webUrl = cloneSourceWebUrl(repository);
                const forkChip = viewerForkChip(repository.viewerForks);
                return (
                  // The open button is the row's sibling, not its child: a
                  // button cannot hold a button. Its slot is always drawn on
                  // a forge row, so hover never moves the chips.
                  <div
                    key={repository.localPath ?? forgeRepoKey(repository)}
                    className="clone-source-item"
                    role="none"
                  >
                    <button
                      type="button"
                      role="option"
                      aria-selected={index === sourceSelection}
                      className={`clone-source-row${
                        index === sourceSelection ? " is-selected" : ""
                      }${
                        selectedRepository !== null && forgeRepoKey(selectedRepository) === forgeRepoKey(repository)
                          ? " is-picked"
                          : ""
                      }${webUrl === null ? "" : " has-open"}`}
                      disabled={busy}
                      onMouseEnter={() => setHighlightKey(sourceRowKey(repository))}
                      onClick={() => chooseRepository(repository)}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        // The keyboard's menu key reports no pointer; open at
                        // the row instead of the window's corner.
                        const keyboard = event.clientX === 0 && event.clientY === 0;
                        const rect = event.currentTarget.getBoundingClientRect();
                        openRowMenu(
                          repository,
                          keyboard ? rect.left + 24 : event.clientX,
                          keyboard ? rect.bottom : event.clientY,
                          event.currentTarget
                        );
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "F10" || !event.shiftKey) return;
                        event.preventDefault();
                        const rect = event.currentTarget.getBoundingClientRect();
                        openRowMenu(repository, rect.left + 24, rect.bottom, event.currentTarget);
                      }}
                    >
                      <span className="clone-source-row__mark" />
                      <span className="clone-source-row__copy">
                        <strong>{repository.localPath ?? repository.nameWithOwner}</strong>
                        <small>
                          {repository.localPath === undefined && (
                            <span
                              className={`clone-source-row__host${
                                ambiguousSlugs.has(repository.nameWithOwner.toLowerCase()) ? " is-ambiguous" : ""
                              }`}
                            >
                              {repository.hostname}
                            </span>
                          )}
                          <span className="clone-source-row__description">
                            {repository.description ?? "Forge repository"}
                          </span>
                        </small>
                      </span>
                      {forkChip !== null && (
                        <span className="clone-chip clone-chip--fork" {...hoverTooltip(tip, forkChip.tooltip)}>
                          {forkChip.label}
                        </span>
                      )}
                      {repository.localPath === undefined && (
                        <RepoIdentityChips repository={repository} showHost={false} />
                      )}
                      {repository.localPaths.length > 0 && (
                        <span
                          className="clone-chip clone-chip--muted"
                          {...hoverTooltip(tip, repository.localPaths.join("\n"))}
                        >
                          cloned
                        </span>
                      )}
                    </button>
                    {webUrl !== null && (
                      <button
                        type="button"
                        className="clone-source-row__open"
                        // Out of the Tab order: focus lives in the source box,
                        // and the row's menu (menu key, Shift+F10) opens the
                        // same page from the keyboard.
                        tabIndex={-1}
                        aria-label={`${cloneSourceOpenLabel(repository)}: ${repository.nameWithOwner}`}
                        {...hoverTooltip(tip, cloneSourceOpenLabel(repository))}
                        onMouseEnter={() => setHighlightKey(sourceRowKey(repository))}
                        onClick={() => openExternal(webUrl)}
                      >
                        <ExternalGlyph />
                      </button>
                    )}
                  </div>
                );
              })}
              {/* The box keeps one height whatever it holds — the instance
                  list, a prompt, the check in flight, a 404, one row or many
                  — so nothing below it moves when the forge answers. A message
                  longer than two lines is clamped; its full text stays in the
                  DOM for assistive tech and in the tooltip. */}
              {showInventory && (
                <div className="clone-scope-preview">
                  <span className="clone-scope-preview__lead">{scopeLead}</span>
                  <span className="clone-scope-preview__list">
                    {inventory.map((instance) => {
                      const inScope =
                        instance.state === "searched" &&
                        (scope === undefined || scope.hostname === instance.hostname);
                      return (
                        <span
                          key={`${instance.host}|${instance.hostname}`}
                          className={`clone-instance${inScope ? " is-searched" : ""}`}
                          {...hoverTooltip(
                            tip,
                            instance.hint ?? (inScope ? `Searched with the ${cliProtocolLabel(instance.host).label}` : "Not in this search")
                          )}
                        >
                          <span className="clone-instance__forge">{forgeLabel(instance.host)}</span>
                          {instance.hostname}
                          {instance.state === "signed_out" && <span className="clone-instance__state"> · signed out</span>}
                          {instance.state === "off" && <span className="clone-instance__state"> · off</span>}
                        </span>
                      );
                    })}
                  </span>
                  <span className="clone-scope-preview__hint">{emptyMessage}</span>
                </div>
              )}
              {!showInventory && sourceResults.length === 0 && slotMessage !== null && (
                <div
                  className={`clone-empty clone-empty--slot${
                    !checking && (catalogError ?? checkError ?? searchFailure)
                      ? " clone-empty--error"
                      : ""
                  }`}
                  {...clampedTooltip(tip, slotMessage)}
                >
                  <span>{slotMessage}</span>
                  {!checking && notFoundKind !== null && (
                    <button
                      type="button"
                      className="clone-empty__action"
                      onClick={() => openForgeSettings(notFoundKind)}
                    >
                      Check sign-in in Settings → Forges
                    </button>
                  )}
                </div>
              )}
              {/* Pinned to the box's foot inside its fixed height, so it
                  stays in view over many rows and moves nothing below. */}
              {skippedLine !== null && (
                <div className="clone-skipped" role="status" {...clampedTooltip(tip, skippedLine)}>
                  {skippedLine}
                </div>
              )}
            </div>
            {rowMenu !== null && (
              <ContextMenu
                x={rowMenu.x}
                y={rowMenu.y}
                label={rowMenu.label}
                items={rowMenu.items}
                focusReturnRef={rowMenuReturnRef}
                onClose={() => setRowMenu(null)}
              />
            )}
          </section>

          {offerPair && selectedRepository !== null && (
            <CloneFromSection
              selectedRepository={selectedRepository}
              forking={forking}
              busy={busy}
              tip={tip}
              originalCanPush={originalCanPush}
              forkCard={forkCard}
              forkPreflight={forkPreflight}
              forkTarget={forkTarget}
              forkTargetList={forkTargetList}
              forkUpstream={forkUpstream}
              defaultBranchOnly={offerScope ? defaultBranchOnly : undefined}
              setDefaultBranchOnly={setDefaultBranchOnly}
              onSelectTarget={(owner) => setForkTargetPick({ source: forkSourceKey, owner })}
              onSelectFrom={(choice) => {
                setCloneFromPick(choice);
                clearSubmitError();
              }}
            />
          )}

          {((upstreamChoices.length > 0 && lineageSource !== null) || upstreamPending) && (
            <section className="clone-section">
              <div className="fork-options">
                <KeepUpstreamOption
                  keepUpstream={keepUpstream}
                  setKeepUpstream={setKeepUpstream}
                  upstreamPending={upstreamPending}
                  upstreamChoices={upstreamChoices}
                  busy={busy}
                />
                {keepUpstream && upstreamChoices.length > 1 && (
                  <div className="fork-upstream">
                    <div className="fork-upstream__lead">
                      {lineageSource?.parent?.nameWithOwner} is itself a fork — which
                      repository should <code>upstream</code> point at?
                    </div>
                    {upstreamChoices.map((choice, index) => (
                      <label
                        key={choice.nameWithOwner}
                        className={`fork-upstream__row${
                          cloneUpstreamSlug === choice.nameWithOwner ? " is-on" : ""
                        }`}
                      >
                        <input
                          type="radio"
                          name="clone-upstream"
                          checked={cloneUpstreamSlug === choice.nameWithOwner}
                          disabled={busy}
                          onChange={() => setUpstreamPick(choice.nameWithOwner)}
                        />
                        <span>
                          <strong>{choice.nameWithOwner}</strong>
                          <small>{cloneUpstreamChoiceDetail(index)}</small>
                        </span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            </section>
          )}

          {!revealing && (
            <section className="clone-section">
              <div className="clone-label">Clone with</div>
              <div className="clone-protocols">
                {localSelected ? (
                  <button
                    type="button"
                    disabled
                    className="clone-protocol is-active"
                  >
                    <strong>Local path</strong>
                    <small>git clone</small>
                  </button>
                ) : PROTOCOL_IDS.map((candidate) => {
                  const disabled = candidate === "cli" && cliDisabled;
                  const detail = protocolDetail(
                    candidate,
                    originRepository,
                    protocolHost,
                    activeHostname
                  );
                  const label = protocolLabel(candidate, protocolHost);
                  return (
                    <button
                      type="button"
                      key={candidate}
                      disabled={busy || disabled}
                      className={`clone-protocol${
                        protocol === candidate ? " is-active" : ""
                      }`}
                      /* The unavailable reason goes in the NAME as well as the
                         card: a disabled button still announces its name, and AT
                         reads that over any card. The enabled case carries
                         `detail`, which `.clone-protocol small` ellipsises. */
                      aria-label={
                        disabled
                          ? `${label} — unavailable, ${label} must be installed and signed in`
                          : undefined
                      }
                      {...hoverTooltip(
                        tip,
                        disabled ? `${label} must be installed and signed in` : detail
                      )}
                      onClick={() => { setProtocol(candidate); clearSubmitError(); }}
                    >
                      <strong>{label}</strong>
                      <small>{detail}</small>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {!revealing && (
            <section className="clone-section">
              <div className="fork-options">
                <CloneHistoryRow
                  state={historyState}
                  choice={history}
                  busy={busy}
                  onChange={(next) => {
                    setHistoryState(next);
                    clearSubmitError();
                  }}
                />
              </div>
            </section>
          )}

          {!revealing && (
            <section className="clone-section">
              {noFolder ? (
                <NoFolderDestination
                  name="clone-new-root"
                  profileName={profile.name}
                  choice={newRoot}
                  onChoice={setNewRoot}
                  suggested={suggestedRoots}
                  tilde={tilde}
                  pickDirectories={() =>
                    dispatch("dialog:pickDirectories", undefined).then((r) =>
                      r.ok ? r.value : []
                    )}
                />
              ) : (
                <>
              <label className="clone-label" htmlFor="clone-destination">
                Check out to
                <span className="clone-label__hint">
                  inside a registered repo folder
                </span>
              </label>
              <div className="clone-input-wrap">
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M3 7h6l2 2h10v10H3z" />
                </svg>
                <input
                  id="clone-destination"
                  ref={destinationInputRef}
                  value={destinationQuery}
                  aria-describedby={
                    activeDestination === null || originRepository === null
                      ? undefined
                      : "clone-destination-choice"
                  }
                  disabled={busy || selectedRepository === null}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Type to find a root or nested prefix…"
                  onChange={(event) => {
                    setDestinationQuery(event.target.value);
                    setSelectedDestination(null);
                    clearSubmitError();
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      const selection = moveCloneSelection(
                        destinationSelection,
                        1,
                        destinationResults.length
                      );
                      setDestinationSelectionPath(
                        destinationResults[selection]?.path ?? null
                      );
                    } else if (event.key === "ArrowUp") {
                      event.preventDefault();
                      const selection = moveCloneSelection(
                        destinationSelection,
                        -1,
                        destinationResults.length
                      );
                      setDestinationSelectionPath(
                        destinationResults[selection]?.path ?? null
                      );
                    } else if (event.key === "Enter") {
                      const destination =
                        selectedDestination ??
                        destinationResults[destinationSelection];
                      if (destination !== undefined) {
                        event.preventDefault();
                        // With the SSH card open, Enter means the footer's
                        // answer (trust, or HTTPS), not the SSH retry that
                        // just failed.
                        if (sshAction !== null) runSshFooterAction();
                        else void submit({ destination });
                      }
                    }
                  }}
                />
                {destinationsLoading && (
                  <span className="clone-input-status">finding folders…</span>
                )}
              </div>

              <div className="clone-destination-results" role="listbox">
                {destinationResults.map((destination, index) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === destinationSelection}
                    key={destination.path}
                    className={`clone-destination-row${
                      index === destinationSelection ? " is-selected" : ""
                    }${
                      selectedDestination?.path === destination.path
                        ? " is-picked"
                        : ""
                    }`}
                    disabled={busy || selectedRepository === null}
                    /* The full path as the option's NAME, where the row's own
                       text is a `root/relative/` label whose basename repeats
                       across registered roots. That ambiguity was why the path
                       was sitting in a `title` — an attribute no screen reader
                       reads off a named button, and no keyboard user can open. */
                    aria-label={`${destination.path} — ${destinationMeta(destination)}`}
                    {...destinationTip(destination)}
                    // The row already moves the selection on enter, so the
                    // card's own handler is called rather than spread over it —
                    // a later `onMouseEnter` would silently win.
                    onMouseEnter={(event) => {
                      setDestinationSelectionPath(destination.path);
                      tip.show(event.currentTarget, destination.path);
                    }}
                    onClick={() => {
                      setSelectedDestination(destination);
                      setDestinationQuery(cloneDestinationLabel(destination));
                    }}
                  >
                    <span className="clone-destination-row__path">
                      {cloneDestinationLabel(destination)}
                    </span>
                    <span className="clone-destination-row__meta">
                      {destinationMeta(destination)}
                    </span>
                  </button>
                ))}
                {destinationsError !== null && destinations.length === 0 && (
                  <div className="clone-empty clone-empty--error">
                    {destinationsError}
                  </div>
                )}
                {!destinationsLoading &&
                  destinationsError === null &&
                  destinations.length === 0 && (
                    <div className="clone-empty">
                      Add a repo folder to this profile before cloning.
                    </div>
                  )}
                {!destinationsLoading &&
                  destinations.length > 0 &&
                  destinationResults.length === 0 && (
                    <div className="clone-empty">
                      No checkout folders match “{destinationQuery}”.
                    </div>
                )}
                {destinationsLoading && (
                  <div className="clone-destination-progress" role="status">
                    <span className="clone-destination-progress__dot" />
                    Finding more checkout folders…
                  </div>
                )}
              </div>
                </>
              )}
              {activeDestination !== null && originRepository !== null && (
                <div
                  id="clone-destination-choice"
                  className="clone-destination-choice"
                  role="status"
                  {...hoverTooltip(
                    tip,
                    checkoutPath(activeDestination, originRepository)
                  )}
                >
                  Will create{" "}
                  <strong>
                    {checkoutPath(activeDestination, originRepository)}
                  </strong>
                  {forking && forkUpstream !== null && (
                    <> · upstream {forkUpstream}</>
                  )}
                  {!forking && cloneUpstreamSlug !== null && (
                    <> · upstream {cloneUpstreamSlug}</>
                  )}
                </div>
              )}
            </section>
          )}

          {submitError !== null && (
            hostVerificationCommand === null ? (
              <div ref={submitErrorRef} className="clone-submit-error" role="alert">{submitError}</div>
            ) : (
              <div ref={submitErrorRef} className="clone-submit-error clone-submit-error--ssh">
                {sshTarget !== null ? (
                  <SshHostTrustCard
                    hostname={sshTarget.hostname}
                    forge={forgeLabel(sshTarget.kind)}
                    stance={sshStance ?? "check-yourself"}
                    state={sshTrust.state}
                    onAcknowledge={sshTrust.acknowledge}
                    onRecheck={sshTrust.recheck}
                    terminalCommand={hostVerificationCommand}
                    gitError={submitError}
                    onHttps={sshAction?.kind === "https" ? null : cloneOverHttps}
                    cli={cliDisabled ? null : { label: cliProtocolLabel(activeHost).label, onUse: cloneWithCli }}
                  />
                ) : (
                  <p className="clone-submit-error__git selectable" role="alert">{submitError}</p>
                )}
              </div>
            )
          )}
        </div>

        {busy && cloneProgress !== null && (
          <div className="clone-progress" aria-live="polite">
            <div className="clone-progress__status">
              <strong>{progressLabel(cloneProgress.phase)}</strong>
              {cloneProgress.percent !== null && (
                <span>{cloneProgress.percent}%</span>
              )}
            </div>
            <div
              className={`clone-progress__track${
                cloneProgress.percent === null ? " is-indeterminate" : ""
              }`}
              role="progressbar"
              aria-label={progressLabel(cloneProgress.phase)}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={cloneProgress.percent ?? undefined}
            >
              <span
                style={{
                  width:
                    cloneProgress.percent === null
                      ? undefined
                      : `${cloneProgress.percent}%`
                }}
              />
            </div>
            <div className="clone-progress__metrics">
              {cloneProgress.bytesReceived !== undefined && (
                <span>{cloneProgress.bytesReceived} transferred</span>
              )}
              {cloneProgress.bytesReceived === undefined &&
                cloneProgress.completedObjects !== undefined &&
                cloneProgress.totalObjects !== undefined && (
                  <span>
                    {cloneProgress.completedObjects.toLocaleString()} /{" "}
                    {cloneProgress.totalObjects.toLocaleString()} objects
                  </span>
                )}
              {cloneProgress.transferRate !== undefined && (
                <span>{cloneProgress.transferRate}</span>
              )}
            </div>
          </div>
        )}

        <div className="clone-dialog__foot">
          <span>↑↓ navigate</span>
          <span>tab next field</span>
          <span>↵ select / clone</span>
          <span className="clone-dialog__spacer" />
          <button
            type="button"
            className="modal__cancel"
            disabled={canceling || cloneProgress?.phase === "indexing"}
            onClick={() => void cancel()}
          >
            {canceling
              ? "Canceling…"
              : cloneProgress?.phase === "indexing"
                ? "Finishing…"
                : "Cancel"}
          </button>
          {sshAction === null || busy ? (
            <button
              type="button"
              ref={submitRef}
              className="modal__create clone-dialog__submit"
              disabled={submitDisabled}
              onClick={() => void submit()}
            >
              {submitLabel}
            </button>
          ) : (
            <button
              type="button"
              ref={submitRef}
              className={`modal__create clone-dialog__submit${
                sshAction.kind === "checking" || (sshAction.kind === "trust" && sshAction.tone === "go")
                  ? " clone-dialog__submit--go"
                  : ""
              }`}
              // Checking and saving are in flight: aria-disabled, so focus
              // stays put. A trust waiting for its tick is genuinely
              // unavailable, which stays a real `disabled`.
              disabled={submitDisabled || (sshAction.kind === "trust" && !sshAction.enabled && !sshTrust.state.saving)}
              aria-disabled={sshAction.kind === "checking" || sshTrust.state.saving}
              aria-busy={sshAction.kind === "checking" || sshTrust.state.saving}
              onClick={runSshFooterAction}
            >
              {sshAction.kind === "checking"
                ? "Checking key…"
                : sshAction.kind === "trust" ? sshAction.label : "Clone over HTTPS"}
            </button>
          )}
        </div>
      </div>
      {tip.tooltipNode}
    </div>
  );
}
