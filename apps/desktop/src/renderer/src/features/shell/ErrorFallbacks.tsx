import { useEffect, useRef } from "react";
import { WindowControls } from "../chrome/WindowControls";
import { CloseButton } from "../../lib/CloseButton";
import { errorSummary } from "../../lib/ErrorBoundary";
import { dispatch } from "../../lib/pwrgit";

const openLogs = (): void => {
  void dispatch("logs:openWindow", undefined).catch(() => undefined);
};

/**
 * What a main-column pane (diff, file details) shows in place of itself when
 * it threw while rendering. It keeps the pane's head and its close button, so
 * the reader leaves the way they would have from the pane itself — Escape
 * included, scoped to focus being inside, as DiffPane scopes its own.
 */
export function PaneErrorFallback({
  title,
  error,
  hidden = false,
  onRetry,
  onClose
}: {
  title: string;
  error: unknown;
  hidden?: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const paneRef = useRef<HTMLDivElement>(null);
  // Focus came from inside the pane that just unmounted; without this it
  // falls to <body> and Escape would have nothing to land on.
  useEffect(() => {
    if (!hidden) paneRef.current?.focus({ preventScroll: true });
  }, [hidden]);
  // DiffPane's Escape contract, not an element handler: a window listener,
  // scoped to focus inside, deferred a tick so a hover card the keyboard
  // summoned (the close button's own) can claim the key first.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (paneRef.current?.contains(document.activeElement) !== true) return;
      window.setTimeout(() => {
        if (!event.defaultPrevented) onClose();
      }, 0);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="diff-pane pane-error"
      ref={paneRef}
      tabIndex={-1}
      style={hidden ? { display: "none" } : undefined}
    >
      <div className="diff-pane__head">
        <div className="diff-pane__row">
          <span className="diff-pane__scope">{title}</span>
          <CloseButton onClose={onClose} />
        </div>
      </div>
      <div className="pane-error__body" role="alert">
        <p className="pane-error__title">This pane hit an error</p>
        <p className="pane-error__detail">{errorSummary(error)}</p>
        <div className="pane-error__actions">
          <button
            type="button"
            className="settings-button settings-button--primary"
            onClick={onRetry}
          >
            Try again
          </button>
          <button type="button" className="settings-button" onClick={openLogs}>
            Show logs
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * The last resort, around the whole window: anything that reaches it would
 * otherwise have unmounted the root and left the window blank. Deliberately
 * plain — no app state — so it can still draw when the thing that broke is
 * shared. The one exception is Linux's caption buttons: the title bar that
 * paints them is gone too, and a frameless window without them cannot be
 * closed or minimized with the mouse.
 */
export function RootErrorFallback({
  error,
  showLogs
}: {
  error: unknown;
  /** Off in the Logs window itself, where it would only focus this window. */
  showLogs: boolean;
}) {
  return (
    <div className="app-error" role="alert">
      {window.pwrgit?.platform === "linux" && (
        <div className="app-error__controls">
          <WindowControls />
        </div>
      )}
      <div className="app-error__card">
        <h1 className="app-error__title">PwrGit hit an error</h1>
        <p className="app-error__text">
          Reload the window to continue.
        </p>
        <p className="app-error__detail">{errorSummary(error)}</p>
        <div className="app-error__actions">
          <button
            type="button"
            className="settings-button settings-button--primary"
            autoFocus
            onClick={() => window.location.reload()}
          >
            Reload
          </button>
          {showLogs && (
            <button type="button" className="settings-button" onClick={openLogs}>
              Show logs
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
