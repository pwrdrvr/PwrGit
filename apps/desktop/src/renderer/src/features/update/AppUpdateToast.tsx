// The update surface outside Settings, adapted from PwrSnap's and PwrAgnt's
// AppUpdateBanner to PwrGit's toast stack.
//
// Three jobs, all driven from main and all deliberately non-modal:
//
//  - A user-initiated Help → Check for Updates gets a LIVE card for as long as
//    it is working: indeterminate while the release read is out, a real meter
//    with a Cancel button once bytes are moving. It is not on a countdown,
//    because the work it reports is not.
//  - When that check lands on something with nothing to act on — up to date,
//    unavailable, canceled, failed — it hands off to the ordinary
//    auto-dismissing toast stack, which is where a notice that has finished
//    talking belongs.
//  - A downloaded update is actionable, so it gets a toast that stays until it
//    is acted on or dismissed, with Restart on it. This is the one the user
//    meets without asking — a background check found the update.
//
// Background (startup/periodic) checks raise no card at all: they never emit
// `app:updateCheckResult`, and the live card is gated on having seen one. That
// gate is the whole reason this component listens to two channels instead of
// one — `app:updateStatus` alone cannot tell a check the user asked for from
// one the hour hand asked for.
//
// Dismissal is per version: a newer update raises the toast again.

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { releaseNotesUrl, type AppUpdateCheckResult } from "@pwrgit/shared";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { dismissToastKey, showErrorToast, showInfoToast } from "../../lib/toast";
import { ManualUpdateInstructions } from "./ManualUpdateInstructions";
import { ReleaseNotesLink } from "./ReleaseNotesLink";
import { useAppUpdateStatus } from "./useAppUpdateStatus";
import {
  DOWNLOAD_METER_RESERVE,
  UPDATE_READY_LINE,
  UPDATE_STATUS_LINES,
  isUpdateCheckInProgress,
  updateProgressCopy
} from "./update-progress";

/** One menu check, one toast — see `Toast.key`. */
export const UPDATE_CHECK_TOAST_KEY = "app:updateCheckResult";

/** Wording for a menu check that has finished and left nothing to act on.
 *  Kept parallel to Settings → Updates, which answers the same results
 *  inline. The in-flight statuses are not here: they are the live card's, and
 *  `updateProgressCopy` words those. */
export function updateCheckToastCopy(
  result: Exclude<AppUpdateCheckResult, { status: "downloaded" | "checking" }>
): {
  title: string;
  message: string;
  isError: boolean;
  /** The release page for whichever version the card names. `undefined` for
   *  `skipped` and `error`, which name none. */
  notesUrl: string | undefined;
} {
  if (result.status === "skipped") {
    return {
      title: "Updates unavailable",
      message: result.reason,
      isError: false,
      notesUrl: undefined
    };
  }
  if (result.status === "error") {
    return {
      title: "Update check failed",
      message: result.message,
      isError: true,
      notesUrl: undefined
    };
  }
  if (result.status === "canceled") {
    return {
      title: "Download canceled",
      message: `PwrGit v${result.version} is still available — check again to download it.`,
      isError: false,
      notesUrl: releaseNotesUrl(result.version)
    };
  }
  if (result.status === "available") {
    // Only reachable when the download was already under way before this
    // check ran — a fresh offer arrives as `downloaded`, through the live
    // card and then the sticky one.
    return {
      title: "Update available",
      message: `PwrGit v${result.version} is downloading in the background.`,
      isError: false,
      notesUrl: releaseNotesUrl(result.version)
    };
  }
  return {
    title: "PwrGit is up to date",
    message: `You’re running v${result.version}.`,
    isError: false,
    // Up to date is exactly when "what did I get?" is the live question, and
    // this card is the only place the answer's version number appears.
    notesUrl: releaseNotesUrl(result.version)
  };
}

