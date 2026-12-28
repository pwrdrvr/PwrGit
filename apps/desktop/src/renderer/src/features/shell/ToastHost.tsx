import { useCallback, useEffect, useRef, useState } from "react";
import type { Repo, StartupCpuProfileCapturedEvent } from "@pwrgit/shared";
import { AppUpdateToast } from "../update/AppUpdateToast";
import { ReleaseNotesLink } from "../update/ReleaseNotesLink";
import { RemoteActivityToast } from "../remote/RemoteActivityToast";
import { GitIdentityNotice } from "../identity/GitIdentityNotice";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { AppNoticeToast } from "./AppNoticeToast";
import {
  cpuProfileNotice,
  startupCpuProfileNotice,
  startupCpuProfileNoticeKey
} from "./cpu-profile-notice";
import {
  dismissToast,
  dismissToastGroup,
  dismissToastKey,
  dismissToasts,
  showInfoToast,
  subscribeToasts,
  type Toast,
  type ToastSubject
} from "../../lib/toast";
import {
  hoverTooltip,
  useViewportTooltip,
  type ViewportTooltip
} from "../../lib/useViewportTooltip";
import { CloseButton } from "../../lib/CloseButton";

const AUTO_DISMISS_MS = 9_000;

const cardKey = (toast: Toast): string => String(toast.key ?? toast.id);

/**
 * One countdown for every card that leaves by itself.
 *
 * The column is anchored at the bottom, so a card that left on its own clock
 * would drop everything above it, and a card added below would lift it. New
 * cards therefore go on top, and they all leave together, on the newest one's
 * countdown: nothing the reader is looking at moves unless they dismiss
 * something. Resting the pointer on any of them holds them all.
 */
function useSharedCountdown(toasts: readonly Toast[], passing: readonly Toast[]): {
  newestId: number | undefined;
  paused: boolean;
  hover: (key: string | null) => void;
} {
  const [hovered, setHovered] = useState<string | null>(null);
  const newestId = passing.length === 0 ? undefined : Math.max(...passing.map(({ id }) => id));
  // A card dismissed under the pointer sends no leave. Let go of it here, or a
  // later notice with the same key would hold every card, and never leave.
  if (hovered !== null && !toasts.some((toast) => cardKey(toast) === hovered)) setHovered(null);
  const paused = passing.some((toast) => cardKey(toast) === hovered);
  const remaining = useRef({ id: newestId, ms: AUTO_DISMISS_MS });
  const ids = useRef<number[]>([]);
  ids.current = passing.map(({ id }) => id);

  useEffect(() => {
    if (newestId === undefined || paused) return;
    if (remaining.current.id !== newestId) remaining.current = { id: newestId, ms: AUTO_DISMISS_MS };
    const left = remaining.current;
    const startedAt = Date.now();
    const timer = window.setTimeout(() => dismissToasts(ids.current), left.ms);
    return () => {
      window.clearTimeout(timer);
      left.ms = Math.max(0, left.ms - (Date.now() - startedAt));
    };
  }, [newestId, paused]);

  return { newestId, paused, hover: useCallback((key) => setHovered(key), []) };
}

/** Bottom-right stack of error toasts (adapted from PwrAgnt's AppNoticeToast).
 *  Always visible regardless of pane widths — the fallback surface for errors
 *  whose inline chrome may be collapsed away.
 *
 *  The update toast rides at the bottom of the same stack: it outlives every
 *  transient notice, so anchoring it to the corner keeps it from being shoved
 *  around as errors come and go. The container is rendered even when empty —
 *  a childless flex column at a fixed corner has no size and paints nothing. */
