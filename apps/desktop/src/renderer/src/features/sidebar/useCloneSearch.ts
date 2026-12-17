import { useEffect, useRef, useState } from "react";
import type { CloneCatalog, CloneRepository, CloneSearchSkip, ForgeKind, ProfileId } from "@pwrgit/shared";
import { dispatch, subscribe } from "../../lib/pwrgit";

/** CLI enumeration can finish after the initial catalog read. Refresh both
 * host status and indexed owners, and keep the newest request's answer. */
export function useCloneCatalog(profileId: ProfileId, initial?: CloneCatalog) {
  const [catalog, setCatalog] = useState<CloneCatalog | null>(initial ?? null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  useEffect(() => {
    let revision = 0;
    const read = async () => {
      const requested = ++revision;
      const result = await dispatch("repo:cloneCatalog", { profileId });
      if (requested !== revision) return;
      if (result.ok) setCatalog(result.value);
      setCatalogError(result.ok ? null : result.error.message);
    };
    const stopStatus = subscribe("forge:statusChanged", () => { void read(); });
    const stopProfile = subscribe("profile:changed", () => { void read(); });
    // Read even with a catalog handed in: a sign-in change between that
    // answer and these subscriptions would otherwise go unseen.
    void read();
    return () => {
      ++revision;
      stopStatus();
      stopProfile();
    };
  }, [profileId]);
  return { catalog, catalogError };
}

/** How long the box has to settle before a forge is asked anything.
 *
 *  This is the whole point of the hook. Repository search is a network round
 *  trip, so it happens on settled input and nowhere else — never on mount.
 *  The clone dialog used to load every known owner's repositories as it
 *  opened, one CLI call per account, and spent ten seconds on "Loading
 *  repositories…" before the user had typed a character. */
const SEARCH_DEBOUNCE_MS = 300;

/** Refusals the dialogs already explain from `catalog.forges`, in wording that
 *  names the command that fixes them. Repeating the service's version of the
 *  same message in the results list says it twice. */
/** Codes that mean "the forge could not be asked", as opposed to "it answered
 *  no". A switched-off host belongs here for the same reason a missing CLI does:
 *  nothing was looked up, so an unverified row is the honest result.
 *
 *  Exported because `CloneRepoDialog` keys the same fallback off the same codes;
 *  two copies drifted the moment a third code existed. */
export const FORGE_UNASKED_CODES: ReadonlySet<string> = new Set([
  "forge_cli_missing",
  "forge_login_required",
  "forge_host_off",
  // A host no CLI is signed in to and nobody has named in Settings → Forges,
  // so PwrGit cannot say which forge runs there. There is no API to confirm
  // the repository with, but `git clone git@host:slug.git` still works — which
  // is exactly what the unverified placeholder offers.
  "unsupported_host"
]);

export type CloneSearch = {
  repositories: CloneRepository[];
  /** The query `repositories` answered. Rows are ranked against it, not the
   *  live box, so a stale list held through the next request keeps its order
   *  instead of reshuffling under the pointer on every keystroke. */
  query: string;
  /** The exact query + scope key `repositories` (or `error`) answered.
   *  Compared synchronously on render so a scope or query change is never read
   *  as settled for a single frame before the search effect runs. */
  answeredKey: string;
  /** True from the keystroke, not from the request — the gap is the debounce,
   *  and a box that looks idle during it reads as "found nothing". */
  searching: boolean;
  error: string | null;
  /** Instances the answered All search asked that failed, so the dialog can
   *  say what was not searched rather than let a missing row read as "does
   *  not exist". Held with the rows it came with. */
  skipped: CloneSearchSkip[];
};

export function cloneSearchKey(input: {
  query: string;
  host: ForgeKind | "all";
  hostname?: string | undefined;
  instanceSet?: string | undefined;
}): string {
  return `${input.host}|${input.hostname ?? ""}|${input.instanceSet ?? ""}|${input.query.trim()}`;
}

const IDLE: CloneSearch = {
  repositories: [],
  query: "",
  answeredKey: "",
  searching: false,
  error: null,
  skipped: []
};

/**
 * Repositories matching what is in the search box, from the forge's own
 * search, on debounced input.
 *
 * `enabled` is false until the dialog knows a forge can answer, so a machine
 * with no CLI never spends a round trip to be told to install one.
 *
 * While a new answer is on its way the previous rows stay (`searching` says
 * they are stale). Clearing them per keystroke collapsed the results box and
 * moved every section below it twice per request. A scope narrowed to one
 * instance keeps only that instance's rows, which are still true answers.
 *
 * `instanceSet` is every instance an All search asks, as `host|hostname`
 * joined by commas. Held rows from an instance that has left it (signed out
 * or switched off while the dialog was open) are dropped, held or not: a row
 * nothing would answer for again is not a result.
 *
 * `hold` keeps the last answer and asks nothing: the user picked a row, and
 * the rows beside it stay so a wrong pick between two same-named
 * repositories is one click away rather than a fresh search.
 */
export function useCloneSearch(input: {
  profileId: ProfileId;
  query: string;
  host: ForgeKind | "all";
  hostname?: string | undefined;
  instanceSet?: string | undefined;
  enabled: boolean;
  hold?: boolean;
  /** Ask main to mark rows with the viewer's forks (Clone draws them). */
  viewerForks?: boolean;
}): CloneSearch {
  const { profileId, query, host, hostname, instanceSet, enabled, hold = false, viewerForks = false } = input;
  const trimmed = query.trim();
  const requestKey = cloneSearchKey({ query: trimmed, host, hostname, instanceSet });
  const scopedKey = `${profileId}|${requestKey}`;
  const [state, setState] = useState<CloneSearch>(IDLE);
  const answeredScopedKeyRef = useRef("");

  useEffect(() => {
    const asked = hostname !== undefined
      ? new Set([hostname])
      : instanceSet === undefined
        ? null
        : new Set(instanceSet.split(",").filter(Boolean).map((entry) => entry.slice(entry.indexOf("|") + 1)));
    const keep = <T extends { hostname: string }>(rows: T[]) =>
      asked === null ? rows : rows.filter((row) => asked.has(row.hostname));
    if (hold && trimmed !== "") {
      if (answeredScopedKeyRef.current !== scopedKey) {
        answeredScopedKeyRef.current = "";
      }
      setState((current) => {
        const rows = keep(current.repositories);
        const skipped = keep(current.skipped);
        return !current.searching && rows.length === current.repositories.length &&
          skipped.length === current.skipped.length
          ? current
          : { ...current, repositories: rows, skipped, searching: false };
      });
      return;
    }
    if (!enabled || trimmed === "") {
      answeredScopedKeyRef.current = "";
      setState(IDLE);
      return;
    }
    // If `hold` just released back to the exact query/scope/profile already
    // answered (without dropping rows or starting another search), keep the
    // settled answer instead of flashing `searching: true` and re-asking.
    if (answeredScopedKeyRef.current === scopedKey) {
      return;
    }
    answeredScopedKeyRef.current = "";
    setState((current) => ({
      repositories: keep(current.repositories),
      query: current.query,
      answeredKey: current.answeredKey,
      searching: true,
      error: null,
      skipped: keep(current.skipped)
    }));
    let active = true;
    const timeout = window.setTimeout(() => {
      void dispatch("repo:searchCloneSources", {
        profileId,
        query: trimmed,
        host,
        ...(hostname === undefined ? {} : { hostname }),
        ...(viewerForks ? { viewerForks: true } : {})
      }).then((result) => {
        if (!active) return;
        answeredScopedKeyRef.current = scopedKey;
        if (result.ok) {
          setState({
            repositories: result.value.repositories,
            query: trimmed,
            answeredKey: requestKey,
            searching: false,
            error: null,
            skipped: result.value.skipped
          });
        } else {
          setState({
            repositories: [],
            query: trimmed,
            answeredKey: requestKey,
            searching: false,
            error: host !== "all" && FORGE_UNASKED_CODES.has(result.error.code)
              ? null
              : result.error.message,
            skipped: []
          });
        }
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      active = false;
      window.clearTimeout(timeout);
    };
  }, [profileId, trimmed, requestKey, scopedKey, host, hostname, instanceSet, enabled, hold, viewerForks]);

  return state;
}
