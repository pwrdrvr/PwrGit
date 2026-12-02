import { useCallback, useEffect, useRef, useState } from "react";
import type { AutomaticSyncPause } from "@pwrgit/shared";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { dismissToastKey, showErrorToast, showInfoToast } from "../../lib/toast";
import {
  PAUSE_MANUAL_SYNC_NOTE,
  cpuSecondsLabel,
  emptyPauseView,
  foldPauseEvent,
  hydratePauseView,
  pauseCommandLabel,
  pauseOperationLabel,
  resumedPauseView,
  type PauseView
} from "./automatic-sync-pauses";

const NO_PAUSES: ReadonlyMap<string, AutomaticSyncPause> = new Map();

export function pauseToastKey(repoId: string): string {
  return `automatic-sync-pause:${repoId}`;
}

/** The one alert for a pause main just recorded. Sticky: the condition holds
 *  until the reader resumes, and the row's badge is where it lives after. */
function announcePause(pause: AutomaticSyncPause): void {
  showInfoToast({
    key: pauseToastKey(pause.repoId),
    title: "Scheduled sync paused",
    message: `Git used significant CPU while syncing ${pause.repoName}, so PwrGit stopped fetching and pulling it on a schedule. ${PAUSE_MANUAL_SYNC_NOTE} Resume from the Paused badge on its row.`,
    facts: [
      { label: "CPU time", value: cpuSecondsLabel(pause.cpuMs) },
      { label: "Busiest", value: pauseCommandLabel(pause) },
      { label: "During", value: pauseOperationLabel(pause) }
    ],
    subject: { repoId: pause.repoId },
    sticky: true,
    layout: "stacked"
  });
}

/**
 * Main's scheduled-sync pauses for this window's profile: hydrated on mount
 * (so a pause survives restart on screen as it does in the database), kept
 * live by `remote:automaticSyncPauseChanged`, and announced once per trip.
 */
export function useAutomaticSyncPauses(profileId: string | null): {
  pauses: ReadonlyMap<string, AutomaticSyncPause>;
  pause: (repoId: string) => void;
  resume: (repoId: string) => void;
} {
  const [view, setView] = useState<PauseView | null>(null);
  const viewRef = useRef<PauseView | null>(null);
  const apply = useCallback((next: PauseView | null) => {
    viewRef.current = next;
    setView(next);
  }, []);

  useEffect(() => {
    if (profileId === null) {
      apply(null);
      return;
    }
    let live = true;
    let listRequest = 0;
    apply(emptyPauseView(profileId));
    // Subscribe before asking, so nothing falls between the list and the
    // first event.
    const off = subscribe("remote:automaticSyncPauseChanged", (event) => {
      const current = viewRef.current;
      if (!live || current === null) return;
      const { view: next, alert } = foldPauseEvent(current, event);
      if (next === current) return;
      apply(next);
      if (alert !== null) announcePause(alert);
      else if (event.pause === null) dismissToastKey(pauseToastKey(event.repoId));
    });
    const refresh = () => {
      const current = viewRef.current;
      if (!live || current === null) return;
      const request = ++listRequest;
      apply({ ...current, sinceRequest: new Map() });
      void dispatch("remote:listAutomaticSyncPauses", { profileId }).then((result) => {
        const latest = viewRef.current;
        if (!live || request !== listRequest || latest === null) return;
        apply(result.ok ? hydratePauseView(latest, result.value.pauses) : { ...latest, sinceRequest: null });
      });
    };
    const offVisibility = subscribe("repo:changed", (event) => {
      if (event.profileId === profileId && event.visibilityChanged === true) refresh();
    });
    refresh();
    return () => {
      live = false;
      off();
      offVisibility();
    };
  }, [apply, profileId]);

  const pause = useCallback(
    (repoId: string) => {
      if (profileId === null || viewRef.current?.pauses.has(repoId)) return;
      void dispatch("remote:pauseAutomaticSync", { profileId, repoId }).then(
        (result) => {
          if (!result.ok) {
            showErrorToast({
              title: "Couldn’t pause scheduled sync",
              message: result.error.message,
              subject: { repoId }
            });
            return;
          }
          const created = result.value.pause;
          const current = viewRef.current;
          if (created === null || current === null || current.profileId !== profileId) return;
          const { view: next } = foldPauseEvent(current, {
            profileId,
            repoId,
            pause: created
          });
          if (next !== current) apply(next);
        }
      );
    },
    [apply, profileId]
  );

  const resume = useCallback(
    (repoId: string) => {
      const resumed = viewRef.current?.pauses.get(repoId);
      if (profileId === null || resumed === undefined) return;
      void dispatch("remote:resumeAutomaticSync", { profileId, repoId }).then(
        (result) => {
          if (!result.ok) {
            showErrorToast({
              title: "Couldn’t resume scheduled sync",
              message: result.error.message,
              subject: { repoId }
            });
            return;
          }
          // Resumed here, or elsewhere first: main holds no pause from this
          // trip now. A newer pause that raced the reply stays on screen.
          const current = viewRef.current;
          if (current === null || current.profileId !== profileId) return;
          const next = resumedPauseView(current, resumed);
          if (next === current) return;
          apply(next);
          dismissToastKey(pauseToastKey(repoId));
        }
      );
    },
    [apply, profileId]
  );

  return { pauses: view?.pauses ?? NO_PAUSES, pause, resume };
}