export function AppUpdateToast() {
  const {
    status,
    downloadedVersion: version,
    restarting,
    restartError,
    restartManualUpdate,
    restart,
    resetRestart,
    setStatus
  } = useAppUpdateStatus();
  const [dismissedVersion, setDismissedVersion] = useState<
    string | undefined
  >();
  // A check the user asked for is running. Only then does the live card show:
  // hourly background checks move the same statuses and must stay silent.
  const [watching, setWatching] = useState(false);
  const [canceling, setCanceling] = useState(false);
  // Read inside the subscription without making the status a dependency of it
  // — resubscribing on every progress tick would drop events between the
  // unsubscribe and the re-subscribe. Written during render rather than in an
  // effect so it is never a commit behind: the value is only ever read from an
  // event callback, never during render, so there is nothing to tear.
  const statusRef = useRef(status);
  statusRef.current = status;

  useEffect(
    () =>
      subscribe("app:updateCheckResult", (result) => {
        if (result.status === "checking") {
          // The only mid-flight tick on this channel; everything else on it is
          // an outcome. The live card takes it from here, driven by
          // `app:updateStatus`.
          //
          // Asking again is asking to see the answer again: an update the user
          // dismissed earlier comes back rather than the check looking dead,
          // and it comes back without the failed restart that preceded it.
          setWatching(true);
          setCanceling(false);
          setDismissedVersion(undefined);
          resetRestart();
          dismissToastKey(UPDATE_CHECK_TOAST_KEY);
          // This tick outruns the status event it mirrors, and a card rendered
          // from a stale `idle` would flash the wrong copy — but a check that
          // JOINED one already downloading is further along than `checking`,
          // and must not be walked backwards.
          if (!isUpdateCheckInProgress(statusRef.current)) setStatus(result);
          return;
        }
        // Everything below is an outcome, so the live card has nothing left to
        // report and must come down before the outcome is shown.
        setWatching(false);
        setCanceling(false);
        if (result.status === "downloaded") {
          // The sticky card below carries this one.
          dismissToastKey(UPDATE_CHECK_TOAST_KEY);
          setDismissedVersion(undefined);
          resetRestart();
          setStatus(result);
          return;
        }
        const copy = updateCheckToastCopy(result);
        const manual = "manualUpdate" in result ? result.manualUpdate : undefined;
        const manualProps = manual ? {
          message: `${copy.message} ${manual.description}`,
          ...(manual.command ? { detail: manual.command, copyText: manual.command, copyLabel: "Copy update command" } : {}),
          showCopyAction: manual.command !== undefined,
          sticky: true,
          layout: "stacked" as const
        } : {};
        if (copy.isError) {
          showErrorToast({
            key: UPDATE_CHECK_TOAST_KEY,
            title: copy.title,
            message: copy.message,
            ...manualProps
          });
          return;
        }
        showInfoToast({
          key: UPDATE_CHECK_TOAST_KEY,
          title: copy.title,
          message: copy.message,
          ...manualProps,
          ...(copy.notesUrl === undefined ? {} : { notesUrl: copy.notesUrl })
        });
      }),
    [resetRestart, setStatus]
  );

  const cancel = useCallback(() => {
    setCanceling(true);
    void dispatch("app:cancelUpdateDownload", undefined);
    // No state change on the reply: main answers the click with a check
    // result either way, and a `canceled: false` race means the download
    // finished — which is about to raise the Restart card, not un-press this.
  }, []);

  const progress =
    watching && isUpdateCheckInProgress(status)
      ? updateProgressCopy(status)
      : undefined;
  const offered = version !== undefined && dismissedVersion !== version;
  if (progress === undefined && !offered) return null;

  // One card from the first `checking` tick to the Restart offer: the same
  // rows, the same width, the same height, so nothing in the bottom-anchored
  // stack moves while a check runs — and the offer that ends it takes the live
  // card's place without lifting a pixel. The design is PwrAgnt's (Update
  // Banner Phases and Download Progress Stable Height reviews); see AGENTS.md.
  if (progress !== undefined) {
    return (
      <UpdateCard
        title={progress.title}
        tag={progress.tag}
        line={progress.message ?? progress.meter}
        lineIsMeter={progress.message === undefined}
        track={{ percent: progress.percent, label: progress.title }}
        notesUrl={progress.notesUrl}
      >
        {/* `checking` has nothing to cancel yet, but holds the row's space
            with a hidden copy, so Cancel arriving with the version does not
            grow the card a row. */}
        {/* Keyed as the trailing slot, the same key Dismiss takes on the
            offer: when the download lands, React turns this button INTO
            Dismiss, so keyboard focus resting on Cancel stays on the way out
            instead of being handed to Restart. */}
        <SlotButton
          key="trailing"
          labels={TRAILING_LABELS}
          label={canceling ? "Canceling…" : "Cancel"}
          hidden={!progress.cancelable}
          // aria-disabled, never `disabled` (styles/AGENTS.md): Chromium
          // blurs an element the moment it becomes disabled, which would throw
          // focus to <body> at the instant the user asked to stop. The
          // handler guards instead.
          ariaDisabled={canceling}
          onClick={() => {
            if (canceling) return;
            cancel();
          }}
        />
      </UpdateCard>
    );
  }

  return (
    <UpdateCard
      title="Update ready"
      tag={`v${version}`}
      line={UPDATE_READY_LINE}
      track={{ full: true, label: "Update downloaded" }}
      notesUrl={releaseNotesUrl(version)}
      notesLabel={`Release notes for v${version}`}
      failure={
        <>
          {restartError !== undefined && (
            <p className="app-toast__error app-update__error" role="alert">
              {restartError}
            </p>
          )}
          <ManualUpdateInstructions instructions={restartManualUpdate} />
        </>
      }
    >
      <SlotButton
        key="restart"
        labels={RESTART_LABELS}
        label={restarting ? "Restarting…" : "Restart"}
        primary
        // aria-disabled, not `disabled`: a failed Restart re-enables it, and
        // `disabled` would already have thrown focus to <body>.
        ariaDisabled={restarting}
        onClick={() => {
          if (restarting) return;
          void restart();
        }}
      />
      {/* Last, in the slot Cancel held on the live card. The stack is
          bottom-anchored, so both rows cover the same pixels, and a download
          can land between aiming at Cancel and clicking it: whatever replaces
          Cancel under the pointer has to dismiss too. Restart there would
          install the update the click meant to stop. */}
      <SlotButton
        key="trailing"
        labels={TRAILING_LABELS}
        label="Dismiss"
        ariaLabel="Dismiss update notification"
        disabled={restarting}
        onClick={() => setDismissedVersion(version)}
      />
    </UpdateCard>
  );
}

