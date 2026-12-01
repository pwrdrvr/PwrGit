import { useEffect, useState } from "react";
import type { ForgeStatus } from "@pwrgit/shared";
import { dispatch, subscribe } from "../../lib/pwrgit";

/**
 * How often a surface that is waiting on a terminal-side install or sign-in
 * asks main to re-examine its probe: Settings → Forges and Setup › Forges.
 *
 * Something has to ask: main never probes on its own, so without a tick
 * `forge:statusChanged` would have nothing to announce. Main answers from cache
 * until its own TTL says to probe — a minute while no forge can be read, five
 * once any is connected — so most ticks spawn nothing, and a tick alone can
 * take that long to notice. Both surfaces also refresh host enumeration and
 * credentials on entry, window focus, and Re-check.
 */
export const FORGE_RECHECK_MS = 30_000;

/** Minimum time between automatic checks triggered by window focus. */
export const FORGE_FOCUS_RECHECK_MIN_MS = 5_000;

/**
 * Every product's probe, kept current for as long as the caller is mounted.
 *
 * One read on mount, and pushes after that. Main answers `forge:status` from
 * its own cache and never probes on its own, so this costs a single IPC per
 * mount and nothing at all thereafter — the re-checking tick belongs to
 * Settings → Forges, which is the pane a reader sits on while they run
 * `gh auth login` in a terminal. Anywhere else reads what the last probe said.
 *
 * `undefined` means no probe has answered yet, and callers must render it as
 * "we do not know" rather than as a state a forge is in. A failed read leaves
 * it `undefined` for the same reason: the Settings nav has no room to explain a
 * read error, and a dot that guesses is worse than one that is absent. The
 * Forges pane does its own read and reports its own failures — see
 * `ForgesSettings.tsx`, which needs the hosts, the tick and the Re-check button
 * this deliberately does not have.
 */
export function useForgeStatuses(): ForgeStatus[] | undefined {
  const [forges, setForges] = useState<ForgeStatus[] | undefined>();

  useEffect(() => {
    let live = true;
    // A push is newer than the read below by definition, and subscribing first
    // is what keeps one that lands mid-read from being overwritten by it —
    // main pushes on change, so the lost update would persist until the next.
    let pushed = false;
    const unsubscribe = subscribe("forge:statusChanged", ({ forges: next }) => {
      pushed = true;
      setForges(next);
    });
    void dispatch("forge:status", undefined)
      .then((result) => {
        if (!live || pushed || !result.ok) return;
        setForges(result.value.forges);
      })
      // Swallowed, not merely ignored: a rejection escaping a floating promise
      // is an unhandled rejection, which the app reports as a crash. There is
      // nothing to say here — see the note above on why a failed read stays
      // `undefined`.
      .catch(() => {});
    return () => {
      live = false;
      unsubscribe();
    };
  }, []);

  return forges;
}