export function ToastHost({
  profileId = null,
  profile = null,
  selectedWorktreeId = null,
  repos,
  onReveal
}: {
  profileId?: string | null;
  /** This window's profile identity, which the Git identity notice names as
   *  what PwrGit commits with. */
  profile?: { name: string; email: string } | null;
  /** The checkout on screen — its own toolbar reports its operations, so the
   *  activity cards below skip it. */
  selectedWorktreeId?: string | null;
  /** This window's repositories, for naming a toast's subject — see
   *  `ToastSubject` for why a toast carries an id and not a name. */
  repos: readonly Repo[];
  /** Where a subject chip goes: the repository in the sidebar, and with
   *  `remote`, that remote's row inside it. */
  onReveal: (repoId: string, remote: string | null) => void;
}) {
  const [toasts, setToasts] = useState<Toast[]>([]);

  useEffect(() => subscribeToasts(setToasts), []);
  useEffect(() => subscribe("diagnostics:cpuProfileCaptured", (event) => {
    if (event.profileId !== null && event.profileId !== profileId) return;
    showInfoToast(cpuProfileNotice(event));
  }), [profileId]);
  useEffect(() => {
    // App-wide, like a main-process capture. A window that mounts after the
    // capture finished (or while main was still loading it) reads it once;
    // one that was already listening hears the broadcast. Same key either way.
    let live = true;
    const show = (event: StartupCpuProfileCapturedEvent) => {
      showInfoToast(startupCpuProfileNotice(event, () => {
        void dispatch("diagnostics:dismissStartupCpuProfile", { sessionId: event.sessionId });
      }));
    };
    const offCaptured = subscribe("diagnostics:startupCpuProfileCaptured", show);
    const offDismissed = subscribe("diagnostics:startupCpuProfileDismissed", ({ sessionId }) => {
      dismissToastKey(startupCpuProfileNoticeKey(sessionId));
    });
    void dispatch("diagnostics:readStartupCpuProfile", undefined).then((result) => {
      if (live && result.ok && result.value) show(result.value);
    });
    return () => { live = false; offCaptured(); offDismissed(); };
  }, []);

  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // `.toast-host` lets the pointer through its padding, which also makes
    // its scrollbar unreachable. Mark the column while it actually scrolls,
    // so the CSS can hand the pointer back to it then. Cards resize on their
    // own (progress ticks, wrapping) and come and go, so watch both.
    //
    // Work is per card that arrives or leaves, never per card standing:
    // re-observing the whole column on each arrival was O(n²) over a burst
    // (`toast-stack.spec.ts` counts it). The attribute is written only when
    // it flips, since an unchanged write still invalidates style.
    const host = hostRef.current;
    if (host === null || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const next = String(host.scrollHeight > host.clientHeight);
      if (host.dataset["overflowing"] !== next) host.dataset["overflowing"] = next;
    };
    const sizes = new ResizeObserver(update);
    sizes.observe(host);
    for (const card of host.children) sizes.observe(card);
    const cards = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.removedNodes) if (node instanceof Element) sizes.unobserve(node);
        for (const node of record.addedNodes) if (node instanceof Element) sizes.observe(node);
      }
      update();
    });
    cards.observe(host, { childList: true });
    update();
    return () => {
      sizes.disconnect();
      cards.disconnect();
    };
  }, []);

  const seenGroups = new Set<string>();
  const passing = toasts.filter((toast) => toast.sticky !== true);
  const countdown = useSharedCountdown(toasts, passing);

  return (
    <div className="toast-host" ref={hostRef}>
      {/* Keyed by `key` where there is one, so a replacement updates the card
          in place: remounting would drop the hover-pause of a pointer that is
          already resting on it and never fires onMouseEnter again.

          The column is anchored at the bottom, so a card holds still only when
          nothing below it changes size. Transients go newest first, on top of
          the ones already standing; sticky cards, which outlive them, sit
          below, newest first too. A group keeps the place of its first card. */}
      {[
        ...toasts.filter((toast) => toast.sticky === true),
        ...passing
      ]
        .map((toast) => {
          if (toast.sticky === true && toast.dismissGroup !== undefined) {
            const group = toast.dismissGroup;
            if (seenGroups.has(group.key)) return null;
            seenGroups.add(group.key);
            return (
              <ToastGroup
                key={`group:${group.key}`}
                group={group}
                toasts={toasts.filter((item) => item.sticky === true && item.dismissGroup?.key === group.key)}
              />
            );
          }
          return (
            <ToastCard
              key={cardKey(toast)}
              toast={toast}
              timer={toast.id !== countdown.newestId ? null : countdown.paused ? "paused" : "running"}
              onHover={countdown.hover}
              subject={
                toast.subject === undefined
                  ? null
                  : resolveSubject(toast.subject, repos)
              }
              onReveal={onReveal}
            />
          );
        })
        .reverse()}
      {/* Live operations sit below the transient notices and above the update
          card, for the reason the sort above gives: they outlive the come-and-go
          and must not be shoved around by it. */}
      <RemoteActivityToast selectedWorktreeId={selectedWorktreeId} />
      <GitIdentityNotice profile={profile} />
      <AppUpdateToast />
    </div>
  );
}