/** Every label the trailing slot can hold. Cancel and Dismiss each reserve
 *  all three, so the slot is one width whichever is in it: every point of
 *  Cancel is on Dismiss, never on Restart beside it. */
const TRAILING_LABELS = ["Cancel", "Canceling…", "Dismiss"] as const;
const RESTART_LABELS = ["Restart", "Restarting…"] as const;

/** The widest meter and every status line, stacked invisibly under the
 *  visible one (see `UPDATE_STATUS_LINES`). */
const RESERVED_LINES = [...UPDATE_STATUS_LINES, DOWNLOAD_METER_RESERVE];

function UpdateCard({
  title,
  tag,
  line,
  lineIsMeter = false,
  track,
  notesUrl,
  notesLabel,
  failure,
  children
}: {
  title: string;
  tag: string | undefined;
  line: string | undefined;
  lineIsMeter?: boolean;
  track: { percent?: number | undefined; full?: boolean; label: string };
  notesUrl: string | undefined;
  notesLabel?: string;
  /** A failed Restart's explanation: the one thing allowed to grow the card,
   *  because it has something new to say. */
  failure?: ReactNode;
  children: ReactNode;
}) {
  const indeterminate = track.full !== true && track.percent === undefined;
  const percent = track.full === true ? 100 : track.percent;
  return (
    <aside className="app-toast app-update" role="status" aria-live="polite">
      {/* `role="status"` makes the card a polite live region, so the eyebrow
          announces each phase — which is what a screen reader user wants to
          hear. The status line and the bar change about once a second, and
          announcing every tick would bury the phase changes in "42%… 44%…
          47%". They opt out; the progressbar keeps its value for anyone who
          asks for it. */}
      <div className="app-update__head">
        <p className="app-toast__eyebrow app-toast__eyebrow--info app-update__eyebrow">
          {title}
        </p>
        {tag !== undefined && <span className="app-update__tag">{tag}</span>}
      </div>
      <div className="app-update__status" aria-live="off">
        <p className={lineIsMeter ? "app-update__meter" : "app-update__line"}>
          {line ?? "\u00a0"}
        </p>
        {RESERVED_LINES.filter((text) => text !== line).map((text) => (
          <p
            key={text}
            aria-hidden="true"
            className={`${
              text === DOWNLOAD_METER_RESERVE ? "app-update__meter" : "app-update__line"
            } app-update__reserve`}
          >
            {text}
          </p>
        ))}
      </div>
      <div
        className={`app-toast__track app-update__track${
          indeterminate ? " app-toast__track--indeterminate" : ""
        }${track.full === true ? " app-update__track--full" : ""}`}
        role="progressbar"
        aria-live="off"
        aria-label={track.label}
        aria-valuemin={percent === undefined ? undefined : 0}
        aria-valuemax={percent === undefined ? undefined : 100}
        aria-valuenow={percent}
      >
        <span style={percent === undefined ? undefined : { width: `${percent}%` }} />
      </div>
      {failure}
      {/* The link leads and the buttons trail, in every phase, so Release
          notes stays put while the phases change around it — reading what is
          being downloaded is the one thing worth doing WHILE it downloads. */}
      <div className="app-update__actions">
        <ReleaseNotesLink
          url={notesUrl}
          className="app-toast__notes app-update__notes"
          {...(notesLabel === undefined ? {} : { ariaLabel: notesLabel })}
        />
        <div className="app-update__buttons">{children}</div>
      </div>
    </aside>
  );
}

/**
 * A button whose width never changes with its label: every label the slot
 * can hold is stacked, invisibly, in one grid cell. "Cancel" becoming
 * "Canceling…" or "Restart" becoming "Restarting…" would otherwise widen the
 * button leftward into its neighbour.
 */
function SlotButton({
  labels,
  label,
  ariaLabel,
  primary = false,
  hidden = false,
  disabled = false,
  ariaDisabled = false,
  onClick
}: {
  labels: readonly string[];
  label: string;
  ariaLabel?: string;
  primary?: boolean;
  /** Holds the slot's space without being a control. */
  hidden?: boolean;
  disabled?: boolean;
  ariaDisabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      className={`app-toast__button app-update__button${
        primary ? " app-toast__button--primary" : ""
      }${hidden ? " app-update__button--held" : ""}`}
      type="button"
      {...(ariaLabel === undefined ? {} : { "aria-label": ariaLabel })}
      {...(hidden ? { "aria-hidden": true, tabIndex: -1 } : {})}
      disabled={disabled || hidden}
      {...(ariaDisabled ? { "aria-disabled": true } : {})}
      onClick={onClick}
    >
      <span className="app-update__label">{label}</span>
      {labels
        .filter((text) => text !== label)
        .map((text) => (
          <span key={text} aria-hidden="true" className="app-update__label app-update__reserve">
            {text}
          </span>
        ))}
    </button>
  );
}
