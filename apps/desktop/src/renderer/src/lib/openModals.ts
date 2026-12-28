import type { RefObject } from "react";

/**
 * Which modal surfaces are open in this window, in the order they opened.
 *
 * Every dialog used to pick its own place: they all share
 * `.overlay-backdrop`'s z-index, so the one mounted later in the document
 * painted on top whichever opened first, and a window-level command had no way
 * to ask whether one was up. ⌘K over Clone opened the palette *under* Clone and
 * gave it the keyboard. Two rules come from this list instead:
 *
 * - **A command that is not about the open dialog stands down**
 *   (`isModalOpen`, `whenNoModal`).
 * - **A dialog that opens anyway goes on top**: a confirm, say, or the SSH
 *   recovery a fetch asked for (`useModalLayer`).
 */
export type ModalLayer = {
  surfaceRef: RefObject<HTMLElement | null>;
  /** False for a click-away popover: modal to the keyboard, but no scrim. */
  covers: boolean;
};

const openModals: ModalLayer[] = [];
const listeners = new Set<() => void>();
let notifying = false;

/**
 * Coalesced to a microtask: one dialog handing off to another closes and opens
 * in a single commit, and the instant between the two is not "no dialog".
 */
function notify(): void {
  if (notifying) return;
  notifying = true;
  queueMicrotask(() => {
    notifying = false;
    for (const listener of [...listeners]) listener();
  });
}

/** For `useModalLayer` only. Returns the unregister. */
export function registerModal(layer: ModalLayer): () => void {
  openModals.push(layer);
  notify();
  return () => {
    openModals.splice(openModals.indexOf(layer), 1);
    notify();
  };
}

/** The open surfaces that cover the window, oldest first. */
export function coveringSurfaces(): HTMLElement[] {
  return openModals.flatMap(({ surfaceRef, covers }) =>
    !covers || surfaceRef.current === null ? [] : [surfaceRef.current]
  );
}

/** Called after the set of open modals changes, once per commit. */
export function subscribeModals(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * A dialog is up, so the window behind it must not change: no palette, no
 * history step, no menu command, no reveal.
 */
export function isModalOpen(): boolean {
  return openModals.length > 0;
}

/** Whether `surface` is the newest modal, the one the user is looking at. */
export function isTopModal(surface: HTMLElement | null): boolean {
  return surface !== null && openModals.at(-1)?.surfaceRef.current === surface;
}

/** Open, but with a newer modal on top of it. */
export function isCoveredModal(surface: HTMLElement | null): boolean {
  return (
    surface !== null &&
    !isTopModal(surface) &&
    openModals.some(({ surfaceRef }) => surfaceRef.current === surface)
  );
}

/**
 * Run `callback` once no modal is open: now, or when the last one closes. For
 * work the user asked for that finishes while they are in a dialog. Returns a
 * cancel.
 */
export function whenNoModal(callback: () => void): () => void {
  if (!isModalOpen()) {
    callback();
    return () => undefined;
  }
  const stop = subscribeModals(() => {
    if (isModalOpen()) return;
    stop();
    callback();
  });
  return stop;
}
