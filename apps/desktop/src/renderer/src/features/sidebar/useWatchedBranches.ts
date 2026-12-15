import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { showErrorToast } from "../../lib/toast";
import {
  applyWatchOverrides,
  sortWatched,
  watchedRefName,
  watchKey,
  WATCH_COPY,
  type WatchedBranch
} from "./watched-branches";

export type WatchedBranches = {
  /** Main's list with pending toggles folded in, sorted. */
  rows: WatchedBranch[];
  /** True once the first read has answered (ok or not). */
  loaded: boolean;
  loading: boolean;
  error: string | null;
  isWatched: (remote: string, branch: string) => boolean;
  setWatched: (watched: WatchedBranch, on: boolean) => Promise<void>;
};

/**
 * The repository's watched remote branches (`repo:trackedBranches`).
 *
 * The list is the user's own choice and small, so it is read whole and the
 * Watched tab filters it here; the same read answers "is this row watched?"
 * for the eye on every Branches and Remotes row. A toggle shows at once and is
 * dropped when the re-read list arrives, as a branch pin is; main announces
 * changes made anywhere else with `repo:trackedBranchesChanged`.
 */
export function useWatchedBranches({
  repoId,
  profileId,
  enabled = true
}: {
  repoId: string;
  profileId: string;
  enabled?: boolean;
}): WatchedBranches {
  const [listed, setListed] = useState<WatchedBranch[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string | null>(null);
  const [overrides, setOverrides] = useState<
    ReadonlyMap<string, { watched: WatchedBranch; on: boolean }>
  >(new Map());

  // A burst during a read needs just one trailing read. All writers wait
  // for the same up-to-date snapshot before dropping optimistic changes.
  const active = useRef<{ again: boolean; done: Promise<void> } | null>(null);
  const load = useCallback((): Promise<void> => {
    if (active.current) {
      active.current.again = true;
      return active.current.done;
    }
    const pass = { again: false, done: Promise.resolve() };
    active.current = pass;
    setLoading(true);
    pass.done = (async () => {
      try {
        do {
          pass.again = false;
          const result = await dispatch("repo:trackedBranches", { repoId, includeTrackingRefs: true });
          if (active.current !== pass) return;
          if (pass.again) continue;
          setLoaded(true);
          if (!result.ok) {
            setError(result.error.message);
            return;
          }
          setError(null);
          setListed(Array.isArray(result.value) ? sortWatched(result.value) : []);
        } while (pass.again);
      } finally {
        if (active.current === pass) {
          active.current = null;
          setLoading(false);
        }
      }
    })();
    return pass.done;
  }, [repoId]);

  const scope = useRef<typeof load | undefined>(load);
  useEffect(() => {
    if (!enabled) return;
    scope.current = load;
    void load();
    const unsubscribe = subscribe("repo:trackedBranchesChanged", (event) => {
      if (event.profileId === profileId && event.repoId === repoId) {
        void load();
      }
    });
    return () => {
      unsubscribe();
      active.current = null;
      scope.current = undefined;
    };
  }, [enabled, load, profileId, repoId]);

  const rows = useMemo(
    () => applyWatchOverrides(listed, overrides),
    [listed, overrides]
  );
  const keys = useMemo(
    () => new Set(rows.map((row) => watchKey(row.remote, row.branch))),
    [rows]
  );
  const isWatched = useCallback(
    (remote: string, branch: string) => keys.has(watchKey(remote, branch)),
    [keys]
  );

  const setWatched = useCallback(
    async (watched: WatchedBranch, on: boolean): Promise<void> => {
      const key = watchKey(watched.remote, watched.branch);
      // A newly added watch has no verified checkout destination until the read returns.
      const intent = { watched: { ...watched, trackingRef: null }, on };
      setOverrides((current) => new Map(current).set(key, intent));
      const result = await dispatch("repo:setBranchTracking", {
        repoId,
        remote: watched.remote,
        branch: watched.branch,
        tracked: on
      });
      if (!result.ok) {
        showErrorToast({
          title: WATCH_COPY.setFailed(on, watchedRefName(watched)),
          message: result.error.message,
          subject: { repoId }
        });
      } else if (scope.current === load) {
        await load();
      }
      if (scope.current !== load) return;
      setOverrides((current) => {
        // A later toggle of the same branch owns the override now.
        if (current.get(key) !== intent) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    },
    [load, repoId]
  );

  return { rows, loaded, loading, error, isWatched, setWatched };
}
