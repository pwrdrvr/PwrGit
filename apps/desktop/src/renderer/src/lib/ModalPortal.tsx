import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * Lifts a dialog out of a pane that can be hidden while it is mounted.
 *
 * The worktree view and the lineage stay mounted with `display: none` under a
 * change request or a diff. A dialog opened there by a reply that lands late (a
 * fetch asking for SSH) drew nothing, yet still held Tab, Escape and every
 * window command. Mounted in `.app` it is drawn, and it keeps the app's font
 * and selection rules.
 */
export function ModalPortal({ children }: { children: ReactNode }) {
  // Resolved once: changing hosts would remount an open dialog. A component
  // rendered on its own (a test, a harness) has no `.app` and stays in place.
  const [host] = useState(() =>
    typeof document === "undefined" ? null : document.querySelector(".app")
  );
  return host === null ? children : createPortal(children, host);
}