/** One standing card per group, with every capture reachable in order. */
function ToastGroup({ group, toasts }: {
  group: NonNullable<Toast["dismissGroup"]>;
  toasts: readonly Toast[];
}) {
  const [activeId, setActiveId] = useState<number>();
  const lastIndex = useRef(0);
  const foundIndex = toasts.findIndex((toast) => toast.id === activeId);
  const index = foundIndex >= 0 ? foundIndex : Math.min(lastIndex.current, toasts.length - 1);
  const active = toasts[index];

  useEffect(() => {
    lastIndex.current = index;
    if (active !== undefined && active.id !== activeId) setActiveId(active.id);
  }, [active, activeId, index]);
  if (active === undefined) return null;

  const select = (position: number) => {
    const next = toasts[position];
    if (next === undefined) return;
    lastIndex.current = position;
    setActiveId(next.id);
  };

  return <AppNoticeToast
    notice={active}
    onDismiss={() => { dismissToast(active.id); active.onDismiss?.(); }}
    navigation={{
      current: index + 1,
      total: toasts.length,
      ...(index > 0 ? { onPrevious: () => select(index - 1) } : {}),
      ...(index < toasts.length - 1 ? { onNext: () => select(index + 1) } : {}),
      ...(toasts.length > 1 ? { dismissAll: { label: group.label, onDismiss: () => {
        dismissToastGroup(group.key);
        for (const toast of toasts) toast.onDismiss?.();
      } } } : {})
    }}
  />;
}

/** A subject with its repository found: what the chips draw. */
type NamedSubject = {
  repoId: string;
  repoName: string;
  remote?: { name: string; url?: string };
};

/**
 * Looks a subject up by repo or worktree id; null for a repository that is
 * no longer in this window's list.
 *
 * A scan per card rather than an index over the list: `repos` changes on every
 * `repo:changed`, the stack is usually empty, and a handful of cards is all it
 * ever holds.
 */
function resolveSubject(
  subject: ToastSubject,
  repos: readonly Repo[]
): NamedSubject | null {
  const repo =
    "repoId" in subject
      ? repos.find((candidate) => candidate.id === subject.repoId)
      : repos.find((candidate) =>
          candidate.worktrees.some(
            (worktree) => worktree.id === subject.worktreeId
          )
        );
  if (repo === undefined) return null;
  return {
    repoId: repo.id,
    repoName: repo.name,
    ...(subject.remote === undefined ? {} : { remote: subject.remote })
  };
}

