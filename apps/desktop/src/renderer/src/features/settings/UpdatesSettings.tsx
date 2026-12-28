import { ManualUpdateInstructions } from "../update/ManualUpdateInstructions";
// Settings → Updates: which published build PwrGit follows.
//
// Built around a FOUR-SLOT MATRIX rather than two stacked segmented controls
// (Stable|Beta over Latest|Prerelease). The two-control shape had a reporting
// bug baked into it: each control could only label itself with one slot, so
// the Beta button read "Beta — Unavailable" whenever `beta.latest` was empty,
// even while `beta.prerelease` held a shipped alpha one click away. Showing
// all four published versions at once removes the class of confusion — every
// tile states its own resolved version, whether or not it is selected, and an
// empty slot says WHY it is empty instead of going blank.
//
// The selection is still two independent axes on the wire (`updates.train` +
// `updates.channel`); a tile click writes both in one patch. Main derives
// `updates.selectionSource: "user"` from that write, which is what pins the
// pair against the version-derived inference — see `resolveUpdateSelection`
// in packages/shared/src/protocol.ts.

import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent
} from "react";
import {
  releaseNotesUrl,
  UPDATE_CHANNELS,
  UPDATE_TRAINS,
  type AppSettingsSnapshot,
  type AppUpdateCheckResult,
  type AppUpdateReleaseInfo,
  type AppUpdateReleaseVersions,
  type UpdateChannel,
  type UpdateTrain
} from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { dispatch } from "../../lib/pwrgit";
import { ReleaseNotesLink } from "../update/ReleaseNotesLink";
import { useAppUpdateStatus } from "../update/useAppUpdateStatus";
import {
  SettingsField,
  SettingsPanelHead,
  SettingsSectionStack,
  SettingsSection
} from "./SettingsLayout";

const TRAIN_LABEL: Record<UpdateTrain, string> = {
  stable: "Stable",
  beta: "Beta"
};

const CHANNEL_LABEL: Record<UpdateChannel, string> = {
  latest: "Latest",
  prerelease: "Prerelease"
};

const SLOT_SUB: Record<`${UpdateTrain}:${UpdateChannel}`, string> = {
  "stable:latest": "Smoke-checked. The default for everyone.",
  "stable:prerelease": "Release candidates for the stable line.",
  "beta:latest": "Beta builds off main.",
  "beta:prerelease": "Newest alpha off main. May not install."
};

/** The four published slots in render order — trains as rows, tracks as
 *  columns — derived from the shared axis lists so the headers, the tiles and
 *  the arrow-key walk can never disagree about the grid's shape. */
const SLOT_ORDER: ReadonlyArray<{ train: UpdateTrain; channel: UpdateChannel }> =
  UPDATE_TRAINS.flatMap((train) =>
    UPDATE_CHANNELS.map((channel) => ({ train, channel }))
  );

const COLUMNS = UPDATE_CHANNELS.length;

/** Tag comparison for the "Installed" chip. Release tags carry a leading `v`;
 *  the identity version does not. */
function sameVersion(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return a.trim().replace(/^v/i, "") === b.trim().replace(/^v/i, "");
}

function readReleases() {
  return dispatch("app:readUpdateReleases", undefined);
}

/** The version the visible status line is talking about — so the link beside
 *  it points at THAT release and not at whatever is installed.
 *
 *  Written as a property test rather than a status list on purpose: every
 *  member of the union either carries a `version` or has nothing to link to
 *  (`checking`, `skipped`, `error`), so a status added later is covered the
 *  day it lands. */
function resultVersion(
  result: AppUpdateCheckResult | undefined
): string | undefined {
  if (result === undefined) return undefined;
  return "version" in result ? result.version : undefined;
}

function updateResultText(result: AppUpdateCheckResult): string {
  if (result.status === "skipped") return result.reason;
  if (result.status === "error") {
    return `Update check failed: ${result.message}`;
  }
  if (result.status === "checking") return "Checking for updates…";
  if (result.status === "no-update") {
    return `You're up to date (v${result.version}).`;
  }
  if (result.status === "downloaded") {
    return `Update ready: v${result.version}. Restart to install.`;
  }
  if (result.status === "canceled") {
    return `Download canceled. v${result.version} is still available — check again to download it.`;
  }
  return `Update available: v${result.version}. Downloading in the background.`;
}

