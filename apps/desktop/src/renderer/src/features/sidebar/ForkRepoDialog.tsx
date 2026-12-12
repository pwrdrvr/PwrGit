import { useEffect, useMemo, useRef, useState } from "react";
import { SUGGESTED_ROOTS, type NewRootChoice } from "@pwrgit/shared";
import { tildeFor, useSuggestedRoots } from "../onboarding/NewRootPicker";
import { NoFolderDestination, useNoFolderDestination } from "./NoFolderDestination";
import {
  forgeLabel,
  forgeProductOrAssumed,
  isForgeKind,
  searchableForgeInstances,
  type CloneDestination,
  type CloneProtocol,
  type CloneRepository,
  type ForgeKind,
  type ForgeOwner,
  type ForkCheckoutPreflight,
  type ForkDialogPrepared,
  type ForkPreflight,
  type ForkProgress,
  type Profile,
  type Repo
} from "@pwrgit/shared";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { useForgeHostMap } from "../../lib/useForgeHostMap";
import { useModal } from "../../lib/useModal";
import {
  clampedTooltip,
  hoverTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import { useCloneCatalog, useCloneSearch } from "./useCloneSearch";
import {
  cloneDestinationLabel,
  cloneDestinationSelectionIndex,
  cloneRepositoryAtSelection,
  cloneSearchInstances,
  defaultHostname,
  exactRepository,
  filterCloneDestinations,
  moveCloneSelection,
  rankCloneRepositories
} from "./clone-dialog";
import {
  cliProtocolLabel,
  defaultForkTarget,
  defaultUpstream,
  forkAction,
  forkNameProblem,
  forkTargets,
  FORK_PROGRESS_LABELS,
  needsUpstreamChoice,
  ownerKindLabel,
  supportsDefaultBranchOnly,
  repositoriesOnHost,
  sourceEmptyMessage,
  statusFor,
  forgeCanAnswerAnywhere,
  forgeCanAnswerDialog
} from "./fork-dialog";
import { forkInPlaceAction, upstreamAnswerIsCurrent } from "./fork-checkout-dialog";
import { autoPickSource } from "./fork-auto-pick";
import { ForkRemotePlan } from "./ForkRemotePlan";
import { GitForkIcon, RepoIdentityChips } from "./RepoIdentityMarks";
import { CloseGlyph } from "../../lib/CloseGlyph";

function destinationMeta(destination: CloneDestination): string {
  if (destination.lastUsedAt !== undefined) return "recent";
  if (destination.relativePath === "") return "registered root";
  return `${destination.repoCount} ${
    destination.repoCount === 1 ? "repo" : "repos"
  }`;
}

export function ForkRepoDialog({
  profile,
  initialSource,
  inPlace,
  prepared,
  onForked,
  onReveal,
  onClose
}: {
  profile: Profile;
  /** A repository to open on, instead of an empty search box — the one the
   *  sidebar had selected when Fork… was pressed. Pressing a button labelled
   *  Fork and being asked what to fork is the gap this closes. Preflight
   *  upgrades it the same way it upgrades a pasted slug, so an identity-shaped
   *  placeholder is enough. */
  initialSource?: CloneRepository;
  /** The checkout `initialSource` was read from. Forking that repository
   *  does not need a second clone, so while the source is still that
   *  repository the dialog forks it IN PLACE — `repo:forkCheckout`, the same
   *  operation `ForkCheckoutDialog` runs: origin moves to the fork, the
   *  original stays as upstream, nothing is cloned. Cloning a second copy is
   *  the rare case, one quiet link away. See design/Fork While Cloning, turn 4. */
  inPlace?: { repoId: string; repoName: string; branch?: string | null };
  /** The dialog's first frame, asked for before it opened
   *  (`repo:forkDialogPrepare`): catalog, accounts and preflight. With it the
   *  dialog opens fully drawn and asks none of them again until the user
   *  changes an input. Without it (the answer was too slow, or failed) every
   *  part is asked for here, as before. */
  prepared?: ForkDialogPrepared;
  onForked: (repo: Repo) => void;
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
  const { catalog, catalogError } = useCloneCatalog(profile.id, prepared?.catalog);
  const [destinations, setDestinations] = useState<CloneDestination[]>([]);
  const [destinationsLoading, setDestinationsLoading] = useState(true);
  const [sourceQuery, setSourceQuery] = useState(
    initialSource?.nameWithOwner ?? ""
  );
  const [sourceSelection, setSourceSelection] = useState(0);
  /** Arrowed or hovered since the last edit. */
  const [sourceSteered, setSourceSteered] = useState(false);
  /** Arrowed since the last edit. Hover moves the highlight too, but a
   *  pointer left resting over the list is no choice of a row. */
  const [sourceArrowed, setSourceArrowed] = useState(false);
  const [host, setHost] = useState<ForgeKind>(() =>
    // The seed's own forge, so the picker does not open on a tab that cannot
    // fork it. `other` is not a ForgeKind and falls back like an empty open:
    // to the first forge the prepared catalog says can answer, the one main
    // asked for accounts on, so the first frame shows that tab.
    initialSource !== undefined && isForgeKind(initialSource.host)
      ? initialSource.host
      : prepared?.catalog.forges.find((status) => forgeCanAnswerAnywhere(status))
          ?.kind ?? "github"
  );
  // A prepared preflight read the real repository, so it stands in for the
  // seed's identity-shaped placeholder from the first frame.
  const preparedFork =
    prepared?.checkoutPreflight?.fork ?? prepared?.preflight ?? null;
  const [selectedSource, setSelectedSource] = useState<CloneRepository | null>(
    () =>
      initialSource === undefined
        ? null
        : preparedFork !== null &&
            preparedFork.blocked?.code === undefined &&
            preparedFork.source.nameWithOwner.toLowerCase() ===
              initialSource.nameWithOwner.toLowerCase()
          ? preparedFork.source
          : initialSource
  );
  const [preflight, setPreflight] = useState<ForkPreflight | null>(preparedFork);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(
    prepared?.preflightError ?? null
  );
  const [forkOwners, setForkOwners] = useState<ForgeOwner[]>(
    prepared?.owners ?? []
  );
  const [ownersLoading, setOwnersLoading] = useState(prepared === undefined);
  const [targetOwner, setTargetOwner] = useState<ForgeOwner | null>(
    () =>
      prepared?.owners.find((owner) => owner.login === prepared.targetOwner) ??
      null
  );
  const [forkName, setForkName] = useState(preparedFork?.target.name ?? "");
  const [forkNameTouched, setForkNameTouched] = useState(false);
  // Preflight costs two forge round trips, so the name it is keyed on settles
  // before it re-runs rather than firing on every keystroke.
  const [debouncedForkName, setDebouncedForkName] = useState(
    preparedFork?.target.name ?? ""
  );
  const [addUpstream, setAddUpstream] = useState(true);
  const [upstream, setUpstream] = useState<string | null>(() =>
    defaultUpstream(preparedFork)
  );
  const [defaultBranchOnly, setDefaultBranchOnly] = useState(false);
  const [protocol, setProtocol] = useState<CloneProtocol>("ssh");
  const [destinationQuery, setDestinationQuery] = useState("");
  const [selectedDestination, setSelectedDestination] =
    useState<CloneDestination | null>(null);
  const [destinationSelectionPath, setDestinationSelectionPath] = useState<
    string | null
  >(null);
  const [busy, setBusy] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [progress, setProgress] = useState<ForkProgress | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  /** The user chose "Clone a separate copy instead" over forking in place. */
  const [cloneCopy, setCloneCopy] = useState(false);
  /** The in-place half of the answer: which remote `origin` is, the protocol
   *  it speaks, what the original will be kept as. Null outside in-place
   *  mode, where `preflight` alone is the whole answer. */
  const [checkoutPreflight, setCheckoutPreflight] =
    useState<ForkCheckoutPreflight | null>(prepared?.checkoutPreflight ?? null);
  const activeForkIdRef = useRef<string | null>(null);
  const sourceInputRef = useRef<HTMLInputElement>(null);
  const destinationInputRef = useRef<HTMLInputElement>(null);

  // Escape, the focus trap, and handing focus back to whatever opened this —
  // the contract ForkCheckoutDialog already had. It refuses while a fork is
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
  // Opened on a repository, the box's text is selected: a slug or URL on the
  // clipboard replaces it with one paste, and typing starts a new search.
  // After useModal's focus, which runs first.
  useEffect(() => {
    if (initialSource !== undefined) sourceInputRef.current?.select();
  }, []);

  useEffect(() => {
    const timeout = window.setTimeout(
      () => setDebouncedForkName(forkName),
      300
    );
    return () => window.clearTimeout(timeout);
  }, [forkName]);

  useEffect(
    () =>
      subscribe("repo:forkProgress", (event) => {
        if (
          event.profileId === profile.id &&
          event.operationId === activeForkIdRef.current
        ) {
          setProgress(event.progress);
        }
      }),
    [profile.id]
  );

  useEffect(() => {
    let active = true;
    setDestinationsLoading(true);
    void dispatch("repo:cloneDestinations", {
      profileId: profile.id,
      includeNested: true
    }).then((result) => {
      if (!active) return;
      setDestinationsLoading(false);
      if (result.ok) setDestinations(result.value);
    });
    return () => {
      active = false;
    };
  }, [profile.id]);

  const forges = catalog?.forges ?? [];
  const searchable = useMemo(() => searchableForgeInstances(forges), [forges]);
  const inventory = useMemo(() => cloneSearchInstances(forges), [forges]);
  // Only forges whose CLI is actually usable are offered — a host toggle that
  // leads straight to "install the CLI" is a dead end presented as a choice.
  const usableHosts = forges
    .filter((status) => forgeCanAnswerAnywhere(status))
    .map((status) => status.kind);
  const defaultHostInstance = searchable.find((instance) => instance.host === host);

  useEffect(() => {
    if (usableHosts.length === 0 || usableHosts.includes(host)) return;
    setHost(usableHosts[0]!);
    // And drop a selection that belonged to the forge we just left. Before the
    // dialog could be seeded this effect had nothing to contradict — it only
    // ever ran with `selectedSource` still null. A seed makes the correction
    // reachable with a source already in hand, and leaving it would produce
    // exactly the state `selectHost` clears state to prevent: the picker
    // reading GITLAB while the targets, preflight and upstream all describe a
    // GitHub repository.
    setSelectedSource(null);
    setPreflight(null);
    // Catalog loading can finish after the user starts typing. Only discard
    // the old selection's label; preserve a new search for the usable forge.
    setSourceQuery((query) =>
      query === selectedSource?.nameWithOwner ? "" : query
    );
  }, [usableHosts.join(","), host, selectedSource]);

  // Fork targets follow the forge actually in play, not the catalog: they are
  // the signed-in user's own accounts, which the clone catalog has no reason
  // to know. Keyed on the *source's* forge once one is chosen — a pasted URL
  // may name a different forge than the picker, and fetching for the picker
  // then filtering by the source left the list empty.
  const ownersHost = selectedSource?.host ?? host;
  // Resolved to an instance up front rather than left null until a source is
  // picked. Null-then-`github.com` is the SAME instance spelled two ways, and
  // it re-ran this effect on the first selection of any SaaS repository — for
  // an identical provider, since the registry pre-seeds the SaaS entry. The
  // `setForkOwners([])` below then emptied the owner picker, which nulled the
  // fork target, which re-ran preflight twice more: eight `gh` spawns and a
  // spurious "Sign in with the gh CLI to choose a fork target."
  const ownersHostname =
    selectedSource?.hostname ??
    searchable.find((instance) => instance.host === ownersHost)?.hostname ??
    (ownersHost === "other" ? null : defaultHostname(ownersHost));
  const ownersKey = `${ownersHost}|${ownersHostname ?? ""}`;
  /** The owners question `prepared` already answered, until it changes. A key
   *  rather than a first-run flag, because StrictMode runs effects twice. */
  const preparedOwnersKey = useRef(prepared === undefined ? null : ownersKey);
  useEffect(() => {
    if (preparedOwnersKey.current === ownersKey) return;
    preparedOwnersKey.current = null;
    if (ownersHost === "other") {
      setForkOwners([]);
      setOwnersLoading(false);
      return;
    }
    let active = true;
    setForkOwners([]);
    setOwnersLoading(true);
    void dispatch("repo:forkTargets", {
      host: ownersHost,
      // A fork lands on the instance the source lives on, so the accounts
      // offered must come from there — without the hostname main lists the
      // user's github.com/gitlab.com orgs for an Enterprise source.
      ...(ownersHostname === null ? {} : { hostname: ownersHostname })
    }).then((result) => {
      if (!active) return;
      setOwnersLoading(false);
      if (result.ok) setForkOwners(result.value);
    });
    return () => {
      active = false;
    };
  }, [ownersKey]);

  // A pasted URL names its own instance, but only main knows which forge runs
  // there — see `useForgeHostMap`. Without the list a self-managed host reads
  // as `other`, which has no provider to fork with.
  const forgeHosts = useForgeHostMap();
  const exact = useMemo(
    () => exactRepository(sourceQuery, host, forgeHosts, defaultHostInstance?.hostname),
    [sourceQuery, host, forgeHosts, defaultHostInstance?.hostname]
  );

  // Debounced, and only on what was typed. The catalog this replaced listed
  // every known owner's repositories when the dialog opened — one CLI round
  // trip per account, before the user had touched the box.
  const search = useCloneSearch({
    profileId: profile.id,
    query: sourceQuery,
    host,
    hostname: defaultHostInstance?.hostname,
    // Nothing to search for while the box already names the chosen source.
    // That is every keystroke-free moment after a pick — and, now that the
    // dialog can open seeded, the whole of a seeded open: searching there
    // spent a forge round trip re-finding the repository the user had just
    // come from, and `exactRepository` then listed an `unknown`-visibility
    // duplicate of it beneath the real one.
    enabled:
      usableHosts.includes(host) &&
      (selectedSource === null || sourceQuery !== selectedSource.nameWithOwner)
  });

  useEffect(() => {
    setSourceSelection(0);
    setSourceSteered(false);
    setSourceArrowed(false);
  }, [sourceQuery]);

  // The seed is still the source: forking it is forking the checkout it came
  // from. `nameWithOwner` and `hostname` because a same-named project on
  // another instance is a different repository.
  const seedIsSource =
    inPlace !== undefined &&
    initialSource !== undefined &&
    selectedSource !== null &&
    selectedSource.hostname === initialSource.hostname &&
    selectedSource.nameWithOwner.toLowerCase() ===
      initialSource.nameWithOwner.toLowerCase();
  const inPlaceMode = seedIsSource && !cloneCopy;
  /** The upstream worth asking main about in place — none, until it differs
   *  from `origin`'s own repository, which is what main assumes. The same
   *  rule `ForkCheckoutDialog` keeps, for the same round trips. */
  const upstreamQuery =
    inPlaceMode &&
    upstream !== null &&
    checkoutPreflight !== null &&
    upstream.toLowerCase() !==
      checkoutPreflight.origin.nameWithOwner.toLowerCase()
      ? upstream
      : null;

  // What preflight is actually keyed on. Strings, deliberately: the effect
  // writes its own answer back into `selectedSource` (to upgrade an
  // unverified placeholder), and an IPC response is a fresh object every
  // time — depending on the object itself made the effect re-trigger itself
  // for as long as the dialog stayed open, two forge calls per lap.
  const preflightSource = selectedSource?.nameWithOwner ?? null;
  const preflightHost = selectedSource?.host ?? null;
  const preflightHostname = selectedSource?.hostname ?? null;
  const preflightTargetName =
    forkNameTouched && debouncedForkName.trim() !== ""
      ? debouncedForkName.trim()
      : null;

  const preflightKey = JSON.stringify([
    preflightSource,
    preflightHost,
    preflightHostname,
    preflightTargetName,
    targetOwner?.login ?? null,
    inPlaceMode,
    upstreamQuery
  ]);
  /** The preflight `prepared` already answered, until an input changes. Only
   *  when it answered for exactly what the first frame shows — the account,
   *  the name, in place the upstream — or the dialog would keep an answer
   *  about something else. */
  const preparedPreflightKey = useRef<string | null | undefined>(undefined);
  if (preparedPreflightKey.current === undefined) {
    preparedPreflightKey.current =
      prepared !== undefined &&
      (prepared.preflight !== null || prepared.preflightError !== null) &&
      selectedSource !== null &&
      (targetOwner?.login ?? null) === prepared.targetOwner &&
      (!inPlaceMode ||
        (prepared.checkoutPreflight !== null &&
          upstreamAnswerIsCurrent(prepared.checkoutPreflight, upstream)))
        ? preflightKey
        : null;
  }

  // Preflight runs on the *chosen* source, not on every keystroke: it costs
  // two forge round trips, and its answers only matter once a source is real.
  useEffect(() => {
    if (preparedPreflightKey.current === preflightKey) return;
    preparedPreflightKey.current = null;
    if (selectedSource === null) {
      setChecking(false);
      setPreflight(null);
      setCheckoutPreflight(null);
      setCheckError(null);
      return;
    }
    setChecking(true);
    setCheckError(null);
    if (!inPlaceMode) setCheckoutPreflight(null);
    let active = true;
    const apply = (
      fork: ForkPreflight,
      checkout: ForkCheckoutPreflight | null
    ): void => {
      if (!active) return;
      setChecking(false);
      setPreflight(fork);
      setCheckoutPreflight(checkout);
      // A slug typed rather than picked from a catalog was selected as an
      // `unknown` placeholder. Preflight has since read the real thing, so
      // the row stops claiming PwrGit could not determine what it just read.
      if (fork.blocked?.code === undefined) {
        setSelectedSource((current) =>
          current !== null &&
          current.nameWithOwner === fork.source.nameWithOwner
            ? fork.source
            : current
        );
      }
      if (!forkNameTouched) {
        setForkName(fork.target.name);
        setDebouncedForkName(fork.target.name);
      }
      // Kept while it is still one of the choices. A re-run for another
      // account or name answers about the same lineage, and in place the
      // upstream choice is itself an input — resetting it here would undo
      // the radio the user just pressed.
      setUpstream((current) =>
        current !== null &&
        fork.upstreamChoices.some((choice) => choice.nameWithOwner === current)
          ? current
          : defaultUpstream(fork)
      );
    };
    const fail = (message: string): void => {
      if (!active) return;
      setChecking(false);
      setPreflight(null);
      setCheckoutPreflight(null);
      setCheckError(message);
    };
    const target = {
      ...(targetOwner === null ? {} : { targetOwner: targetOwner.login }),
      ...(preflightTargetName === null ? {} : { targetName: preflightTargetName })
    };
    if (inPlaceMode && inPlace !== undefined) {
      // In place, the same fork questions are asked about the checkout itself:
      // `repo:forkCheckoutPreflight` answers them verbatim under `.fork`, plus
      // the remote layout the rewire will write.
      void dispatch("repo:forkCheckoutPreflight", {
        profileId: profile.id,
        repoId: inPlace.repoId,
        ...target,
        ...(upstreamQuery === null ? {} : { upstream: upstreamQuery })
      }).then((result) =>
        result.ok ? apply(result.value.fork, result.value) : fail(result.error.message)
      );
    } else {
      void dispatch("repo:forkPreflight", {
        profileId: profile.id,
        source: selectedSource.nameWithOwner,
        host: selectedSource.host,
        // Without the instance, a self-managed source is preflighted against
        // the forge's SaaS host — reporting a different repository's fork
        // state, and then creating the fork there.
        ...(preflightHostname === null ? {} : { hostname: preflightHostname }),
        // Only once the user has actually named it: before that the service's
        // default (the source's name) is the right guess, and sending an empty
        // string mid-edit would probe a nonexistent repository.
        ...target
      }).then((result) =>
        result.ok ? apply(result.value, null) : fail(result.error.message)
      );
    }
    return () => {
      active = false;
    };
  }, [preflightKey, profile.id]);

  const targets = useMemo(
    () => forkTargets(forkOwners, selectedSource, host),
    [forkOwners, selectedSource, host]
  );
  useEffect(() => {
    if (targetOwner === null || !targets.some((o) => o.login === targetOwner.login)) {
      setTargetOwner(defaultForkTarget(targets));
    }
  }, [targets.map((o) => o.login).join(","), targetOwner?.login]);

  const sourceResults = useMemo(() => {
    // Results can span forges when a pasted URL names one; the picker's tab is
    // what may be forked into, so anything else would offer a fork that cannot
    // be created.
    const rows = rankCloneRepositories(
      repositoriesOnHost(search.repositories, host),
      // The query these rows answered: rows held while the next search runs
      // keep their order rather than reshuffling per keystroke.
      search.query || sourceQuery
    );
    if (exact !== null && !rows.some((r) => r.nameWithOwner === exact.nameWithOwner)) {
      // The picked source itself when the box names it: preflight (or the
      // prepared answer) has read the real repository, and an `unknown`
      // visibility chip beside it would say PwrGit had not.
      if (
        selectedSource !== null &&
        selectedSource.nameWithOwner === exact.nameWithOwner &&
        selectedSource.hostname === exact.hostname
      ) {
        rows.unshift(selectedSource);
        return rows;
      }
      rows.unshift({
        name: exact.nameWithOwner.slice(exact.nameWithOwner.lastIndexOf("/") + 1),
        owner: exact.nameWithOwner.slice(0, exact.nameWithOwner.lastIndexOf("/")),
        nameWithOwner: exact.nameWithOwner,
        visibility: "unknown",
        host: exact.host,
        hostname: exact.hostname,
        sshUrl: "",
        httpsUrl: "",
        localPaths: []
      });
    }
    return rows;
  }, [search.repositories, search.query, host, sourceQuery, exact?.nameWithOwner, exact?.host, exact?.hostname, selectedSource]);

  // A settled search that found something picks the row Enter would take.
  // The box keeps what was typed: rewriting it would move the caret under a
  // user who is still typing. See `autoPickSource`.
  const autoPick = autoPickSource({
    query: sourceQuery,
    rows: sourceResults,
    highlighted: sourceArrowed ? sourceSelection : 0,
    answered: search.query,
    searching: search.searching,
    picked: selectedSource
  });
  useEffect(() => {
    if (autoPick === null || busy) return;
    pickSource(autoPick);
  }, [autoPick?.host, autoPick?.hostname, autoPick?.nameWithOwner, busy]);

  const destinationResults = useMemo(
    () => filterCloneDestinations(destinations, destinationQuery),
    [destinations, destinationQuery]
  );
  const destinationSelection = cloneDestinationSelectionIndex(
    destinationResults,
    destinationSelectionPath
  );
  const activeDestination = noFolder
    ? noFolderDestination
    : selectedDestination ?? destinationResults[destinationSelection] ?? null;

  // In place, the button flips to the in-place verb — except when your fork
  // is already checked out somewhere: re-pointing this checkout too would
  // leave two clones of it, so Reveal still wins.
  const cloneAction = forkAction(preflight);
  const action =
    inPlaceMode && cloneAction.kind !== "reveal_existing"
      ? forkInPlaceAction(checkoutPreflight)
      : cloneAction;
  const nameProblem = forkNameProblem(forkName, preflight);
  /** Preflight's answer is not yet about what the dialog shows: one is in
   *  flight, or the typed name is still inside its debounce and has not been
   *  asked about. Either way the label, the "name is free" chip and any
   *  existing-fork or collision answer describe other inputs. */
  const answering =
    checking ||
    (forkNameTouched && forkName.trim() !== debouncedForkName.trim());
  const sourceHost = selectedSource?.host ?? host;
  const forgeStatus = statusFor(forges, sourceHost);
  const cliLabel = cliProtocolLabel(sourceHost);
  // Read from the forge's reported capability, not a hardcoded host name.
  const defaultBranchOnlySupported = supportsDefaultBranchOnly(forgeStatus);

  /** Switching forge abandons the selection, because it belonged to the other
   *  one. Keeping it left the picker claiming GITLAB while the targets, URLs
   *  and upstream all still described a GitHub repository. */
  const selectHost = (candidate: ForgeKind): void => {
    if (candidate === host) return;
    setHost(candidate);
    setSelectedSource(null);
    setPreflight(null);
    setCheckError(null);
    setSourceQuery("");
    setForkName("");
    setDebouncedForkName("");
    setForkNameTouched(false);
    setSubmitError(null);
  };

  /** Make `repository` the source, by click, Enter or automatic pick. */
  function pickSource(repository: CloneRepository): void {
    // A pasted URL names its own forge, which may not be the one the picker
    // shows. Follow the selection rather than leaving the two disagreeing —
    // set `host` directly, not through `selectHost`, which clears the
    // selection by design.
    if (repository.host !== "other" && repository.host !== host) {
      setHost(repository.host);
    }
    setSelectedSource(repository);
    // The fork's name follows the new source at once — main's default, and
    // what its preflight will say. Kept until then, the previous source's
    // name sat under an enabled button that would have created it.
    setForkNameTouched(false);
    setForkName(repository.name);
    setDebouncedForkName(repository.name);
    setSubmitError(null);
  }

  const chooseSource = (repository: CloneRepository): void => {
    pickSource(repository);
    setSourceQuery(repository.nameWithOwner);
    window.requestAnimationFrame(() => destinationInputRef.current?.focus());
  };

  const submitInPlace = async (): Promise<void> => {
    if (
      inPlace === undefined ||
      checkoutPreflight === null ||
      busy ||
      action.kind === "blocked" ||
      nameProblem !== null ||
      targetOwner === null
    ) {
      return;
    }
    const operationId = window.crypto.randomUUID();
    activeForkIdRef.current = operationId;
    setBusy(true);
    setCanceling(false);
    setProgress({ phase: "starting", percent: null });
    setSubmitError(null);
    const result = await dispatch("repo:forkCheckout", {
      operationId,
      profileId: profile.id,
      repoId: inPlace.repoId,
      targetOwner: targetOwner.login,
      targetOwnerKind: targetOwner.kind,
      targetName: forkName.trim(),
      upstream: addUpstream ? upstream : null
    });
    activeForkIdRef.current = null;
    setBusy(false);
    setCanceling(false);
    if (result.ok) onForked(result.value);
    else {
      setProgress(null);
      setSubmitError(result.error.message);
    }
  };

  const submit = async (): Promise<void> => {
    // The button's own rule, for Enter in Check out to as much as for a
    // click: a pick's preflight still out means the label and the name are
    // not yet about the source being forked.
    if (submitDisabled) return;
    if (action.kind === "reveal_existing") {
      onReveal(action.path);
      return;
    }
    if (inPlaceMode) {
      await submitInPlace();
      return;
    }
    if (
      selectedSource === null ||
      activeDestination === null ||
      busy ||
      nameProblem !== null ||
      targetOwner === null
    ) {
      return;
    }
    const operationId = window.crypto.randomUUID();
    activeForkIdRef.current = operationId;
    setBusy(true);
    setCanceling(false);
    setProgress({ phase: "starting", percent: null });
    setSubmitError(null);
    const result = await dispatch("repo:fork", {
      operationId,
      profileId: profile.id,
      source: selectedSource.nameWithOwner,
      host: selectedSource.host,
      hostname: selectedSource.hostname,
      targetOwner: targetOwner.login,
      targetOwnerKind: targetOwner.kind,
      targetName: forkName,
      protocol,
      parentPath: activeDestination.path,
      defaultBranchOnly: defaultBranchOnly && defaultBranchOnlySupported,
      upstream: addUpstream ? upstream : null,
      ...(noFolder ? { newRoot } : {})
    });
    activeForkIdRef.current = null;
    setBusy(false);
    setCanceling(false);
    if (result.ok) onForked(result.value);
    else {
      setProgress(null);
      setSubmitError(result.error.message);
    }
  };

  const cancel = async (): Promise<void> => {
    if (!busy) {
      onClose();
      return;
    }
    const operationId = activeForkIdRef.current;
    if (operationId === null || canceling) return;
    setCanceling(true);
    await dispatch("repo:cancelFork", { operationId });
  };

  const submitDisabled =
    busy ||
    selectedSource === null ||
    action.kind === "blocked" ||
    (inPlaceMode
      ? action.kind !== "reveal_existing" &&
        // `checking` too: a re-check for another account or name keeps the
        // previous answer on screen, and its label ("Switch origin to my
        // fork") can describe a fork the new target does not have.
        (answering ||
          checkoutPreflight === null ||
          nameProblem !== null ||
          targetOwner === null)
      : activeDestination === null ||
        // Until preflight answers for this source and name, the button's
        // label and the chip beside the name are not yet about them.
        answering ||
        (action.kind !== "reveal_existing" &&
          (nameProblem !== null || targetOwner === null)));
  const emptyHostname =
    selectedSource?.hostname ??
    defaultHostInstance?.hostname ??
    inventory.find((instance) => instance.host === host)?.hostname;
  const profileForgeEmpty =
    catalog !== null &&
    catalogError === null &&
    exact === null &&
    inventory.length === 0 &&
    profile.forgeHosts !== undefined
      ? profile.forgeHosts.length === 0
        ? "No forges are enabled for this profile. Edit the profile to choose forges, or paste a repository URL."
        : "Selected forges for this profile are unavailable. Edit the profile or check Settings → Forges."
      : null;
  const sourceEmpty =
    profileForgeEmpty ??
    sourceEmptyMessage({
      catalogLoaded: catalog !== null,
      catalogError,
      status: forgeStatus,
      hostname: emptyHostname,
      cliLabel: cliLabel.label,
      query: sourceQuery,
      searching: search.searching,
      searchError: search.error,
      owners: (catalog?.owners ?? [])
        .filter((owner) => owner.host === host && owner.hostname === (defaultHostInstance?.hostname ?? defaultHostname(host)))
        .map((owner) => owner.login)
    });
  /** Sections that only exist to make a second copy. */
  const cloning = action.kind !== "reveal_existing" && !inPlaceMode;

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
        aria-label="Fork a repository"
      >
        <div className="clone-dialog__title">
          <span className="clone-dialog__icon">
            <GitForkIcon size={17} />
          </span>
          <span>
            <strong>Fork a repository</strong>
            <small>
              Create your own copy, then check it out in {profile.name}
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
          {/* ── Source ─────────────────────────────────────────── */}
          <section className="clone-section">
            <label className="clone-label" htmlFor="fork-source">
              Repository to fork
              {usableHosts.length > 1 && (
                <span className="fork-hosts" role="group" aria-label="Forge">
                  {usableHosts.map((candidate) => (
                    <button
                      type="button"
                      key={candidate}
                      className={`fork-host${host === candidate ? " is-active" : ""}`}
                      aria-pressed={host === candidate}
                      disabled={busy}
                      onClick={() => selectHost(candidate)}
                    >
                      {forgeLabel(candidate)}
                    </button>
                  ))}
                </span>
              )}
            </label>
            <div className="clone-input-wrap">
              <GitForkIcon size={17} />
              <input
                id="fork-source"
                ref={sourceInputRef}
                value={sourceQuery}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                placeholder="Search repositories or enter owner/name…"
                onChange={(event) => {
                  setSourceQuery(event.target.value);
                  setSelectedSource(null);
                  setSubmitError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    setSourceSteered(true);
                    setSourceArrowed(true);
                    setSourceSelection((selection) =>
                      moveCloneSelection(selection, 1, sourceResults.length)
                    );
                  } else if (event.key === "ArrowUp") {
                    event.preventDefault();
                    setSourceSteered(true);
                    setSourceArrowed(true);
                    setSourceSelection((selection) =>
                      moveCloneSelection(selection, -1, sourceResults.length)
                    );
                  } else if (event.key === "Enter") {
                    const repository = cloneRepositoryAtSelection(
                      sourceResults,
                      sourceSelection
                    );
                    // Rows are held while the next query is asked; Enter
                    // takes one only if it answers what is typed, or is the
                    // exact name, or the user arrowed onto it.
                    const answersQuery = search.query === "" || search.query === sourceQuery.trim();
                    const pickable = repository !== undefined && (
                      answersQuery || sourceSteered ||
                      repository.nameWithOwner === exact?.nameWithOwner
                    );
                    if (repository !== undefined && pickable) {
                      event.preventDefault();
                      chooseSource(repository);
                    }
                  }
                }}
              />
              {checking && <span className="clone-input-status">checking…</span>}
            </div>

            <div className="clone-source-results" role="listbox">
              {sourceResults.map((repository, index) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={index === sourceSelection}
                  key={`${repository.host}:${repository.nameWithOwner}`}
                  className={`clone-source-row${
                    index === sourceSelection ? " is-selected" : ""
                  }${
                    selectedSource?.nameWithOwner === repository.nameWithOwner
                      ? " is-picked"
                      : ""
                  }`}
                  disabled={busy}
                  onMouseEnter={() => {
                    setSourceSelection(index);
                    setSourceSteered(true);
                  }}
                  onClick={() => chooseSource(repository)}
                >
                  <span className="clone-source-row__mark" />
                  <span className="clone-source-row__copy">
                    <strong>{repository.nameWithOwner}</strong>
                    <small>{repository.description ?? "Repository"}</small>
                  </span>
                  <RepoIdentityChips repository={repository} />
                </button>
              ))}
              {/* Loading is NOT "unavailable" — see sourceEmptyMessage. The
                  wording lives there so it is covered by a test rather than
                  only by whoever next opens this dialog. */}
              {/* One row tall whatever it holds, as in the Clone dialog: the
                  message clamps to two lines, and a cut one opens its full
                  text as a tooltip. */}
              {sourceResults.length === 0 && !checking && (
                <div
                  className={`clone-empty clone-empty--slot${
                    catalogError === null ? "" : " clone-empty--error"
                  }`}
                  {...clampedTooltip(tip, sourceEmpty ?? "")}
                >
                  <span>{sourceEmpty}</span>
                </div>
              )}
            </div>
            {checkError !== null && (
              <div className="clone-note clone-note--error">{checkError}</div>
            )}
            {action.kind === "blocked" && (
              <div className="clone-submit-error">{action.message}</div>
            )}
            {/* Only while the source is still the seed (`seedIsSource`).
                Search for something else and the checkout this names is no
                longer the one being forked, so the dialog is a plain Fork &
                clone again. */}
            {inPlace !== undefined && inPlaceMode && (
              <div className="fork-in-place">
                <span>
                  <strong>Forking this checkout in place: {inPlace.repoName}</strong>
                  <small>
                    Nothing new is cloned. Your branches and changes stay put;
                    only the remotes change.
                  </small>
                </span>
                <button
                  type="button"
                  className="fork-in-place__link"
                  disabled={busy}
                  onClick={() => {
                    setCloneCopy(true);
                    setSubmitError(null);
                  }}
                >
                  Clone a separate copy instead
                </button>
              </div>
            )}
            {inPlace !== undefined && seedIsSource && !inPlaceMode && (
              <div className="fork-in-place">
                <span>
                  <strong>Already checked out here, as {inPlace.repoName}</strong>
                  <small>
                    You're cloning a second copy. Forking in place keeps this
                    checkout instead: origin moves to your fork and the
                    original stays as upstream.
                  </small>
                </span>
                <button
                  type="button"
                  className="modal__cancel fork-in-place__action"
                  disabled={busy}
                  onClick={() => {
                    setCloneCopy(false);
                    setSubmitError(null);
                  }}
                >
                  Fork in place
                </button>
              </div>
            )}
            {preflight?.existing !== undefined &&
              action.kind !== "blocked" && (
                <div className="fork-existing">
                  <GitForkIcon size={14} />
                  <span>
                    <strong>{preflight.existing.nameWithOwner}</strong>
                    <small>
                      {action.kind === "reveal_existing"
                        ? `Your fork is already checked out at ${action.path}`
                        : inPlaceMode
                          ? "Your fork already exists — nothing new is created, this checkout is pointed at it."
                          : "Your fork already exists — this will clone it."}
                    </small>
                  </span>
                </div>
              )}
          </section>

          {/* ── Fork into ──────────────────────────────────────── */}
          {(action.kind === "fork" || action.kind === "adopt") && (
            <section className="clone-section">
              <label className="clone-label" htmlFor="fork-name">
                Fork into
                <span className="clone-label__hint">
                  accounts you can create repositories in
                </span>
              </label>
              <div className="clone-protocols">
                {targets.map((owner) => (
                  <button
                    type="button"
                    key={owner.login}
                    disabled={busy}
                    className={`clone-protocol${
                      targetOwner?.login === owner.login ? " is-active" : ""
                    }`}
                    onClick={() => setTargetOwner(owner)}
                  >
                    <strong>{owner.login}</strong>
                    <small>{ownerKindLabel(owner)}</small>
                  </button>
                ))}
                {/* One card tall and the row's full width, so accounts
                    arriving replace it rather than move what is below. */}
                {targets.length === 0 && (
                  <div className="clone-empty fork-targets-empty">
                    {ownersLoading || catalog === null
                      ? "Loading accounts…"
                      : `Sign in with the ${cliLabel.label} to choose a fork target.`}
                  </div>
                )}
              </div>
              <div className="clone-input-wrap fork-name-wrap">
                <span className="fork-name-owner">
                  {targetOwner?.login ?? "…"} /
                </span>
                <input
                  id="fork-name"
                  value={forkName}
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    setForkNameTouched(true);
                    setForkName(event.target.value);
                  }}
                />
                {nameProblem === null && forkName !== "" && (
                  <span className={`fork-name-ok${answering ? " is-checking" : ""}`}>
                    {answering ? "checking…" : "name is free"}
                  </span>
                )}
              </div>
              {nameProblem !== null && forkName !== "" && (
                <div className="clone-note clone-note--error">{nameProblem}</div>
              )}
            </section>
          )}

          {/* ── After forking ──────────────────────────────────── */}
          {(action.kind === "fork" || action.kind === "adopt") && (
            <section className="clone-section">
              <div className="clone-label">After forking</div>
              <div className="fork-options">
                <label
                  className={`fork-option${addUpstream ? " is-on" : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={addUpstream}
                    disabled={busy}
                    onChange={(event) => setAddUpstream(event.target.checked)}
                  />
                  <span>
                    <strong>
                      Add an{" "}
                      <code>{checkoutPreflight?.upstreamRemote.name ?? "upstream"}</code>{" "}
                      remote
                      {upstream !== null && (
                        <>
                          {" → "}
                          <code className="fork-option__target">{upstream}</code>
                        </>
                      )}
                    </strong>
                    <small>
                      Fetch and rebase on the original without leaving PwrGit.{" "}
                      <code>origin</code> stays your fork.
                    </small>
                  </span>
                </label>

                {addUpstream && needsUpstreamChoice(preflight) && (
                  <div className="fork-upstream">
                    <div className="fork-upstream__lead">
                      {selectedSource?.nameWithOwner} is itself a fork — which
                      repository should <code>upstream</code> point at?
                    </div>
                    {preflight?.upstreamChoices.map((choice, index) => (
                      <label
                        key={choice.nameWithOwner}
                        className={`fork-upstream__row${
                          upstream === choice.nameWithOwner ? " is-on" : ""
                        }`}
                      >
                        <input
                          type="radio"
                          name="fork-upstream"
                          checked={upstream === choice.nameWithOwner}
                          disabled={busy}
                          onChange={() => setUpstream(choice.nameWithOwner)}
                        />
                        <span>
                          <strong>{choice.nameWithOwner}</strong>
                          <small>
                            {index === 0
                              ? "root repository — the usual answer"
                              : index === preflight.upstreamChoices.length - 1
                                ? "the repository you picked"
                                : "intermediate parent"}
                          </small>
                        </span>
                      </label>
                    ))}
                  </div>
                )}

                {/* Never in place: it is a clone-size saving, and this path
                    clones nothing — see `forkCheckout` in main. */}
                {defaultBranchOnlySupported && !inPlaceMode && (
                  <label
                    className={`fork-option${defaultBranchOnly ? " is-on" : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={defaultBranchOnly}
                      disabled={busy}
                      onChange={(event) =>
                        setDefaultBranchOnly(event.target.checked)
                      }
                    />
                    <span>
                      <strong>Copy the default branch only</strong>
                      <small>
                        A smaller fork —{" "}
                        {/* The CLI is the source host's, not a literal: this
                            block is gated on the `forkDefaultBranchOnly`
                            capability, never on a kind, so any product that
                            sets it would otherwise be shown GitHub's command. */}
                        <code>
                          {forgeProductOrAssumed(sourceHost).cli} repo fork
                          --default-branch-only
                        </code>
                      </small>
                    </span>
                  </label>
                )}
              </div>
            </section>
          )}

          {/* ── What this changes (in place) ───────────────────── */}
          {inPlaceMode && action.kind !== "reveal_existing" && (
            <ForkRemotePlan
              preflight={checkoutPreflight}
              branch={inPlace?.branch ?? null}
              target={
                nameProblem === null && targetOwner !== null
                  ? `${targetOwner.login}/${forkName.trim()}`
                  : null
              }
              upstream={addUpstream ? upstream : null}
              tip={tip}
            />
          )}

          {/* ── Clone with ─────────────────────────────────────── */}
          {cloning && (
            <section className="clone-section">
              <div className="clone-label">Clone with</div>
              <div className="clone-protocols">
                {(["ssh", "https", "cli"] as const).map((candidate) => {
                  const slug =
                    preflight?.target.nameWithOwner ??
                    selectedSource?.nameWithOwner ??
                    "owner/name";
                  const hostname =
                    selectedSource?.hostname ?? defaultHostname(sourceHost);
                  // The instance this fork would actually run against, so an
                  // Enterprise-only sign-in is not told its CLI cannot answer.
                  const disabled =
                    candidate === "cli" &&
                    !forgeCanAnswerDialog(forgeStatus, hostname);
                  const detail =
                    candidate === "ssh"
                      ? `git@${hostname}:${slug}.git`
                      : candidate === "https"
                        ? `https://${hostname}/${slug}.git`
                        : cliLabel.detail(slug);
                  return (
                    <button
                      type="button"
                      key={candidate}
                      disabled={busy || disabled}
                      className={`clone-protocol${
                        protocol === candidate ? " is-active" : ""
                      }`}
                      /* See CloneRepoDialog: the unavailable reason goes in
                         the name as well as the card, and `detail` stays a
                         card because it ellipsises. */
                      aria-label={
                        disabled
                          ? `${cliLabel.label} — unavailable, ${cliLabel.label} must be installed and signed in`
                          : undefined
                      }
                      {...hoverTooltip(
                        tip,
                        disabled
                          ? `${cliLabel.label} must be installed and signed in`
                          : detail
                      )}
                      onClick={() => setProtocol(candidate)}
                    >
                      <strong>
                        {candidate === "ssh"
                          ? "SSH"
                          : candidate === "https"
                            ? "HTTPS"
                            : cliLabel.label}
                      </strong>
                      <small>{detail}</small>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* ── Destination ────────────────────────────────────── */}
          {cloning && (
            <section className="clone-section">
              {noFolder ? (
                <NoFolderDestination
                  name="fork-new-root"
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
              <label className="clone-label" htmlFor="fork-destination">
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
                  id="fork-destination"
                  ref={destinationInputRef}
                  value={destinationQuery}
                  disabled={busy || selectedSource === null}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Type to find a root or nested prefix…"
                  onChange={(event) => {
                    setDestinationQuery(event.target.value);
                    setSelectedDestination(null);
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
                      event.preventDefault();
                      void submit();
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
                    disabled={busy || selectedSource === null}
                    /* The full path as the option's NAME, where the row's own
                       text is a `root/relative/` label whose basename repeats
                       across registered roots. That ambiguity was why the path
                       was sitting in a `title` — an attribute no screen reader
                       reads off a named button, and no keyboard user can open. */
                    aria-label={`${destination.path} — ${destinationMeta(destination)}`}
                    {...destinationTip(destination)}
                    // See CloneRepoDialog: merged, not spread over, because a
                    // later `onMouseEnter` would silently win.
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
              </div>
                </>
              )}
            </section>
          )}

          {submitError !== null && (
            <div className="clone-submit-error">{submitError}</div>
          )}
        </div>

        {busy && progress !== null && (
          <div className="clone-progress" aria-live="polite">
            <div className="clone-progress__status">
              <strong>{FORK_PROGRESS_LABELS[progress.phase]}</strong>
              {progress.percent !== null && <span>{progress.percent}%</span>}
            </div>
            <div
              className={`clone-progress__track${
                progress.percent === null ? " is-indeterminate" : ""
              }`}
              role="progressbar"
              aria-label={FORK_PROGRESS_LABELS[progress.phase]}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progress.percent ?? undefined}
            >
              <span
                style={{
                  width:
                    progress.percent === null
                      ? undefined
                      : `${progress.percent}%`
                }}
              />
            </div>
            <div className="clone-progress__metrics">
              {progress.bytesReceived !== undefined && (
                <span>{progress.bytesReceived} transferred</span>
              )}
              {progress.transferRate !== undefined && (
                <span>{progress.transferRate}</span>
              )}
            </div>
          </div>
        )}

        <div className="clone-dialog__foot">
          <span>↑↓ navigate</span>
          <span>↵ select / fork</span>
          <span className="clone-dialog__spacer" />
          <button
            type="button"
            className="modal__cancel"
            disabled={canceling || progress?.phase === "indexing"}
            onClick={() => void cancel()}
          >
            {canceling
              ? "Canceling…"
              : progress?.phase === "indexing"
                ? "Finishing…"
                : "Cancel"}
          </button>
          <button
            type="button"
            className="modal__create clone-dialog__submit"
            disabled={submitDisabled}
            onClick={() => void submit()}
          >
            {busy && typeof progress?.percent === "number"
              ? `${FORK_PROGRESS_LABELS[progress.phase]} ${progress.percent}%…`
              : busy
                ? `${FORK_PROGRESS_LABELS[progress?.phase ?? "starting"]}…`
                : action.label}
          </button>
        </div>
      </div>
      {tip.tooltipNode}
    </div>
  );
}