function ToastCard({
  toast,
  timer,
  onHover,
  subject,
  onReveal
}: {
  toast: Toast;
  /** The shared countdown, drawn on the card that sets it. */
  timer: "running" | "paused" | null;
  onHover: (key: string | null) => void;
  subject: NamedSubject | null;
  onReveal: (repoId: string, remote: string | null) => void;
}) {
  const tip = useViewportTooltip();
  const stacked = toast.layout === "stacked";
  const hasFooterActions =
    toast.notesUrl !== undefined ||
    toast.action !== undefined ||
    toast.showLogsAction !== false ||
    toast.showCopyAction !== false;

  const eyebrow = (
    <p
      className={
        toast.tone === "error"
          ? "app-toast__eyebrow"
          : "app-toast__eyebrow app-toast__eyebrow--info"
      }
    >
      {toast.title}
    </p>
  );

  const dismissButton = (
    <CloseButton
      label="Dismiss"
      escape={false}
      onClose={() => {
        dismissToast(toast.id);
        toast.onDismiss?.();
      }}
    />
  );

  return (
    <aside
      className={stacked ? "app-toast app-toast--stacked" : "app-toast"}
      data-toast-group={toast.dismissGroup?.key}
      role="status"
      aria-live="polite"
      onMouseEnter={() => onHover(cardKey(toast))}
      onMouseLeave={() => onHover(null)}
    >
      <div className="app-toast__content">
        {stacked ? (
          <div className="app-toast__head">
            {eyebrow}
            {dismissButton}
          </div>
        ) : (
          eyebrow
        )}
        {subject !== null && (
          <SubjectChips subject={subject} tip={tip} onReveal={onReveal} />
        )}
        <p className="app-toast__message">{toast.message}</p>
        {toast.detail !== undefined &&
          toast.detail.trim() !== "" &&
          toast.detail !== toast.message && (
            <p className="app-toast__detail">{toast.detail}</p>
          )}
      </div>
      {(!stacked || hasFooterActions) && (
        <div className="app-toast__actions">
          {/* Before the generic actions: a card that says "You're running
              v0.16.1" is the only place that version appears, and the way to
              read what is in it belongs beside the claim, not after Dismiss.
              `undefined` on every toast that names no version, and the control
              renders nothing for it. */}
          <ReleaseNotesLink
            url={toast.notesUrl}
            className="app-toast__notes"
          />
          {toast.action !== undefined && (
            <button
              className="app-toast__button app-toast__button--primary"
              type="button"
              onClick={() => {
                dismissToast(toast.id);
                toast.action?.run();
              }}
            >
              {toast.action.label}
            </button>
          )}
          {toast.showLogsAction !== false && (
            <button
              className="app-toast__button"
              type="button"
              onClick={() => void dispatch("logs:openWindow", undefined)}
            >
              Logs
            </button>
          )}
          {toast.showCopyAction !== false && (
            <button
              className="app-toast__button"
              type="button"
              aria-label={toast.copyLabel ?? "Copy error"}
              onClick={() => {
                void navigator.clipboard.writeText(
                  toast.copyText ??
                    [
                      toast.title,
                      subject && subjectLine(subject),
                      toast.message,
                      toast.detail !== undefined &&
                      toast.detail.trim() !== "" &&
                      toast.detail !== toast.message
                        ? toast.detail
                        : undefined
                    ]
                      .filter(Boolean)
                      .join("\n")
                );
              }}
            >
              {toast.copyLabel ?? "Copy"}
            </button>
          )}
          {!stacked && dismissButton}
        </div>
      )}
      {/* Keyed by id so a replacement restarts the countdown animation, which
          runs on mount, in step with the shared timer. */}
      {timer !== null && (
        <span
          key={toast.id}
          className="app-toast__timer"
          aria-hidden="true"
          data-paused={timer === "paused" ? "true" : undefined}
        />
      )}
      {tip.tooltipNode}
    </aside>
  );
}

/** The subject as plain text, for a copied report: pasted into an issue, the
 *  chips are gone and "Fetch failed" alone does not say where. */
function subjectLine(subject: NamedSubject): string {
  return subject.remote === undefined
    ? `Repository: ${subject.repoName}`
    : `Repository: ${subject.repoName} · Remote: ${subject.remote.name}`;
}

/**
 * Where the toast happened, as a way back there: `diskhound › upstream`.
 *
 * Between the eyebrow and the message, because it is what tells two cards
 * apart — a stack of "Fetched origin" from three repositories reads as one
 * repeated notice until each says whose origin. Chips rather than prose since
 * each one goes somewhere, and a repo name set in a sentence gives no hint
 * that it can be clicked.
 *
 * The remote chip keeps its URL in the tooltip, where the caller had one to
 * give: `upstream` is a name every fork has, and the URL is what says which
 * one this is.
 */
function SubjectChips({
  subject,
  tip,
  onReveal
}: {
  subject: NamedSubject;
  tip: ViewportTooltip;
  onReveal: (repoId: string, remote: string | null) => void;
}) {
  const { remote } = subject;
  return (
    <p className="app-toast__subject">
      <button
        type="button"
        className="app-toast__chip"
        aria-label={`Show ${subject.repoName} in the sidebar`}
        {...hoverTooltip(tip, "Show in the sidebar")}
        onClick={() => {
          tip.hide();
          onReveal(subject.repoId, null);
        }}
      >
        <span className="app-toast__chip-name">{subject.repoName}</span>
      </button>
      {remote !== undefined && (
        <>
          <span className="app-toast__subject-sep" aria-hidden="true">
            ›
          </span>
          <button
            type="button"
            className="app-toast__chip"
            aria-label={`Show remote ${remote.name} of ${subject.repoName} in the sidebar`}
            {...hoverTooltip(
              tip,
              remote.url === undefined ? (
                "Show in the sidebar"
              ) : (
                <span className="app-toast__chip-tip">
                  <strong>Show in the sidebar</strong>
                  <span>{remote.url}</span>
                </span>
              )
            )}
            onClick={() => {
              tip.hide();
              onReveal(subject.repoId, remote.name);
            }}
          >
            <span className="app-toast__chip-name">{remote.name}</span>
          </button>
        </>
      )}
    </p>
  );
}