function SlotTile(props: {
  train: UpdateTrain;
  channel: UpdateChannel;
  release: AppUpdateReleaseInfo | undefined;
  /** The release read is still in flight. Distinct from a slot that answered
   *  and has nothing — "Loading" and "Unavailable" are not the same claim. */
  loading: boolean;
  /** The read ANSWERED with a failure, so this slot has no data because
   *  nobody could ask — a third claim, and not the same as an empty feed. */
  unread: boolean;
  selected: boolean;
  installed: boolean;
  /** Roving tabindex: exactly one tile is in the tab order, per the
   *  radiogroup contract. `SLOT_ORDER` is what the arrows walk. */
  tabbable: boolean;
  onSelect: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
  registerRef: (element: HTMLButtonElement | null) => void;
}) {
  const version = props.release?.version;
  const label = `${TRAIN_LABEL[props.train]} ${CHANNEL_LABEL[props.channel]}`;
  const headline = version ?? (props.loading ? "Loading…" : "Unavailable");
  // An empty slot explains itself rather than leaving the reader to guess.
  // The three ways to be empty are three different claims and must not
  // collapse into one: the read is still running, the read failed, or the
  // feed answered and this slot genuinely holds nothing.
  const sub =
    version !== undefined
      ? SLOT_SUB[`${props.train}:${props.channel}`]
      : props.loading
        ? "Reading published releases."
        : (props.release?.unavailableReason ??
          (props.unread
            ? "Could not read the release feed."
            : "Nothing published here yet."));
  return (
    <button
      ref={props.registerRef}
      aria-checked={props.selected}
      aria-label={`${label} — ${headline}`}
      className={`settings-slot${props.selected ? " is-selected" : ""}`}
      role="radio"
      tabIndex={props.tabbable ? 0 : -1}
      type="button"
      onClick={props.onSelect}
      onKeyDown={props.onKeyDown}
    >
      <span
        className={`settings-slot__version${
          version === undefined ? " is-empty" : ""
        }`}
      >
        {headline}
      </span>
      <span className="settings-slot__sub">{sub}</span>
      {props.selected || props.installed ? (
        <span className="settings-slot__chips">
          {props.selected ? (
            <span className="settings-slot__chip is-selected">Selected</span>
          ) : null}
          {props.installed ? (
            <span className="settings-slot__chip is-installed">Installed</span>
          ) : null}
        </span>
      ) : null}
    </button>
  );
}

