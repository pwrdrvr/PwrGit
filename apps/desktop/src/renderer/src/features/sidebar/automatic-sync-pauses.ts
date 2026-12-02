import type { AutomaticSyncPause, EventPayload } from "@pwrgit/shared";

export type AutomaticSyncPauseEvent = EventPayload<"remote:automaticSyncPauseChanged">;

/**
 * This window's view of main's scheduled-sync pauses, for one profile.
 *
 * Hydration and live events race: the window subscribes, then asks for the
 * list, and a pause or resume can land on either side of main's snapshot. An
 * event is main's newest word on its repository, so one received after the
 * request went out outranks whatever the list says about that repository.
 */
export type PauseView = {
  profileId: string;
  pauses: ReadonlyMap<string, AutomaticSyncPause>;
  /** Null once the list has landed. Before then, the newest event per
   *  repository since the request went out, a resume included. */
  sinceRequest: ReadonlyMap<string, AutomaticSyncPause | null> | null;
};

export function emptyPauseView(profileId: string): PauseView {
  return { profileId, pauses: new Map(), sinceRequest: new Map() };
}

function withPause(
  pauses: ReadonlyMap<string, AutomaticSyncPause>,
  repoId: string,
  pause: AutomaticSyncPause | null
): ReadonlyMap<string, AutomaticSyncPause> {
  if (pause === null && !pauses.has(repoId)) return pauses;
  const next = new Map(pauses);
  if (pause === null) next.delete(repoId);
  else next.set(repoId, pause);
  return next;
}

/** The list main answered with. Events seen since the request still win. */
export function hydratePauseView(
  view: PauseView,
  list: readonly AutomaticSyncPause[]
): PauseView {
  if (view.sinceRequest === null) return view;
  let pauses: ReadonlyMap<string, AutomaticSyncPause> = new Map(
    list.map((pause) => [pause.repoId, pause])
  );
  for (const [repoId, pause] of view.sinceRequest) {
    pauses = withPause(pauses, repoId, pause);
  }
  return { ...view, pauses, sinceRequest: null };
}

/**
 * Fold one `remote:automaticSyncPauseChanged`. Another profile's event is
 * not this window's: it changes nothing and raises nothing.
 *
 * `alert` is the pause to announce. Main emits a pause only on the
 * transition into it, so this is once per trip; a pause the window already
 * shows (a duplicate delivery) is not announced twice, and neither is one
 * that only arrives through hydration after a restart.
 */
export function foldPauseEvent(
  view: PauseView,
  event: AutomaticSyncPauseEvent
): { view: PauseView; alert: AutomaticSyncPause | null } {
  if (event.profileId !== view.profileId) return { view, alert: null };
  const alert =
    event.pause !== null &&
    event.pause.source !== "manual" &&
    !view.pauses.has(event.repoId)
      ? event.pause
      : null;
  const sinceRequest =
    view.sinceRequest === null
      ? null
      : new Map(view.sinceRequest).set(event.repoId, event.pause);
  return {
    view: {
      ...view,
      pauses: withPause(view.pauses, event.repoId, event.pause),
      sinceRequest
    },
    alert
  };
}

/**
 * A resume main confirmed, for the pause the reader resumed. Main's event
 * says the same and folds to the same view; this covers a reply that lands
 * first. It clears only that pause: if Git tripped the budget again between
 * main's resume and this reply, the newer pause (a later `pausedAtMs`) is
 * main's state now and stays.
 */
export function resumedPauseView(
  view: PauseView,
  resumed: AutomaticSyncPause
): PauseView {
  const current = view.pauses.get(resumed.repoId);
  if (current === undefined || current.pausedAtMs !== resumed.pausedAtMs) return view;
  return foldPauseEvent(view, {
    profileId: view.profileId,
    repoId: resumed.repoId,
    pause: null
  }).view;
}

/** "18.4 CPU-seconds": seconds of one core, as docs/resource-usage.md
 *  explains the budget. */
export function cpuSecondsLabel(cpuMs: number): string {
  const seconds = cpuMs / 1000;
  return `${seconds >= 100 ? Math.round(seconds) : seconds.toFixed(1)} CPU-seconds`;
}

export function pauseOperationLabel(pause: AutomaticSyncPause): string {
  return pause.mode === "fetch" ? "Scheduled fetch" : "Scheduled pull";
}

export function pauseCommandLabel(pause: AutomaticSyncPause): string {
  return pause.command === "" ? "git" : `git ${pause.command}`;
}

export const PAUSE_MANUAL_SYNC_NOTE =
  "Fetch and Pull still work when you run them yourself.";
