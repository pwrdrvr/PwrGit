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

  // Only the newest read may write: a toggle's re-read and an event's can
  // cross, and the older answer must not win.
  const generation = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async (): Promise<void> => {
    const stamp = ++generation.current;
    setLoading(true);
    const result = await dispatch("repo:trackedBranches", { repoId });
    if (!mounted.current || stamp !== generation.current) return;
    setLoading(false);
    setLoaded(true);
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    setError(null);
    setListed(
      Array.isArray(result.value)
        ? sortWatched(
            result.value.map(({ remote, branch }) => ({ remote, branch }))
          )
        : []
    );
  }, [repoId]);

  useEffect(() => {
    if (!enabled) return;
    void load();
    return subscribe("repo:trackedBranchesChanged", (event) => {
      if (event.profileId === profileId && event.repoId === repoId) {
        void load();
      }
    });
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
      setOverrides((current) => new Map(current).set(key, { watched, on }));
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
      } else {
        await load();
      }
      if (!mounted.current) return;
      setOverrides((current) => {
        // A later toggle of the same branch owns the override now.
        if (current.get(key)?.on !== on) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    },
    [load, repoId]
  );

  return { rows, loaded, loading, error, isWatched, setWatched };
}