/** Settings → Updates: the Stable|Beta × Latest|Prerelease release matrix. */
export function UpdatesSettings(props: {
  saving: boolean;
  snapshot: AppSettingsSnapshot;
  onSelectionChange: (next: {
    train: UpdateTrain;
    channel: UpdateChannel;
  }) => void;
}) {
  const [releaseVersions, setReleaseVersions] = useState<
    AppUpdateReleaseVersions | undefined
  >();
  // "Loading" is only true until the read ANSWERS. A dispatch that fails
  // still settles, and the tiles must fall through to Unavailable rather than
  // claim a read is in flight for the rest of the window's life.
  const [releasesSettled, setReleasesSettled] = useState(false);
  const [releasesError, setReleasesError] = useState<string | undefined>();
  const [appVersion, setAppVersion] = useState<string | undefined>();
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateResult, setUpdateResult] = useState<
    AppUpdateCheckResult | undefined
  >();
  const {
    status: liveUpdateStatus,
    restartManualUpdate,
    downloadedVersion,
    restarting: updateRestarting,
    restartError: updateRestartError,
    restart: handleRestartUpdate,
    setStatus: setUpdateStatus
  } = useAppUpdateStatus();

  const train = props.snapshot.updates.train;
  const channel = props.snapshot.updates.channel;
  const pinned = props.snapshot.updates.selectionSource === "user";

  // Reads race: the slow mount read and a Check the user asked for meanwhile
  // both land here. Only the most recently STARTED read may paint, or a stale
  // failure repaints an error over versions that are already on screen.
  const readSeq = useRef(0);
  const applyReleaseRead = useCallback(
    (seq: number, result: Awaited<ReturnType<typeof readReleases>>): void => {
      if (seq !== readSeq.current) return;
      setReleasesSettled(true);
      if (result.ok) {
        setReleaseVersions(result.value);
        setReleasesError(undefined);
      } else {
        setReleasesError(result.error.message);
      }
    },
    []
  );

  useEffect(() => {
    const seq = ++readSeq.current;
    let canceled = false;
    void (async () => {
      const [versions, identity] = await Promise.all([
        readReleases(),
        dispatch("app:readIdentity", undefined)
      ]);
      if (canceled) return;
      applyReleaseRead(seq, versions);
      if (identity.ok) setAppVersion(identity.value.version);
    })();
    return () => {
      canceled = true;
    };
  }, [applyReleaseRead]);

  const handleCheckForUpdate = async (): Promise<void> => {
    setUpdateChecking(true);
    setUpdateResult(undefined);
    // `finally`, not a trailing call: a dispatch that REJECTS rather than
    // returning an error Result would otherwise leave the button disabled
    // reading "Checking…" for the rest of the window's life.
    try {
      const result = await dispatch("app:checkForUpdate", undefined);
      if (!result.ok) {
        setUpdateResult({ status: "error", message: result.error.message });
        return;
      }
      setUpdateResult(result.value);
      setUpdateStatus(result.value);
      // The check revalidated the main-process release cache, so this read is
      // served from memory and clears any stale Unavailable slot labels.
      const seq = ++readSeq.current;
      applyReleaseRead(seq, await readReleases());
    } finally {
      setUpdateChecking(false);
    }
  };

  // The two places this pane names a version — the status line and the Restart
  // button — often name the SAME one: a check that lands on `downloaded`
  // writes both. Two identical "Release notes" links a row apart is one too
  // many, so the Restart row wins the tie. It has to: a window opened after a
  // background download shows that button with no status line beside it, which
  // is exactly the case where the version is otherwise unexplained.
  //
  // The tie is asked of the VERSIONS, through the same `sameVersion` the
  // Installed chip uses. Comparing the composed URLs instead would answer the
  // same question only for as long as `releaseNotesUrl` keeps normalizing a
  // leading `v` the way this file does.
  const statusVersion = resultVersion(updateResult);
  const restartNotesUrl = releaseNotesUrl(downloadedVersion);
  const statusNotesUrl = sameVersion(statusVersion, downloadedVersion)
    ? undefined
    : releaseNotesUrl(statusVersion);

  const manualInstructions = restartManualUpdate
    ?? (updateResult && "manualUpdate" in updateResult ? updateResult.manualUpdate : undefined)
    ?? ("manualUpdate" in liveUpdateStatus ? liveUpdateStatus.manualUpdate : undefined);

  // Roving tabindex + arrow keys, the radiogroup contract. Focus moves and
  // selection does NOT follow it: picking a slot rewrites which build the app
  // installs, so a stray arrow press should not change the feed. The user
  // commits with Space/Enter (the button's own activation) or a click.
  const slotRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = Math.max(
    0,
    SLOT_ORDER.findIndex(
      (slot) => slot.train === train && slot.channel === channel
    )
  );
  const handleSlotKeyDown = useCallback(
    (index: number) =>
      (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
        const delta =
          event.key === "ArrowRight"
            ? 1
            : event.key === "ArrowLeft"
              ? -1
              : event.key === "ArrowDown"
                ? COLUMNS
                : event.key === "ArrowUp"
                  ? -COLUMNS
                  : 0;
        if (delta === 0) return;
        event.preventDefault();
        const count = SLOT_ORDER.length;
        slotRefs.current[(index + delta + count) % count]?.focus();
      },
    []
  );

  return (
    <SettingsSectionStack aria-label="Update settings" paneId="updates">
      <SettingsPanelHead
        title="Updates"
        help="Choose the release train and track. Website downloads follow the suffix of the installed binary until you pick a slot here."
      />

      <SettingsSection
        title="Release channel"
        description="Stable is the smoke-checked train. Beta follows main and stays selectable even when its versions are still Unavailable."
        chip={`${TRAIN_LABEL[train]} · ${CHANNEL_LABEL[channel]}`}
        chipKind={train === "beta" ? "warn" : "ok"}
      >
        <div className="settings-fields">
          <SettingsField
            label="Follow this build"
            sub="Two trains, two tracks. Latest is smoke-checked within its train; Prerelease is newer and may not install."
            help={
              // The inference rule is only worth explaining while it is still
              // live — once somebody picks a slot, saying "we guessed" is noise.
              !pinned
                ? "Following the build you installed. Pick a slot to pin it."
                : undefined
            }
            error={
              releasesError !== undefined
                ? `Could not read published releases: ${releasesError}`
                : undefined
            }
            control={
              <div
                className="settings-slots"
                role="radiogroup"
                aria-label="Release channel"
              >
                {/* Header cells are decoration: every tile's aria-label
                    already spells out "Stable Latest", so exposing the headers
                    inside the radiogroup would only interleave duplicate text
                    with the options. */}
                <div className="settings-slots__row-header" aria-hidden="true" />
                {UPDATE_CHANNELS.map((headerChannel) => (
                  <div
                    key={headerChannel}
                    className="settings-slots__col-header"
                    aria-hidden="true"
                  >
                    {CHANNEL_LABEL[headerChannel]}
                  </div>
                ))}
                {UPDATE_TRAINS.map((rowTrain, rowIndex) => (
                  <Fragment key={rowTrain}>
                    <div
                      className="settings-slots__row-header"
                      aria-hidden="true"
                    >
                      {TRAIN_LABEL[rowTrain]}
                    </div>
                    {UPDATE_CHANNELS.map((slotChannel, columnIndex) => {
                      // Row-major, exactly how SLOT_ORDER is built — so the
                      // arrow-key walk and the render can never disagree
                      // about which tile an index names.
                      const index = rowIndex * COLUMNS + columnIndex;
                      const release = releaseVersions?.[rowTrain]?.[slotChannel];
                      return (
                        // The link is a SIBLING of the tile, not a child: the
                        // tile is the radio, and an interactive element nested
                        // inside one is neither valid HTML nor reachable by
                        // keyboard. Picking a slot rewrites which build the app
                        // installs, so reading the notes first has to be
                        // possible WITHOUT picking — that is the whole reason
                        // all four are here rather than one link under the
                        // selected slot.
                        <div key={slotChannel} className="settings-slot-cell">
                          <SlotTile
                            train={rowTrain}
                            channel={slotChannel}
                            release={release}
                            loading={!releasesSettled}
                            unread={releasesError !== undefined}
                            selected={index === selectedIndex}
                            installed={sameVersion(release?.version, appVersion)}
                            tabbable={index === selectedIndex}
                            onSelect={() => {
                              props.onSelectionChange({
                                train: rowTrain,
                                channel: slotChannel
                              });
                            }}
                            onKeyDown={handleSlotKeyDown(index)}
                            registerRef={(element) => {
                              slotRefs.current[index] = element;
                            }}
                          />
                          {/* Gated on the version rather than left to the
                              control's own `url === undefined` check, so the
                              accessible name is written from a string TS has
                              proved is there — the matrix renders four of
                              these at once, and an unnamed one is not a
                              usable list entry. */}
                          {release?.version === undefined ? null : (
                            <ReleaseNotesLink
                              url={releaseNotesUrl(release.version)}
                              className="settings-slot-notes"
                              ariaLabel={`Release notes for ${TRAIN_LABEL[rowTrain]} ${CHANNEL_LABEL[slotChannel]} ${release.version}`}
                            />
                          )}
                        </div>
                      );
                    })}
                  </Fragment>
                ))}
              </div>
            }
          />
          <SettingsField
            label="Check now"
            sub="PwrGit also checks on its own. This asks immediately."
            help={
              updateResult ? (
                <span
                  className={
                    updateResult.status === "error"
                      ? "settings-update-channel__result settings-update-channel__result--error"
                      : "settings-update-channel__result"
                  }
                  role={updateResult.status === "error" ? "alert" : undefined}
                >
                  {updateResultText(updateResult)}
                  {/* Inline, inside the same line, because it is scoped to the
                      version that line just named — an "Update ready: v0.16.1"
                      with no way to find out what v0.16.1 holds was the gap
                      this whole change closes. */}
                  <ReleaseNotesLink
                    url={statusNotesUrl}
                    className="settings-notes-link"
                  />
                </span>
              ) : undefined
            }
            control={
              <div className="settings-update-channel">
                {downloadedVersion ? (
                  <div className="settings-update-channel__restart">
                    <button
                      aria-label={`Restart to Update (${downloadedVersion})`}
                      className="settings-button settings-button--primary"
                      type="button"
                      disabled={updateRestarting}
                      onClick={() => {
                        void handleRestartUpdate();
                      }}
                    >
                      Restart to Update ({downloadedVersion})
                    </button>
                    {updateRestartError ? (
                      <span
                        className="settings-update-channel__result settings-update-channel__result--error"
                        role="alert"
                      >
                        {updateRestartError}
                      </span>
                    ) : null}
                    {/* Under the button that commits to it — but BELOW the
                        failure, which belongs against the button that raised
                        it. This is the one version the pane names without any
                        check having run in this window: a background download
                        put it there. */}
                    <ReleaseNotesLink
                      url={restartNotesUrl}
                      className="settings-notes-link"
                      ariaLabel={`Release notes for v${downloadedVersion}`}
                    />
                  </div>
                ) : null}
                <button
                  className="settings-button"
                  type="button"
                  disabled={props.saving || updateChecking}
                  onClick={() => {
                    void handleCheckForUpdate();
                  }}
                >
                  <BusyLabel busy={updateChecking} idle="Check for Update" working="Checking…" />
                </button>
              </div>
            }
          />
          <ManualUpdateInstructions instructions={manualInstructions} />
        </div>
      </SettingsSection>
    </SettingsSectionStack>
  );
}
