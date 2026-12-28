import { useEffect, useRef, useState } from "react";
import type { WorktreeState } from "@pwrgit/shared";
import { dispatch, subscribe } from "../lib/pwrgit";
import { samePayload } from "../lib/samePayload";

/**
 * Fetch (and keep fresh) the selected worktree's state. Activating it sets the
 * deep working-tree watch in main; `worktree:changed` events trigger a re-read.
 * The first read is served from cache (no blocking git on the click path).
 */
export function useWorktreeState(
  worktreeId: string | null
): WorktreeState | null {
  const [state, setState] = useState<WorktreeState | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    if (worktreeId === null) {
      if (stateRef.current !== null) {
        stateRef.current = null;
        setState(null);
      }
      return;
    }
    let active = true;
    let request = 0;
    const load = (): void => {
      const mine = ++request;
      // `worktree:activate` on mount and the publisher of `worktree:changed`
      // already ran the refresh — read the updated SQLite snapshot without
      // kicking off a duplicate compute loop.
      void dispatch("worktree:getState", { worktreeId, refresh: false }).then((r) => {
        if (!active || mine !== request || !r.ok) return;
        if (samePayload(stateRef.current, r.value)) return;
        stateRef.current = r.value;
        setState(r.value);
      });
    };
    void dispatch("worktree:activate", { worktreeId });
    load();
    const off = subscribe("worktree:changed", (payload) => {
      if (payload.worktreeId === worktreeId) load();
    });
    return () => {
      active = false;
      off();
    };
  }, [worktreeId]);

  // Until the newly selected worktree answers, and if it never does, the last
  // one's state is still held here. It is not this one's to show.
  return state?.worktreeId === worktreeId ? state : null;
}
