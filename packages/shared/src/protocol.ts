import type { StackAction, StackApplied, StackConflict, StackPlanPreview, StackSnapshot } from "./stacks";
import type {
  SparseCheckoutAction,
  SparseCheckoutApplyRequest,
  SparseCheckoutApplyResult,
  SparseCheckoutPlan,
  SparseCheckoutStatus,
  SparseDirectoryListing
} from "./sparse-checkout";
// Typed Commands + Events registry — the single source of truth for the
// command-bus across main / preload / renderer.
//
// Adding a command: declare it in `Commands`, then register a handler in
// apps/desktop/src/main. The renderer's `dispatch(name, req)` picks up the
// new command's request/response types for free.
//
// This registry grows per milestone. Milestone A defines the foundation
// (ping) plus the profile + repo-discovery surface the sidebar needs; later
// milestones extend `Commands`/`Events` with worktree-state, changes, remote,
// graph, and rebase entries.

import type { HotCpuProfileCapturedEvent } from "./hot-cpu-profile";
import type { CloneHistoryLimit, DeepenHistoryMode, DeepenHistoryResult } from "./shallow-history";
import { DEFAULT_HOT_CPU_RULES, type HotCpuCaptureRules, type HotCpuRuleOverride } from "./hot-cpu-rules";
import type { StartupCpuProfileCapturedEvent } from "./startup-cpu-profile";
import type { ForgeHostMap } from "./forge-remote";
import type { ConsolidationPlan, ConsolidationResult } from "./consolidation";
import type { ForgeSignInEvent, ForgeSignInMode } from "./forge-sign-in";
import type { ContributionAccountScope, ContributionCoverage, ContributionIdentity, ContributionLedger, ContributionProgress, ContributionSyncMode } from "./contributions";
import type { GhDefaultRepository, HookRun, IgnoreDestination, IgnoreOptions, IgnorePatternChoice, IgnoredSummary, RepositorySetup, SetupIgnoreTest } from "./git-discovery";
import type { MaintenanceScope, MaintenanceAction, MaintenanceSummary, MaintenanceProgress, MaintenanceCurrent, BranchCleanupKeepDays } from "./maintenance";
import { DEFAULT_BRANCH_CLEANUP_OPTIONS } from "./maintenance";
import type { ClonesOffer } from "./clones-offer";
import type { NewRootChoice, RepoSearchProgress, RepoSearchResult, SuggestedRoot } from "./repo-search";
import type { ManagedGitProgress, ManagedGitStatus, ManagedGitTrack } from "./managed-git";
import { STALE_AGE_DAYS, type WorktreeFinishedAfterDays } from "./prunable";
import type {
  BranchRef,
  RetrackMove,
  RetrackReview,
  TrackingChoices,
  BulkSyncForkMode,
  AutomaticSyncPause,
  BulkSyncMode,
  BulkSyncProgress,
  BulkSyncSummary,
  CloneCatalog,
  SshHostTrustProposal,
  CloneDestination,
  CloneProgress,
  CloneProtocol,
  CloneRepository,
  CloneSearchResult,
  ForgeHost,
  ForgeKind,
  ForgeOwner,
  ForkCheckoutPreflight,
  ForkDialogPrepared,
  ForkPreflight,
  ForkProgress,
  ForkStatus,
  ForkTrackingOffer,
  ForkSyncOutcome,
  ForkSyncPush,
  RepoIdentity,
  RepoIdentityRefreshOutcome,
  PushRefPlan,
  PushRefResult,
  PushPublishTarget,
  RemoteActivity,
  RemoteActivityKind,
  RemoteBranchDiscoveryResult,
  FetchBranchResult,
  ChangeSet,
  GitOperationKind,
  OperationContinueOutcome,
  OperationState,
  PullStashReview,
  Commit,
  CommitFileChange,
  CommitStats,
  FileBlamePage,
  FileContents,
  FileHistoryPage,
  FileInsightContext,
  FileSearchHit,
  GitHubCommitAuthorIdentityLookup,
  CommitAuthorPerson,
  GraphLog,
  GitLfsReport,
  LaneGraph,
  ForgeStatus,
  PrSummary,
  ChangeRequestEntry,
  ChangeRequestList,
  ChangeRequestLocation,
  ChangeRequestView,
  Profile,
  PruneScanProgress,
  PruneScanSummary,
  ReclaimPlan,
  ReclaimProgress,
  ReclaimSummary,
  ProfileId,
  ProfileThemeOverride,
  PartialFileDiff,
  RebaseCommitRef,
  RebaseCheckResult,
  RebaseOperation,
  RebasePlan,
  HistoryEditProgram,
  RemoteBranchPage,
  RemoteTagAction,
  RemoteTagPlan,
  RemoteTagResult,
  RemoteDivergence,
  BranchReveal,
  RemoteResetMode,
  RemoteResetPreview,
  RemoteResetSnapshot,
  Repo,
  ClonedRepo,
  RepoId,
  RepoRefs,
  RemoteEndpoint,
  ProjectCardInfo,
  ResetTargets,
  ResolvedCommit,
  RemoteTagMode,
  RemoteTagVisibility,
  TagAdoptResult,
  TagDetails,
  TagSourceState,
  TagStatusFilter,
  TagStatusPage,
  TagSummary,
  RepoSearchHit,
  RepoWorktreeRefresh,
  GitIdentityRead,
  SearchHitStatus,
  SubmoduleSnapshot,
  SshRemoteRecovery,
  GitReflinkStatus,
  GitRuntimeStatus,
  StashDetails,
  StashEntry,
  WorktreeState
} from "./types";
import type {
  CommitIdentityInspection,
  FolderIdentityReport,
  FolderSyncPlan,
  MachineGitIdentity
} from "./commit-identity";
import type { ImagePreview, ImageRevision } from "./image";
import type { DomainIconSet, ProfileAvatar } from "./profile-avatar";
import type {
  AgentAccessSnapshot,
  AgentConsentPrompt,
  AgentConsentDecision,
  McpAgentPolicySnapshot,
  McpAgentRole,
  McpAgentRoleInput,
  McpAgentRolePatch,
  McpAgentSession
} from "./mcp-policy";
import type { SettingsRoute } from "./settings-pages";
import type {
  HiddenRepo,
  RemovalDecisions,
  RepoRemovalProgress,
  RepoRemovalResult,
  RepoRemovalReview
} from "./repo-removal";

export type ProfileList = {
  activeProfileId: ProfileId | null;
  profiles: Profile[];
};

/** One line in the main-process app log (ring-buffered, streamed live). */
export type LogEntry = {
  /** Monotonic id — lets the Logs window dedupe snapshot vs live stream. */
  sequence: number;
  timestamp: number;
  level: "error" | "warn" | "info" | "debug";
  scope: string;
  /** Pre-formatted `[ts] [level] (scope) text` line. */
  line: string;
};

/**
 * An error the renderer could not handle, forwarded so it lands in the app log.
 * A render error unmounts React's tree while the renderer process lives on, so
 * nothing in main sees it unless the renderer says so.
 */
export type RendererErrorReport = {
  /** Which hook saw it: a window listener or one of React's root callbacks. */
  source:
    | "window-error"
    | "unhandled-rejection"
    | "react-uncaught"
    | "react-caught"
    | "react-recoverable";
  message: string;
  stack?: string;
  /** React's component stack, for the three `react-*` sources. */
  componentStack?: string;
  /** `location.hash` — which window kind (main, #logs, #settings…). */
  view?: string;
};

export type LogSnapshot = {
  entries: LogEntry[];
  /** Older entries were dropped from the ring buffer. */
  truncated: boolean;
  /** On-disk log file, when file logging is active. */
  logFilePath: string | null;
};

/** A first-party or bundled notice document displayed inside the desktop app. */
export type AppDocumentKind = "license" | "third-party-notices" | "changelog";

/** Each document window's title — shared so the viewer can show it before the
 *  read returns, instead of a guess that is wrong for every other kind. */
export const APP_DOCUMENT_TITLES: Readonly<Record<AppDocumentKind, string>> = {
  license: "PwrGit License",
  "third-party-notices": "PwrGit Third-Party Notices",
  changelog: "PwrGit Changelog"
};

export type AppDocument = {
  kind: AppDocumentKind;
  title: string;
  content: string;
};

export type CreateProfileRequest = {
  name: string;
  email: string;
  authorName?: string;
  kind?: string;
  org?: string;
  /** Fixed window palette; omit to inherit the app setting. */
  theme?: ProfileThemeOverride;
  roots?: string[];
  /** Canonical forge hostnames shown in this profile; omit for all enabled forges. */
  forgeHosts?: string[];
  /** What the avatar tile draws; omit for automatic. */
  avatar?: ProfileAvatar;
};

export type UpdateProfileRequest = {
  profileId: ProfileId;
  name?: string;
  email?: string;
  authorName?: string;
  org?: string;
  /** Fixed window palette, null to return to the app setting. */
  theme?: ProfileThemeOverride | null;
  /** List the profile in the Profiles menu (see `Profile.showInMenu`). */
  showInMenu?: boolean;
  /** Canonical forge hostnames shown in this profile; null returns to all enabled forges. */
  forgeHosts?: string[] | null;
  /** What the avatar tile draws; null returns to automatic. */
  avatar?: ProfileAvatar | null;
};

/** Destructive profile operations require the current name as a race-safe,
 *  human-readable confirmation guard. */
export type DeleteProfileRequest = {
  profileId: ProfileId;
  expectedName: string;
};

export type ProfileDeletion = {
  deletedProfileId: ProfileId;
  /** Deletion is rejected for the final profile, so this is always concrete. */
  activeProfileId: ProfileId;
  profiles: Profile[];
};

// App settings (Settings window). Experimental + diagnostics sections are
// stored sparsely in settings.json; reads return a fully-defaulted snapshot.

export const HOT_CPU_START_DELAYS_MS = [0, 5_000, 10_000] as const;
export type HotCpuStartDelayMs = (typeof HOT_CPU_START_DELAYS_MS)[number];
export function isHotCpuStartDelayMs(value: number): value is HotCpuStartDelayMs {
  return (HOT_CPU_START_DELAYS_MS as readonly number[]).includes(value);
}

export const HOT_CPU_TRIGGER_MODES = ["spike", "sustained", "slowburn"] as const;
export type HotCpuTriggerMode = (typeof HOT_CPU_TRIGGER_MODES)[number];
export function isHotCpuTriggerMode(value: string): value is HotCpuTriggerMode {
  return (HOT_CPU_TRIGGER_MODES as readonly string[]).includes(value);
}

/** Renderer heap snapshots captured per hot-CPU profile; hard cap. */
export const HOT_CPU_HEAP_SNAPSHOT_LIMIT_MAX = 3;

// Diagnostics tuning defaults, shared so the Settings UI copy and the main
// process resolvers can never drift. Env vars (PWRGIT_*) override at runtime.
export const HEAP_MONITOR_TUNING = {
  intervalMs: 5_000,
  deltaThresholdBytes: 100 * 1024 * 1024,
  maxSnapshots: 5
} as const;

export const HOT_CPU_TUNING = {
  intervalMs: 2_000,
  thresholdPercent: 50,
  slowburnThresholdPercent: 15,
  profileDurationMs: 15_000
} as const;

/** Diagnostics forced on by PWRGIT_* env vars — shown in the UI so a switch
 *  reading "Off" can't hide an env-armed profiler. */
export type DiagnosticsEnvOverrides = {
  heapMonitorForcedOn: boolean;
  hotCpuProfilingForcedOn: boolean;
  hotCpuRuleOverride?: HotCpuRuleOverride;
  startupCpuProfilingForcedOn: boolean;
};

/**
 * Sidebar text-size notches. "md" is the tuned default and, like the theme,
 * carries no attribute — only non-default notches stamp `data-sidebar-text`
 * on <html>, where `tokens.css` picks them up.
 */
export const SIDEBAR_TEXT_SIZES = ["xs", "sm", "md", "lg", "xl"] as const;
export type SidebarTextSize = (typeof SIDEBAR_TEXT_SIZES)[number];

export function isSidebarTextSize(value: unknown): value is SidebarTextSize {
  return (
    typeof value === "string" &&
    (SIDEBAR_TEXT_SIZES as readonly string[]).includes(value)
  );
}

/** Row density. "comfortable" is the default and carries no attribute. */
export const SIDEBAR_DENSITIES = ["comfortable", "compact"] as const;
export type SidebarDensity = (typeof SIDEBAR_DENSITIES)[number];

export function isSidebarDensity(value: unknown): value is SidebarDensity {
  return (
    typeof value === "string" &&
    (SIDEBAR_DENSITIES as readonly string[]).includes(value)
  );
}

/** App-level color-theme preference. `system` follows the OS in real time. */
export const APPEARANCE_THEMES = ["system", "dark", "light"] as const;
export type AppearanceTheme = (typeof APPEARANCE_THEMES)[number];
export type ResolvedAppearanceTheme = Exclude<AppearanceTheme, "system">;

/** Preserve the app's historical dark appearance for existing installations. */
export const APPEARANCE_THEME_DEFAULT: AppearanceTheme = "dark";

export function isAppearanceTheme(value: unknown): value is AppearanceTheme {
  return (
    typeof value === "string" &&
    (APPEARANCE_THEMES as readonly string[]).includes(value)
  );
}

export function isProfileThemeOverride(
  value: unknown
): value is ProfileThemeOverride {
  return value === "dark" || value === "light";
}

export type AppAppearance = {
  theme: AppearanceTheme;
  resolvedTheme: ResolvedAppearanceTheme;
};

/**
 * Where a branch created from a commit gets checked out. "none" leaves the
 * working copies alone (just the ref), "new-worktree" adds one under the
 * worktree root, "here" switches the worktree the branch was created from.
 */
export const BRANCH_CHECKOUT_TARGETS = ["none", "new-worktree", "here"] as const;
export type BranchCheckoutTarget = (typeof BRANCH_CHECKOUT_TARGETS)[number];
export const BRANCH_CHECKOUT_TARGET_DEFAULT: BranchCheckoutTarget = "none";

export function isBranchCheckoutTarget(
  value: unknown
): value is BranchCheckoutTarget {
  return (
    typeof value === "string" &&
    (BRANCH_CHECKOUT_TARGETS as readonly string[]).includes(value)
  );
}

/**
 * Remote branches carried inline on `repo:refs`, per remote. The sidebar
 * disclosure renders six rows, so shipping more buys nothing — and shipping
 * all of them cost 1.5 MB of JSON on a fetched fork network.
 */
export const REMOTE_BRANCH_PREVIEW = 6;

/** Default page size for `repo:remoteBranches`. */
export const REMOTE_BRANCH_PAGE_SIZE = 50;

/** Upper bound a renderer cannot talk its way past, so one page stays one page. */
export const REMOTE_BRANCH_PAGE_MAX = 200;

/** Local tags carried inline on repo:refs for the collapsed sidebar. */
export const TAG_PREVIEW = 6;

/** Default and maximum page sizes for repo:tagStatus. */
export const TAG_PAGE_SIZE = 50;
export const TAG_PAGE_MAX = 200;

/** Opening the Tags tab re-lists the published remote's tags past this age. */
export const TAG_SOURCE_VIEW_TTL_MS = 10 * 60_000;
/** A successful toolbar Fetch or Pull re-lists them past this age. */
export const TAG_SOURCE_SYNC_TTL_MS = 60 * 60_000;

/** Latest is smoke-checked; Prerelease is newer and may not install. */
export const UPDATE_CHANNELS = ["latest", "prerelease"] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];
export const UPDATE_CHANNEL_DEFAULT: UpdateChannel = "latest";

/** Stable is the 1.0 train; Beta follows main. */
export const UPDATE_TRAINS = ["stable", "beta"] as const;
export type UpdateTrain = (typeof UPDATE_TRAINS)[number];
export const UPDATE_TRAIN_DEFAULT: UpdateTrain = "stable";

export function isUpdateChannel(value: unknown): value is UpdateChannel {
  return (
    typeof value === "string" &&
    (UPDATE_CHANNELS as readonly string[]).includes(value)
  );
}

export function isUpdateTrain(value: unknown): value is UpdateTrain {
  return (
    typeof value === "string" &&
    (UPDATE_TRAINS as readonly string[]).includes(value)
  );
}

/** The two selectable axes. This is the pair a renderer may patch, and the
 *  pair {@link inferUpdateSelection} derives from a version string. */
export type UpdatesSettings = {
  channel: UpdateChannel;
  train: UpdateTrain;
};

/** Where the persisted train/track pair came from.
 *
 *  `"inferred"` means nobody has picked a slot yet, so the pair is derived
 *  from the RUNNING BINARY's version on every hydration — install an alpha
 *  and you follow the alpha feed, install a stable build and you follow
 *  Stable Latest. `"user"` means somebody clicked a slot in Settings, and
 *  the pair is pinned until they click another one.
 *
 *  Without this flag the two states are indistinguishable on disk: a stored
 *  `stable`/`latest` is equally "the default nobody touched" and "the choice
 *  somebody made". PwrGit persists both axes on every click, so the moment a
 *  user so much as reopens the pane and taps the segment they are already on,
 *  their install is frozen on that feed — a later hand-installed alpha is then
 *  offered the last stable forever and never told about the newer alpha it
 *  came from. An `-alpha` / `-beta` tag is evidence of the Beta train, and it
 *  should keep winning until somebody says otherwise. */
export type UpdateSelectionSource = "inferred" | "user";

export function isUpdateSelectionSource(
  value: unknown
): value is UpdateSelectionSource {
  return value === "inferred" || value === "user";
}

/** The stored selection: the pair, plus who chose it. Main-owned —
 *  `selectionSource` is derived in the write path, never accepted from a
 *  renderer, which is why {@link AppSettingsPatch} carries only the pair. */
export type UpdatesSelection = UpdatesSettings & {
  selectionSource: UpdateSelectionSource;
};

/** Runtime/build identity assembled in main; the renderer has no Node access. */
export type AppIdentity = {
  name: string;
  version: string;
  /** Release train/track inferred from the installed binary's version suffix. */
  release: UpdatesSettings;
  buildType: "packaged" | "development";
  platform: {
    name: string;
    version: string;
    arch: string;
  };
  electronVersion: string;
  /** Sanitized, copy-ready identity suitable for a bug report. */
  diagnosticsText: string;
};

/** What a profile window was showing, for Help → Copy Diagnostics Info. */
export type DiagnosticsRepositoryContext = {
  name: string;
  path: string;
  worktreePath: string | null;
  branch: string | null;
};

/** Settings → Troubleshooting → Process IDs: the live Electron process table. */
export type AppProcessIds = {
  /** `main=311 gpu=315 renderer=330,341 …` — the line `main.log` records. */
  line: string;
  /** The build identity plus that line, ready to paste into a report. */
  diagnosticsText: string;
};

// Last 1.0 core that used `-beta.N` as the Stable prerelease line. Builds
// at this core stay on Stable so a website Beta download cannot be confused
// with `v1.0.0-beta.50`.
const LEGACY_STABLE_BETA_CORE: [number, number, number] = [1, 0, 0];

function parseUpdateVersion(
  version: string
): { core: [number, number, number]; pre: string[] } | undefined {
  const trimmed = version.trim().replace(/^v/i, "");
  const match = trimmed.match(
    /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
  );
  if (!match) return undefined;
  const [, maj, min, patch, pre] = match;
  return {
    core: [Number(maj), Number(min), Number(patch)],
    pre: pre ? pre.split(".") : []
  };
}

/**
 * Map an INSTALLED app version onto the Settings update train/track, so a
 * GitHub or website download follows the feed it came from. This is the whole
 * rule for a selection whose {@link UpdateSelectionSource} is still
 * `"inferred"`: an `-alpha` binary is evidence of Beta/Prerelease, a `-beta`
 * binary is evidence of Beta/Latest, an `-rc` / `-prerelease` binary is
 * evidence of Stable/Prerelease, and a plain release means Stable/Latest.
 * Once somebody picks a slot in Settings the source flips to `"user"` and
 * this function is no longer consulted.
 *
 * `v1.0.0-beta.N` is the one exception: those tags were the STABLE prerelease
 * line before the trains split, so they stay on Stable.
 */
export function inferUpdateSelection(version: string): UpdatesSettings {
  const parsed = parseUpdateVersion(version);
  if (!parsed || parsed.pre.length === 0) {
    return {
      channel: UPDATE_CHANNEL_DEFAULT,
      train: UPDATE_TRAIN_DEFAULT
    };
  }
  const id = parsed.pre[0];
  if (id === "alpha") {
    return { channel: "prerelease", train: "beta" };
  }
  if (id === "prerelease" || id === "rc") {
    return { channel: "prerelease", train: UPDATE_TRAIN_DEFAULT };
  }
  if (id === "beta") {
    const isLegacyStableBeta =
      parsed.core[0] === LEGACY_STABLE_BETA_CORE[0] &&
      parsed.core[1] === LEGACY_STABLE_BETA_CORE[1] &&
      parsed.core[2] === LEGACY_STABLE_BETA_CORE[2];
    if (isLegacyStableBeta) {
      return {
        channel: UPDATE_CHANNEL_DEFAULT,
        train: UPDATE_TRAIN_DEFAULT
      };
    }
    return { channel: "latest", train: "beta" };
  }
  return { channel: "prerelease", train: UPDATE_TRAIN_DEFAULT };
}

/** The pair every pre-`selectionSource` settings file landed on when nobody
 *  had chosen: the pair the old write path filled in on any click, including
 *  a click on the segment already selected. This is a HISTORICAL FACT about
 *  files already on disk, so it is frozen here rather than read from
 *  `UPDATE_*_DEFAULT` — moving the shipped default later must not
 *  retroactively reclassify those files as deliberate pins and freeze that
 *  population on Stable Latest forever. */
const LEGACY_UNCHOSEN_UPDATE_PAIR: UpdatesSettings = {
  channel: "latest",
  train: "stable"
};

/** Classify a settings file written before `updates.selectionSource` existed.
 *  A complete pair that is NOT the historical unchosen pair could only have
 *  come from a deliberate click, so it reads as `"user"`. Everything else —
 *  no pair, a half pair, or that pair — is indistinguishable from "never
 *  chose", so it reads as `"inferred"` and gets re-derived from the running
 *  binary.
 *
 *  The one behavior change this can produce: an operator who deliberately
 *  pinned Stable/Latest while running an alpha is moved back onto
 *  Beta/Prerelease once. That is the same state as the bug it fixes — an
 *  alpha build being offered the last stable and never told about the newer
 *  alpha — and there is no signal on disk that separates the two. Their next
 *  click writes `"user"` and pins for good. */
function legacyUpdateSelectionSource(
  channel: UpdateChannel | undefined,
  train: UpdateTrain | undefined
): UpdateSelectionSource {
  if (channel === undefined || train === undefined) return "inferred";
  if (
    channel === LEGACY_UNCHOSEN_UPDATE_PAIR.channel &&
    train === LEGACY_UNCHOSEN_UPDATE_PAIR.train
  ) {
    return "inferred";
  }
  return "user";
}

/**
 * Resolve the stored selection against the running binary.
 *
 * While the source reads `"inferred"` the pair is RE-DERIVED on every
 * hydration from the version of the binary doing the reading, so installing
 * an alpha over a stable build (or the reverse) moves the feed with it
 * instead of stranding the install on a slot it can never advance from.
 * A `"user"` pin is honoured as stored.
 */
export function resolveUpdateSelection(
  stored: Partial<UpdatesSelection> | undefined,
  appVersion: string
): UpdatesSelection {
  const channel = isUpdateChannel(stored?.channel) ? stored.channel : undefined;
  const train = isUpdateTrain(stored?.train) ? stored.train : undefined;
  const source = isUpdateSelectionSource(stored?.selectionSource)
    ? stored.selectionSource
    : legacyUpdateSelectionSource(channel, train);
  // A pin is honoured even when one axis did not survive the round trip (a
  // truncated write, a hand edit that misspelled a value). Re-inferring the
  // whole pair there would silently discard the axis that IS valid and
  // un-pin the selection — on an alpha binary that quietly moves a
  // deliberate Stable pin onto the alpha feed. Fall back per axis instead.
  if (source === "user") {
    return {
      channel: channel ?? UPDATE_CHANNEL_DEFAULT,
      train: train ?? UPDATE_TRAIN_DEFAULT,
      selectionSource: "user"
    };
  }
  return {
    ...inferUpdateSelection(appVersion),
    selectionSource: "inferred"
  };
}

export type AppManualUpdateInstructions = {
  description: string;
  command?: string;
};

export type AppUpdateCheckResult =
  | { status: "skipped"; reason: string; manualUpdate?: AppManualUpdateInstructions }
  | { status: "error"; message: string; manualUpdate?: AppManualUpdateInstructions }
  | { status: "checking" }
  | { status: "no-update"; version: string }
  | { status: "downloaded"; version: string }
  | { status: "available"; version: string }
  | { status: "canceled"; version: string };

/** Bytes moved so far on the update payload. Optional throughout: a provider
 *  that reports no content length gives a percent and nothing else, and the
 *  meter has to degrade to that rather than print `NaN MB`. */
export type AppUpdateDownloadProgress = {
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
};

export type AppUpdateStatus =
  | { status: "idle" }
  | { status: "skipped"; reason: string; manualUpdate?: AppManualUpdateInstructions }
  | { status: "checking" }
  | { status: "no-update"; version: string }
  | { status: "available"; version: string }
  | ({ status: "downloading"; version: string } & AppUpdateDownloadProgress)
  | { status: "downloaded"; version: string }
  /** The user stopped the download. The release is still out there, so this
   *  is not `available` (which promises a download is under way) and not an
   *  `error` (nothing failed) — it stands until the next check. */
  | { status: "canceled"; version: string }
  | { status: "error"; message: string; manualUpdate?: AppManualUpdateInstructions };

/** Whether a download was actually running to stop. `false` is the ordinary
 *  race — the download finished while the click was in flight — not a fault. */
export type AppUpdateCancelResult = { canceled: boolean };

export type AppUpdateInstallResult =
  | { status: "restarting" }
  | { status: "error"; message: string; manualUpdate?: AppManualUpdateInstructions };

export type AppUpdateReleaseInfo = {
  version?: string;
  name?: string;
  url?: string;
  publishedAt?: string;
  unavailableReason?: string;
};

export type AppUpdateReleaseSlotVersions = {
  latest: AppUpdateReleaseInfo;
  prerelease: AppUpdateReleaseInfo;
};

export type AppUpdateReleaseVersions = {
  stable: AppUpdateReleaseSlotVersions;
  beta: AppUpdateReleaseSlotVersions;
  fetchedAt: number;
};

export type GeneralSettings = {
  /** Color theme across every app and auxiliary window. */
  theme: AppearanceTheme;
  /** Expose Reload, Force Reload, and Developer Tools in the View menu. */
  developerMode: boolean;
  /** Sidebar name/branch type scale (`--sidebar-title-size`). */
  sidebarTextSize: SidebarTextSize;
  /** Sidebar row density — trims row padding and list gaps. */
  sidebarDensity: SidebarDensity;
  /**
   * Let ⌘K answer with repositories, branches and change requests belonging to
   * the OTHER profiles, not just this window's. Picking one opens that
   * profile's window. Off by default: a result from a profile you are not
   * looking at is a surprise unless you asked for it.
   */
  searchAllProfiles: boolean;
  /**
   * Maintenance › Local branches: count a merged pull request whose head IS the
   * local tip as proof a branch is finished (squash and rebase merges).
   */
  branchCleanupPrProof: boolean;
  /** Combined maintenance: pause for branch review or remove proven candidates automatically. */
  maintenanceBranchMode: "review" | "auto";
  /** Maintenance › Local branches: keep branches touched within this many
   *  days. Null switches the age guard off. */
  branchCleanupKeepDays: BranchCleanupKeepDays | null;
  /** Maintenance › Worktrees: keep worktrees touched (a commit or a file
   *  change) within this many days. Null switches the guard off. */
  worktreeCleanupKeepDays: BranchCleanupKeepDays | null;
  /** Days without commits before a branch merged into the default branch
   *  counts as finished: the sidebar's Stale lens and the worktree sweep both
   *  read it. 0 is "right away". */
  worktreeFinishedAfterDays: WorktreeFinishedAfterDays;
  /**
   * Show the launch notice when Git outside PwrGit has no identity of its
   * own. On by default; switching it off is a deliberate "I only commit in
   * PwrGit", and the Settings card keeps reporting the state either way.
   */
  gitIdentityReminder: boolean;
  /**
   * The sync menu's "Check tags after sync": after a Fetch or Pull (toolbar,
   * bulk or timed), list the published remote's tags at most hourly per
   * repository and re-count the sidebar's "N tags differ". Never changes a
   * tag. On by default; the Tags tab's own check does not depend on it.
   */
  tagCheckAfterSync: boolean;
  /**
   * The sync menu's "Sync forks with upstream": during Pull all / Pull recent
   * (manual and scheduled), fast-forward clean fork branches from their
   * upstream source and leased-push to enabled fork remotes, honouring each
   * repository's Pull menu choice and per-remote fork sync preferences. On by
   * default.
   */
  syncForksOnBulkPull: boolean;
  /**
   * Settings › Git: Git runs with `checkout.reflink` on,
   * so checkouts clone files the main checkout holds unchanged. Applies only
   * while the Git in use supports it; with any other Git the switch is shown
   * disabled. Set in PwrGit's generated system config for the bundle (where
   * the user's own config still wins) and as `-c` for an installed Git;
   * nothing is written to the user's Git config.
   */
  gitReflinkCheckout: boolean;
  /**
   * Settings › Profiles › By folder: PwrGit keeps an `includeIf` per profile
   * root in the global Git config. Set only by `identity:setFolderSync`,
   * which writes the config, never by `settings:update`.
   */
  gitIdentityByFolder: boolean;
};

export type ExperimentalSettings = {
  /** Lineage graph opens scoped to all branches instead of active ones. */
  lineageAllBranches: boolean;
};

/**
 * What the user has said about one forge host, and nothing more.
 *
 * Both fields are OPTIONAL on purpose: absent means "nobody has decided", which
 * is a different state from a decision that happens to match the default. `kind`
 * absent leaves the hostname heuristic in charge, and `enabled` absent leaves
 * the derived default (on when that CLI is signed in here) in charge. Writing a
 * resolved value back into config would freeze today's derivation into the file
 * and make a later sign-in unable to change anything.
 */
export type ForgeHostConfig = {
  /** Which product runs here, when the hostname cannot say. */
  kind?: ForgeKind;
  /** Whether PwrGit may talk to this host at all. */
  enabled?: boolean;
  /**
   * What to call this host on screen, when its own name is too long to draw.
   *
   * Display only — it never reaches a `--hostname` argument, a URL, or any
   * decision about which CLI to spawn. Absent means "nobody has named it" and
   * leaves `derivedForgeHostName` in charge, which is why the empty string is
   * how the pane CLEARS a name rather than a name of its own.
   */
  label?: string;
  /**
   * The CLI account PwrGit reads this host as, when the user pinned one.
   *
   * Absent means "whichever account the CLI has active" — `gh auth switch`
   * then moves PwrGit too. Present pins it: `gh auth token --user` mints the
   * token, and every `gh` spawn for the host carries it in its environment. A
   * pinned account that no longer resolves makes the host signed out; nothing
   * falls back to another account. Only products with
   * `FORGE_PRODUCTS[kind].accountChoice` honour it. The empty string is how
   * the pane CLEARS a pin, like `label`.
   */
  account?: string;
};

/** Per-host forge configuration, keyed by canonical lowercase hostname. */
export type ForgeSettings = {
  hosts: Record<string, ForgeHostConfig>;
};

/** Where a resolved forge-host value came from. The UI shows `auto` so a
 *  derived default never reads as a choice somebody made. */
export type ForgeValueSource = "auto" | "config" | "env";

/** One account a forge CLI holds for a host. */
export type ForgeHostAccount = {
  login: string;
  /** The account the CLI itself would use (`gh auth switch`). */
  active: boolean;
};

/** One forge host, resolved, as Settings renders it. */
export type ForgeHostRow = {
  host: string;
  kind: ForgeKind;
  /** Where the PRODUCT came from. `config` is the only value that means a
   *  person chose it, which is what makes the host removable — `origin` below
   *  answers a different question and must not be used for that. */
  kindSource: ForgeValueSource;
  enabled: boolean;
  enabledSource: ForgeValueSource;
  /** `cli` — a CLI is signed in here. `config` — the user added it and no CLI
   *  reports it, which is the row that offers a sign-in command. */
  origin: "cli" | "config";
  /**
   * The account PwrGit reads this host as: the pinned account when one is
   * chosen and still signed in, else the CLI's active account. Absent when a
   * pinned account no longer resolves — the host then reads as nobody, and
   * every surface that names an account must say so rather than name another.
   */
  account?: string;
  /** Every account the CLI holds for this host, when it can hold several
   *  (`gh`). Absent for a CLI with one account per host. */
  accounts?: ForgeHostAccount[];
  /** The account the user pinned (`ForgeHostConfig.account`), whether or not
   *  it still resolves. Absent means "the active account". */
  chosenAccount?: string;
  /**
   * The environment variable whose token this host reads with, when one
   * applies (`GITHUB_TOKEN` for github.com, `GH_ENTERPRISE_TOKEN` for the host
   * `GH_HOST` names). The name only — a token value never leaves main. While
   * set, the account choice does not apply.
   */
  tokenEnv?: string;
  scopes?: string[];
  /** The CLI that speaks to this host, for the remediation command. */
  cli: string;
  /** What the user called this host, unresolved. Absent means nobody has —
   *  `forgeHostName` derives one, and the pane shows that as a placeholder so
   *  an empty field never reads as an unnamed host. */
  label?: string;
};

/** A resource recording started in Settings stops this long after it starts. */
export const RESOURCE_USAGE_RECORDING_MS = 24 * 60 * 60_000;

export type DiagnosticsSettings = {
  /** Record local minute-level Electron CPU and Git workload samples, for
   *  `RESOURCE_USAGE_RECORDING_MS` from when it was turned on. */
  resourceUsageEnabled: boolean;
  /** ISO time the current recording stops. Main-owned: stamped when the
   *  switch turns on, cleared when it turns off or expires. Never taken from
   *  a renderer patch. */
  resourceUsageExpiresAt: string | null;
  /** Sample main + renderer heaps; auto-snapshot on growth spikes. */
  heapMonitorEnabled: boolean;
  /** Arm main-process and renderer CPU profiling with pre-trigger history. */
  hotCpuProfilingEnabled: boolean;
  hotCpuProfilingStartDelayMs: HotCpuStartDelayMs;
  hotCpuProfilingTriggerMode: HotCpuTriggerMode;
  hotCpuProfilingRules: HotCpuCaptureRules;
  hotCpuProfilingSlowburnThresholdPercent?: number;
  /** Keep a rolling Chromium trace while renderer hot CPU capture is armed. */
  hotCpuProfilingCaptureChromiumTrace: boolean;
  /** Also capture renderer heap snapshots around each hot-CPU profile. */
  hotCpuProfilingCaptureHeapSnapshot: boolean;
  /** 1..HOT_CPU_HEAP_SNAPSHOT_LIMIT_MAX snapshots per session. */
  hotCpuProfilingHeapSnapshotLimit: number;
  /** Profile the next app startup (main + first window) once. Main clears it
   *  as that launch begins, so it never repeats on its own. */
  startupCpuProfilingEnabled: boolean;
};

export const GENERAL_DEFAULTS: GeneralSettings = {
  theme: APPEARANCE_THEME_DEFAULT,
  developerMode: false,
  sidebarTextSize: "md",
  sidebarDensity: "comfortable",
  searchAllProfiles: false,
  branchCleanupPrProof: DEFAULT_BRANCH_CLEANUP_OPTIONS.prProof,
  maintenanceBranchMode: "review",
  branchCleanupKeepDays: DEFAULT_BRANCH_CLEANUP_OPTIONS.keepDays,
  worktreeCleanupKeepDays: 7,
  worktreeFinishedAfterDays: STALE_AGE_DAYS,
  gitIdentityReminder: true,
  tagCheckAfterSync: true,
  syncForksOnBulkPull: true,
  gitIdentityByFolder: false,
  gitReflinkCheckout: true
};

export const EXPERIMENTAL_DEFAULTS: ExperimentalSettings = {
  lineageAllBranches: false
};

export const DIAGNOSTICS_DEFAULTS: DiagnosticsSettings = {
  resourceUsageEnabled: false,
  resourceUsageExpiresAt: null,
  heapMonitorEnabled: false,
  hotCpuProfilingEnabled: false,
  hotCpuProfilingStartDelayMs: 0,
  hotCpuProfilingTriggerMode: "sustained",
  hotCpuProfilingRules: DEFAULT_HOT_CPU_RULES,
  hotCpuProfilingCaptureChromiumTrace: false,
  hotCpuProfilingCaptureHeapSnapshot: false,
  hotCpuProfilingHeapSnapshotLimit: 2,
  startupCpuProfilingEnabled: false
};

export type AppSettingsSnapshot = {
  general: GeneralSettings;
  experimental: ExperimentalSettings;
  diagnostics: DiagnosticsSettings;
  updates: UpdatesSelection;
  /** Per-host forge configuration. Sparse: only hosts somebody has decided
   *  something about appear, so an empty map is the ordinary state. */
  forges: ForgeSettings;
  diagnosticsEnv: DiagnosticsEnvOverrides;
  /** Directory diagnostics sessions (profiles, snapshots) are written to. */
  diagnosticsOutputRoot: string;
};

export type AppSettingsPatch = {
  general?: Partial<GeneralSettings>;
  experimental?: Partial<ExperimentalSettings>;
  diagnostics?: Partial<DiagnosticsSettings>;
  /** Only the two selectable axes. `selectionSource` is main-owned derived
   *  state — the write path sets it to `"user"` whenever a patch names
   *  either axis, so a renderer can neither forget to send it nor forge it. */
  updates?: Partial<UpdatesSettings>;
  /** One host at a time, keyed by hostname. A `null` value clears that host's
   *  entry entirely — which is how the pane returns a host to `auto` rather
   *  than writing today's derived value in as a choice. */
  forgeHosts?: Record<string, ForgeHostConfig | null>;
};

export interface Commands {
  "contribution:openWindow": { req: { profileId: string }; res: null };
  "contribution:ledger-hosts": {
    req: { profileId: string };
    res: { host: string; enabled: boolean }[];
  };
  "contribution:ledger-find": {
    req: { profileId: string; host: string; login?: string };
    res: ContributionLedger | null;
  };
  "contribution:ledger-verify": {
    req: { profileId: string; host: string };
    res: { identity: ContributionIdentity; ledger: ContributionLedger | null };
  };
  "contribution:ledger-read": { req: ContributionAccountScope; res: ContributionLedger | null };
  /** The running pass's progress alone: cheap enough to poll during a refresh. */
  "contribution:ledger-progress": { req: ContributionAccountScope; res: ContributionProgress | null };
  "contribution:ledger-sync": {
    req: ContributionAccountScope & { mode: ContributionSyncMode; timezone: string; requested?: ContributionCoverage };
    res: ContributionLedger | null;
  };
  "contribution:ledger-clear": { req: ContributionAccountScope; res: null };
  "contribution:ledger-cancel": { req: ContributionAccountScope; res: null };
  "navigation:record": { req: { profileId: string; selectedWorktreeId: string | null; visits?: Record<string, number> }; res: null };
  /** Liveness probe — proves the command-bus round-trip end to end. */
  ping: { req: void; res: string };

  // Profiles (U5). One window per profile: "switching" means opening (or
  // focusing) that profile's window, never repointing the current one.
  "profile:list": { req: void; res: ProfileList };
  /** Open (or focus) the window bound to a profile; optionally reveal a repo
   *  (and a specific worktree) there once it's up — cross-profile ⌘F picks. */
  "profile:openWindow": {
    req: {
      profileId: ProfileId;
      revealRepoId?: string;
      revealWorktreeId?: string;
      revealBranch?: BranchReveal;
    };
    res: null;
  };
  /** A window asks, once on boot, whether a reveal is queued for it. */
  "window:consumeReveal": {
    req: { profileId: ProfileId };
    res: {
      repoId: string | null;
      worktreeId: string | null;
      branch: BranchReveal | null;
    };
  };
  "profile:create": { req: CreateProfileRequest; res: Profile };
  "profile:update": { req: UpdateProfileRequest; res: Profile };
  /**
   * Put the profiles in this order. The order is the Profiles menu's order,
   * so it also decides which profile gets which ⌘1–⌘9 shortcut. The request
   * must name every profile exactly once.
   */
  "profile:reorder": { req: { profileIds: ProfileId[] }; res: ProfileList };
  /** Remove a profile and its PwrGit-owned index data. Git directories and
   *  worktrees on disk are never touched. The final profile cannot be deleted. */
  "profile:delete": { req: DeleteProfileRequest; res: ProfileDeletion };
  /** Replace a profile's scan roots wholesale, then rescan. */
  "profile:setRoots": {
    req: { profileId: ProfileId; roots: string[] };
    res: Repo[];
  };
  /**
   * Look through a profile's roots again now, past the daily throttle (Add ▾
   * → Rescan folders). `added` names the repositories this scan listed that
   * were not listed before it, so the answer can say what it found.
   */
  "profile:rescan": {
    req: { profileId: ProfileId };
    res: { repos: Repo[]; added: Repo[] };
  };
  /**
   * Find my repositories: walk the home folder (names only, three levels,
   * never inside a repository) and propose the folders that hold
   * repositories. Adds nothing. One search per window: a second request
   * supersedes the first, which answers `superseded`. Progress arrives as
   * `repo:searchProgress` with this `searchId`.
   */
  "repo:searchHome": {
    req: { searchId: string; profileId: ProfileId; includeProtected: boolean };
    res: RepoSearchResult;
  };
  /** Stop a running search; it answers with what it found so far. */
  "repo:stopSearch": { req: { searchId: string }; res: null };
  /** The suggested repository folders under home, and which exist. */
  "profile:suggestedRoots": { req: void; res: SuggestedRoot[] };
  /**
   * Create a repository folder if it does not exist, add it to the profile
   * and scan. Accepts only a suggested name under home or a path the system
   * folder picker returned (`NewRootChoice`).
   */
  "profile:createRoot": {
    req: { profileId: ProfileId; root: NewRootChoice };
    res: { path: string; created: boolean; repos: Repo[] };
  };
  /** Mark a profile's first-run setup finished. Sent on Finish and on Skip;
   *  a Help-menu replay does not send it, so the flag stays true once set. */
  "profile:completeOnboarding": {
    req: { profileId: ProfileId };
    res: Profile;
  };
  /**
   * The icons an email domain offers for a profile's avatar. Main asks the
   * domain once and caches the answer; later calls read the cache and never
   * wait on the network. `refresh` asks again now (the picker's Look again).
   * A first call answers `checking` and `profile:domainIconsChanged` follows.
   */
  "profile:domainIcons": {
    req: { domain: string; refresh?: boolean };
    res: DomainIconSet;
  };
  /**
   * The git identity a commit would actually carry, asked of git itself.
   *
   * `git config --get` resolves section scoping, precedence and `include` /
   * `includeIf` — none of which the first-run seed's regex over `~/.gitconfig`
   * can see. That seed can read a name out of one section and an email out of
   * another, or come back empty while `git config` answers fine, so the wizard
   * must not repeat it.
   */
  "git:readIdentity": { req: void; res: GitIdentityRead };
  /**
   * Who a PwrGit commit in this checkout records, what Git outside PwrGit
   * resolves here, and what recent commits already recorded. Every value is
   * Git's own resolution, so the commit footer never promises an identity Git
   * would not write.
   */
  "identity:inspect": {
    req: { worktreeId: string };
    res: CommitIdentityInspection;
  };
  /**
   * Git's identity outside any repository. `claimNotice` asks whether THIS
   * window shows the launch notice; main answers yes to one window at a time.
   */
  "identity:machine": {
    req: { claimNotice?: boolean };
    res: MachineGitIdentity;
  };
  /** "Not now" on the launch notice: quiet for the rest of this launch. */
  "identity:dismissNotice": { req: void; res: null };
  /**
   * Write `user.name` and `user.email` with `git config --global`, at an
   * explicit click after a preview. The answer is Git's identity re-read
   * afterwards, which is the only proof the write took effect.
   */
  "identity:writeGlobal": {
    req: { name: string; email: string };
    res: MachineGitIdentity;
  };
  /**
   * What Git outside PwrGit records in each profile's indexed repositories,
   * asked of Git per repository. `profileId` narrows the answer to one
   * profile (the profile popup); omitted, every profile (Settings).
   */
  "identity:folders": {
    req: { profileId?: ProfileId };
    res: FolderIdentityReport;
  };
  /** The files and lines "Match Git to each profile" would write (on) or
   *  remove (off). Reads only. */
  "identity:folderPlan": {
    req: { enabled: boolean };
    res: FolderSyncPlan;
  };
  /**
   * Switch "Match Git to each profile" and apply it: write PwrGit's
   * `includeIf` per profile root and one include file per profile, or remove
   * them all. The answer is re-read from Git afterwards.
   */
  "identity:setFolderSync": {
    req: { enabled: boolean };
    res: FolderIdentityReport;
  };
  /** Unset a repository's own `user.email` (and `user.name` when its profile
   *  sets one) from its local config, so the profile's folder identity wins. */
  "identity:clearRepoOverride": {
    req: { repoId: string };
    res: FolderIdentityReport;
  };

  "stack:list": {
    req: { repoId: RepoId; profileId: ProfileId };
    res: StackSnapshot;
  };

  "stack:plan": {
    req: { repoId: RepoId; profileId: ProfileId; stackId: string; action: StackAction };
    res: StackPlanPreview;
  };
  "stack:apply": {
    req: { repoId: RepoId; profileId: ProfileId; planId: string; cleanPrefix?: boolean; worktreeId?: string };
    res: StackApplied;
  };
  "stack:resolve": {
    req: { repoId: RepoId; profileId: ProfileId; planId: string };
    res: StackConflict;
  };
  "stack:conflict": {
    req: { repoId: RepoId; profileId: ProfileId; stackId: string };
    res: StackConflict | null;
  };
  "stack:finishConflict": {
    req: { repoId: RepoId; profileId: ProfileId; planId: string; close?: boolean };
    res: { applied?: StackApplied; plan?: StackPlanPreview };
  };
  "stack:recover": {
    req: { repoId: RepoId; profileId: ProfileId };
    res: null;
  };
  "stack:undo": {
    req: { repoId: RepoId; profileId: ProfileId; operationId: string };
    res: null;
  };

  // Repos & discovery (U6)
  /**
   * The profile's repositories, or only `repoIds` among them (an answer may
   * omit one that is gone or hidden). The sidebar asks for `repoIds` when a
   * `repo:changed` names them.
   */
  "repo:list": {
    req: { profileId?: ProfileId; repoIds?: RepoId[] };
    res: Repo[];
  };
  /**
   * Take a repository out of one profile's view without touching disk. The
   * sidebar, lenses, counts, bulk sync, maintenance and ⌘K
   * all leave it out from then on; a rescan still finds it, and still hides
   * it. Keyed by the repository's path, so the hide outlives its repo row.
   */
  "repo:hide": {
    req: { profileId: ProfileId; repoId: RepoId };
    res: HiddenRepo;
  };
  /** Undo a hide, or forget one whose repository is no longer on disk. */
  "repo:unhide": { req: { profileId: ProfileId; path: string }; res: null };
  /** One profile's hidden repositories, or every profile's when omitted
   *  (Settings → Profiles lists them all, grouped). */
  "repo:hiddenList": {
    req: { profileId?: ProfileId };
    res: HiddenRepo[];
  };
  /**
   * Inspect every checkout of a repository before removing it: dirt,
   * untracked files, commits on no remote, operations in progress, locks,
   * stashes and local branches nothing has checked out. Reads only.
   */
  "repo:removalReview": {
    req: {
      repoId: RepoId;
      /** Pass one to make this review cancellable via `repo:cancelRemovalReview`. */
      operationId?: string;
    };
    res: RepoRemovalReview;
  };
  "repo:cancelRemovalReview": {
    req: { operationId: string };
    res: { cancelled: boolean };
  };
  /**
   * Move a repository's linked worktrees and then its main checkout to the
   * Trash. Main reviews again and refuses (`review_changed`) unless every
   * item of the fresh review is safe or answered; Push first is done by the
   * caller beforehand, so only keep / discard arrive here. A Keep turns this
   * into removing only the other worktrees. `confirmName` must equal the
   * repository's name when a full removal discards work. A failed Trash move
   * stops before the main checkout; `deletePermanently` names folders the
   * user then chose to delete outright instead.
   */
  "repo:remove": {
    req: {
      operationId: string;
      repoId: RepoId;
      decisions: RemovalDecisions;
      confirmName?: string;
      deletePermanently?: string[];
    };
    res: RepoRemovalResult;
  };
  /** Reconcile one repo with Git, discovering external worktree changes. */
  "repo:refreshWorktrees": {
    req: { repoId: string };
    res: RepoWorktreeRefresh;
  };
  /** Read-only server-key inspection and comparison to published forge keys. */
  "forge:inspectSshHost": {
    req: { kind: ForgeKind; hostname: string };
    res: SshHostTrustProposal;
  };
  /** Explicit approval of the exact key retained in a main-owned proposal. */
  "forge:trustSshHost": { req: { proposalId: string }; res: null };
  /** What the clone and fork dialogs need to open: known owners and forge
   *  availability. Answered from SQLite and a cached probe — no forge call. */
  "repo:cloneCatalog": { req: { profileId: ProfileId }; res: CloneCatalog };
  /**
   * Repositories matching what the user typed, asked of the forge's own
   * search.
   *
   * The only channel that lists repositories, and it is driven by debounced
   * input alone. Its predecessor loaded every owner's repositories when the
   * dialog opened and filtered them client-side, which made the first paint
   * wait on one round trip per account.
   *
   * `query` is what is in the box: a bare term searches the known owners, and
   * `owner/term` scopes to that owner — so a partial slug still finds
   * something instead of only 404-ing the exact check.
   */
  "repo:searchCloneSources": {
    req: {
      profileId: ProfileId;
      query: string;
      host?: ForgeHost | "all";
      hostname?: string;
      /** Mark each row with the viewer's forks of it (`CloneRepository.viewerForks`).
       *  Opt-in: the lookup can hold the answer up to its budget, so only a
       *  dialog that draws the forks asks for them. */
      viewerForks?: boolean;
    };
    /** `skipped` names every instance an All search asked that failed, also
     *  when another instance returned rows. A scoped search that fails is an
     *  error instead: there is no other instance's rows to show beside it. */
    res: CloneSearchResult;
  };
  /** Clone destinations, loaded in a fast roots/MRU pass before nested prefixes. */
  "repo:cloneDestinations": {
    req: { profileId: ProfileId; includeNested: boolean };
    res: CloneDestination[];
  };
  /** Verify an exact `owner/name` that was not in the loaded owner catalogs. */
  "repo:checkCloneSource": {
    req: {
      profileId: ProfileId;
      nameWithOwner: string;
      host?: ForgeHost;
      /** The instance the slug was named on. Without it a self-managed host
       *  resolves to the forge's SaaS provider, which answers about a
       *  different repository that happens to share the slug. */
      hostname?: string;
      /** Also answer `viewerForks`, for a row the dialog draws. Only the
       *  exact-name check asks: the lineage lookup never reads it. */
      viewerForks?: boolean;
    };
    res: CloneRepository;
  };
  /** Validate a filesystem path as a Git repository clone source. */
  "repo:checkLocalCloneSource": {
    req: { profileId: ProfileId; path: string };
    res: CloneRepository;
  };
  /** Clone into a registered profile root/prefix and index the new checkout. */
  "repo:clone": {
    req: {
      operationId: string;
      profileId: ProfileId;
      nameWithOwner: string;
      /** Canonical local repository path; bypasses forge URL construction. */
      sourcePath?: string;
      protocol: CloneProtocol;
      parentPath: string;
      /** Which forge to clone from. Defaults to GitHub for older callers. */
      host?: ForgeHost;
      /** The forge's hostname, so a self-hosted instance clones from itself. */
      hostname?: string;
      /** When the source is a fork: its parent or network root, kept as a
       *  remote beside `origin` (`upstream` unless that name is taken). Main
       *  re-asks the forge and refuses a repository the source was not forked
       *  from. Absent or null adds nothing. */
      upstream?: string | null;
      /** A profile with no folder yet: create this one (if needed) and add it
       *  when the clone starts, and clone into it. `parentPath` is ignored.
       *  A failed or cancelled clone takes the folder back out. */
      newRoot?: NewRootChoice;
      /** Recent history only: the last N days (`--shallow-since`) or the
       *  latest N commits (`--depth`) of every branch and tag, always with
       *  `--no-single-branch`. Absent clones full history. Main refuses a
       *  limit `validateHistoryLimit` rejects, and a source that cannot honour
       *  it, rather than cloning everything. */
      history?: CloneHistoryLimit;
    };
    res: ClonedRepo;
  };
  /** Cancel an in-flight clone and remove any checkout it only partly made. */
  "repo:cancelClone": {
    req: { operationId: string };
    res: null;
  };
  /**
   * Everything the fork dialog needs before it creates anything: the source,
   * where the fork would land, whether it is already there, the candidate
   * `upstream` remotes, and any reason forking is blocked.
   */
  "repo:forkPreflight": {
    req: {
      profileId: ProfileId;
      source: string;
      host: ForgeHost;
      /** The instance the source lives on, for the same reason
       *  `repo:checkCloneSource` carries it. */
      hostname?: string;
      /** Account to fork into; defaults to the signed-in user. */
      targetOwner?: string;
      /** Name the fork will be given. Defaults to the source's name — but it
       *  is editable, and the existing-fork answer is about THIS name, so a
       *  preflight that assumed the source's name would describe a different
       *  repository than the one about to be created. */
      targetName?: string;
    };
    res: ForkPreflight;
  };
  /**
   * Accounts the signed-in user can create a fork in, on one forge.
   *
   * Deliberately not part of `repo:cloneCatalog`: that answers "whose
   * repositories should the search offer", which comes from local remotes and
   * the profile's org and has nothing to do with where a fork may land. The
   * clone dialog would pay for a lookup it never reads.
   */
  "repo:forkTargets": {
    req: { host: ForgeKind; hostname?: string };
    res: ForgeOwner[];
  };
  /** Create a fork, check it out, wire `upstream`, and index the checkout. */
  "repo:fork": {
    req: {
      operationId: string;
      profileId: ProfileId;
      source: string;
      host: ForgeHost;
      hostname: string;
      targetOwner: string;
      /** Whether the target account is the signed-in user or an organization
       *  — the forges take a different flag for each. */
      targetOwnerKind: "user" | "organization";
      targetName: string;
      protocol: CloneProtocol;
      parentPath: string;
      defaultBranchOnly: boolean;
      /** `owner/name` for the `upstream` remote, or null to add none. */
      upstream: string | null;
      /** As `repo:clone`'s: the folder to create and add when it starts. */
      newRoot?: NewRootChoice;
    };
    res: Repo;
  };
  /** Cancel an in-flight fork/checkout. A fork already created on the forge is
   *  kept, while any partial local checkout is removed. */
  "repo:cancelFork": {
    req: { operationId: string };
    res: null;
  };
  /**
   * The same questions as `repo:forkPreflight`, asked about a repository that
   * is already cloned — plus what this checkout's own remotes decide: which
   * URL `origin` holds, which protocol it speaks, and what the remote keeping
   * the original will be called.
   */
  "repo:forkCheckoutPreflight": {
    req: {
      profileId: ProfileId;
      repoId: RepoId;
      /** Account to fork into; defaults to the signed-in user. */
      targetOwner?: string;
      /** Name the fork will be given; defaults to the source's. */
      targetName?: string;
      /** The `upstream` the dialog is currently showing, so the remote name it
       *  prints is answered about the repository it names. */
      upstream?: string;
    };
    res: ForkCheckoutPreflight;
  };
  /**
   * The Fork… dialog's whole first frame — catalog, accounts and preflight
   * (in place, the checkout's) — answered in one call, in parallel, so the
   * renderer can open the dialog already drawn. Repeating the same request
   * while one is in flight, or shortly after, costs no second forge round
   * trip: the Add menu asks as it opens, and the click asks again.
   */
  "repo:forkDialogPrepare": {
    req: {
      profileId: ProfileId;
      /** The repository the dialog opens on, when the sidebar had one. */
      source?: { nameWithOwner: string; host: ForgeHost; hostname?: string };
      /** The checkout `source` was read from: answers in place. */
      repoId?: RepoId;
    };
    res: ForkDialogPrepared;
  };
  /**
   * Fork what this checkout was cloned from and point the checkout at the
   * fork: `origin` becomes the fork, the original is kept under `upstream`,
   * and both are fetched. Nothing is cloned and nothing moves on disk.
   *
   * Progress and cancellation ride the same `repo:forkProgress` /
   * `repo:cancelFork` channels as `repo:fork` — it is the same forge call in
   * front, and one operation id.
   */
  "repo:forkCheckout": {
    req: {
      operationId: string;
      profileId: ProfileId;
      repoId: RepoId;
      targetOwner: string;
      targetOwnerKind: "user" | "organization";
      targetName: string;
      defaultBranchOnly?: boolean;
      /** `owner/name` the original is kept under, or null to add no remote. */
      upstream: string | null;
    };
    res: Repo;
  };
  /** Re-read forge identity (visibility, fork lineage) for a profile's repos.
   *  Answers the changed rows; the rest of the tree is left alone.
   *
   *  `repoId` narrows it to one repository, and `repoIds` to several — the
   *  rows a `repo:list` reload brought in since the window last asked. Both
   *  absent is the whole profile. */
  "repo:refreshIdentities": {
    req: {
      profileId: ProfileId;
      repoId?: RepoId;
      repoIds?: RepoId[];
      force?: boolean;
    };
    res: { changed: number; outcomes: RepoIdentityRefreshOutcome[] };
  };
  /**
   * ⌘K/⌘F search. `profileId` is the asking window's profile: its own rows
   * rank first, and unless the search is widened, they are the only rows.
   * Omitting it falls back to the globally active profile, which is not
   * necessarily the asking window's — always send it.
   *
   * `allProfiles` widens it. The palette sends the scope its control
   * shows, so the answer cannot lag a toggle that is still being saved;
   * omitted, main reads General → Search all profiles.
   */
  "repo:search": {
    req: {
      query: string;
      profileId?: ProfileId;
      allProfiles?: boolean;
      /** The repository the asking window has focused. Its exact-name
       *  branches survive the result cap ahead of other repos' twins. */
      focusedRepoId?: RepoId;
    };
    res: RepoSearchHit[];
  };
  /** Verify a visible local-branch hit using a short-lived, shared worktree
   *  listing. Null means the branch still has no checkout. */
  "search:branchWorktree": {
    req: { repoId: string; branch: string };
    res: RepoSearchHit | null;
  };
  /** Lazy per-hit status for ⌘F results (cached worktree_state when present;
   *  else one cheap `git log -1` for tip age). Called one hit at a time — the
   *  renderer's cancelable fill queue owns batching/concurrency. */
  "search:status": {
    req: { repoId: string; worktreeId?: string };
    res: SearchHitStatus;
  };
  "repo:setPin": { req: { repoId: string; pinned: boolean }; res: null };
  "repo:computeState": { req: { repoId: string }; res: null };
  /** Whether a checkout declares Git LFS rules and can apply them locally,
   *  plus whether this is the check that announces a newly working setup.
   *  Asking records the outcome — callers surface the answer, not the
   *  bookkeeping. */
  "repo:getGitLfsStatus": {
    req: { repoId: string; worktreeId: string };
    res: GitLfsReport;
  };
  "repo:setup": { req: { repoId: string }; res: RepositorySetup };
  /** Make `remote`'s repository gh's default, as `gh repo set-default`
   *  would. Only on an explicit user action: it writes shared .git/config. */
  "repo:setGhDefault": { req: { repoId: string; remote: string }; res: GhDefaultRepository };
  "repo:testIgnorePath": { req: { repoId: string; path: string }; res: SetupIgnoreTest };
  "repo:saveExclude": {
    req: { repoId: string; previous: string; content: string };
    res: { content: string };
  };
  /** Read-only, bounded inspection of the gitlinks/config/checkouts beneath one
   *  selected worktree. Per-child failures are returned on their row. */
  "submodules:list": {
    req: { worktreeId: string };
    res: SubmoduleSnapshot;
  };

  // GitHub PR status. Repo expansion uses the bulk cached lookup; focused
  // worktrees and deliberate hover prefetches target one branch instead.
  "pr:refresh": {
    req: {
      repoId: string;
      branches?: string[];
      trigger?: "scheduled" | "user";
      force?: boolean;
    };
    res: null;
  };
  /**
   * Add a change request to its base branch's merge queue (GitHub) or merge
   * train (GitLab). Never merges: a base without a queue is refused with
   * `no_merge_queue`. `repoPath` names the forge repository that issued the
   * number (a fork checkout's PR lives upstream) and must be one this
   * checkout already knows the PR from; `headOid` pins the head the user saw.
   * The new state reaches the tree through `pr:changed` like any refresh.
   */
  "pr:enqueue": {
    req: {
      repoId: string;
      number: number;
      repoPath?: string;
      headOid?: string;
    };
    res: { position?: number };
  };
  /**
   * Atomically replace one graph's visible-commit monitoring reason. The main
   * process polls only the union of active reasons; an empty list removes it.
   */
  "pr:replaceVisibleCommits": {
    req: {
      repoId: string;
      worktreeId: string;
      /** Stable for one mounted graph, so parallel windows remain cumulative. */
      monitorId: string;
      commitHashes: string[];
    };
    res: Record<string, PrSummary | null>;
  };
  /** Deliberate hover refresh for one or more commits without monitoring them. */
  "pr:refreshCommits": {
    req: {
      repoId: string;
      commitHashes: string[];
      trigger?: "scheduled" | "user";
    };
    res: Record<string, PrSummary | null>;
  };
  /** Replace this window's durable selected-worktree PR monitoring reason. */
  "pr:replaceWorktreeMonitor": {
    req: {
      monitorId: string;
      target?: { repoId: string; worktreeId: string; branch: string };
    };
    res: null;
  };
  /**
   * The repository's open change requests, answered from main's cache, each
   * with where its head lives in this checkout. `refresh` also re-lists them
   * from the forge in the background — throttled like every other PR read —
   * and `pr:openChanged` announces a list that moved.
   *
   * `wait` makes the refresh part of the answer instead: the read waits for it
   * and returns the list it left behind. That is for a control that asked for
   * the refresh and needs to know when it is over (the sidebar's ⟳); a read
   * that paints should never set it.
   */
  "pr:openList": {
    req: { repoId: string; refresh?: boolean; wait?: boolean };
    res: ChangeRequestList;
  };
  /**
   * One change request by number, open or not: the numbered query the open
   * list could not answer (a merged PR, or one opened since the last list).
   * Null when the forge has no such number, or cannot be asked.
   *
   * `forgeRepo` (`ChangeRequestEntry.forgeRepo`) says whose #N is meant when
   * a checkout lists more than one forge repository; without it, the remote
   * listing that number answers, else `origin`.
   */
  "pr:lookup": {
    req: { repoId: string; number: number; forgeRepo?: string };
    res: ChangeRequestEntry | null;
  };
  /**
   * Bring a change request's head into this checkout so the branch verbs can
   * take over: a head in a repository this checkout has a remote on is
   * fetched into that remote's tracking ref, any other fork's through the
   * forge's change-request ref into a new local branch. Answers where the
   * head now lives. `forgeRepo` as for `pr:lookup`.
   */
  "pr:fetchHead": {
    req: { repoId: string; number: number; forgeRepo?: string };
    res: ChangeRequestLocation;
  };
  /**
   * A change request's diff for the PR view, with no worktree: its head as
   * this checkout holds it, measured from the merge base with its base
   * branch's tracking ref. Asks the forge nothing.
   *
   * `fetch` allows one fetch for a head or base that is not here — a
   * same-repository head into its remote-tracking ref, a fork's through the
   * forge's change-request ref into `refs/pwrgit/cr/`. Never a branch.
   * `show` picks the end when the local branch and the forge's head differ;
   * without it, whichever is newer. `"forge"` with `fetch` fetches the
   * forge's head when its commit is not here.
   */
  "pr:view": {
    req: {
      repoId: string;
      number: number;
      forgeRepo: string;
      fetch: boolean;
      show?: "local" | "forge";
    };
    res: ChangeRequestView;
  };
  /**
   * Which forges are usable right now, and what each can do.
   *
   * Answered entirely from main's cached probe: the renderer must never shell a
   * forge CLI or call a vendor API itself. Under React StrictMode every effect
   * runs twice, so a renderer-side probe becomes a duplicated subprocess per
   * mount; here a repeated request is just a cache read.
   */
  "forge:status": {
    req: void;
    res: { forges: ForgeStatus[] };
  };
  /** Every forge host PwrGit knows, resolved. Main-owned: the renderer never
   *  enumerates a CLI itself. */
  "forge:hosts": {
    req: { refresh?: boolean };
    res: {
      /** What Settings → Forges renders. */
      hosts: ForgeHostRow[];
      /** The host → forge map main itself resolves with, shipped rather than
       *  re-derived from `hosts`: the rows are what has a settings row, which
       *  is not the same set (an env allowlist names hosts that get no row),
       *  and a renderer that rebuilt the map from rows disagreed with main
       *  about exactly those hosts. */
      overrides: ForgeHostMap;
    };
  };
  /**
   * Start a browser (device-code) sign-in to one host through its CLI.
   *
   * Answers at once with the attempt's id; the code, the URL to open and the
   * outcome arrive as `forge:signInChanged`. A second start for the same host
   * cancels the first. Refused for a host whose product cannot run the browser
   * flow there (`forgeSignInMethods`).
   */
  "forge:signInStart": {
    req: { kind: ForgeKind; host: string; mode?: ForgeSignInMode };
    res: { attemptId: string };
  };
  /**
   * Sign in to one host with a pasted token, handed to the CLI on stdin.
   * Resolves once the host reads as signed in, or with the reason it does not.
   * The token is never logged, echoed or kept.
   */
  "forge:signInToken": {
    req: { kind: ForgeKind; host: string; token: string; mode?: ForgeSignInMode };
    res: { account?: string };
  };
  /**
   * The browser sign-in still running on a host, as its latest step — what a
   * door that remounted resumes from. Null when none is running.
   */
  "forge:signInCurrent": {
    req: { host: string };
    res: { event: ForgeSignInEvent | null };
  };
  /** Stop a browser sign-in and the CLI it started. Unknown ids are a no-op. */
  "forge:signInCancel": {
    req: { attemptId: string };
    res: null;
  };
  /**
   * Every locally proven identity for these exact commits. Strictly a cache
   * read: it never asks a forge and never starts a refresh, however stale a
   * row is. Refreshing is the people store's decision (`people:replaceInterest`).
   */
  "github:hydrateCommitAuthorIdentities": {
    req: {
      worktreeId: string;
      commits: Array<{
        commitHash: string;
        authorName: string;
        authorEmail: string;
      }>;
    };
    res: Record<string, GitHubCommitAuthorIdentityLookup>;
  };
  /**
   * Replace this window's interest (keyed by `monitorId`) in one worktree's
   * commit authors, and answer with what main already knows about each, keyed
   * by `commitAuthorPersonKey`. The answer is a cache read and never waits on a
   * forge.
   *
   * Interest is not a request: main's people store decides whether and when to
   * ask the forge about a registered author, refreshes rarely, and pushes what
   * it learns as `people:changed`. Registering again, however often, cannot make
   * it ask sooner. An empty `authors` list withdraws the interest; closing the
   * window withdraws all of it.
   */
  "people:replaceInterest": {
    req: {
      worktreeId: string;
      monitorId: string;
      /** Most prominent first. Main caps both this list and each author's
       *  commits, which are this author's newest in view, newest first. */
      authors: Array<{ name: string; email: string; commitHashes: string[] }>;
    };
    res: Record<string, CommitAuthorPerson>;
  };
  "worktree:setPin": { req: { worktreeId: string; pinned: boolean }; res: null };
  /**
   * Pin or unpin a local branch, whether or not a worktree holds it. With one,
   * that worktree is pinned; without, the branch itself is, and the sidebar's
   * Pinned group lists it as a branch.
   */
  "branch:setPin": {
    req: { repoId: string; branch: string; pinned: boolean };
    res: null;
  };

  // Worktree state (U8)
  "worktree:getState": {
    req: {
      worktreeId: string;
      /** Set false when reading back a snapshot already refreshed by `worktree:changed` or `worktree:activate`. */
      refresh?: boolean;
    };
    res: WorktreeState | null;
  };
  /** Live checkout-safety probe, including dirty initialized submodules. */
  "worktree:readDirty": {
    req: { worktreeId: string };
    res: { dirty: number };
  };
  "worktree:activate": { req: { worktreeId: string }; res: null };
  /**
   * The worktree rows this window has on screen. Main re-reads visible rows
   * on its own schedule (stale after 30s, sooner when a repository's refs
   * move) so work done outside the app — an agent's fetch or pull — reaches
   * the badges without a click. Replaces the window's previous report.
   */
  "worktree:reportVisible": { req: { worktreeIds: string[] }; res: null };

  // Worktree lifecycle (U14)
  "worktree:create": {
    req: {
      repoId: string;
      branch: string;
      newBranch: boolean;
      /** Optional remote/local ref used as the starting point of a new branch. */
      startPoint?: string;
    };
    res: {
      /**
       * The worktree just indexed for `branch`, so the caller can select it.
       * Null only if the post-create refresh failed to list it.
       */
      worktreeId: string | null;
    };
  };
  /** Resolve the path `worktree:create` would use, for a pre-create preview. */
  "worktree:pathPreview": {
    req: { repoId: string; branch: string };
    res: { path: string };
  };
  "worktree:removeMany": {
    req: { worktreeIds: string[]; force?: boolean };
    res: {
      removed: string[];
      /** Skipped because they have uncommitted changes (retry with force). */
      dirty: string[];
      /**
       * Other failures (e.g. primary worktree, a delete that stopped). Every
       * one is also in the app log. `message` is a sentence for people and
       * opens with `lead` when there is one (the dialog bolds it); `detail` is
       * what Node or Git actually said; `code` is PwrGitError's.
       */
      failed: {
        id: string;
        message: string;
        code?: string;
        lead?: string;
        detail?: string;
      }[];
    };
  };
  "worktree:setOrder": {
    req: { repoId: string; orderedWorktreeIds: string[] };
    res: null;
  };
  /** Inspect one worktree's sparse-checkout mode, cones, and cheap checkout-cost evidence. */
  "worktree:sparseInspect": {
    req: { worktreeId: string };
    res: SparseCheckoutStatus;
  };
  /** List immediate child directories under `parentDir` from HEAD for cone picking. */
  "worktree:sparseListDirs": {
    req: {
      worktreeId: string;
      parentDir?: string;
      query?: string;
      limit?: number;
    };
    res: SparseDirectoryListing;
  };
  /** Review a sparse-checkout cone change or full-checkout restore for one worktree. */
  "worktree:sparsePlan": {
    req: { worktreeId: string; action: SparseCheckoutAction };
    res: SparseCheckoutPlan;
  };
  /** Apply a reviewed sparse-checkout cone change or restore full checkout for one worktree. */
  "worktree:sparseApply": {
    req: SparseCheckoutApplyRequest;
    res: SparseCheckoutApplyResult;
  };
  /** Persist the user's hand-arranged repo order within a profile. */
  "repo:setOrder": {
    req: { profileId: string; orderedRepoIds: string[] };
    res: null;
  };

  // Branch switching — list local + remote branches, check one out in place
  "branch:list": { req: { worktreeId: string }; res: BranchRef[] };
  /**
   * Local branch names only — the "is this name taken?" question, without the
   * per-ref metadata (or the thousands of remote-tracking refs) `branch:list`
   * carries across IPC to answer it.
   */
  "branch:localNames": { req: { worktreeId: string }; res: string[] };
  /**
   * Move one worktree onto `branch`.
   *
   * `changes` is the caller's answer to "what did you mean by the uncommitted
   * work in this checkout" — never a guess.
   *
   * - Absent: a plain `git switch`. It brings modified and untracked files
   *   along when nothing on `branch` touches them, and refuses atomically,
   *   moving nothing, when one would be overwritten. That refusal is
   *   `switch_would_overwrite`, with the files Git named in `error.paths`.
   * - `"merge"`: the changes are saved, carried across, and restored on the
   *   destination; if they cannot be restored there, the checkout is put back
   *   exactly as it was, on the branch it started on, with the work intact.
   * - `"leave"`: the changes are stashed as `pwrgitLeftOnStashMessage(<the
   *   branch being left>)`, then the checkout switches. If the switch fails,
   *   they are put back.
   *
   * `carried` says whether `"merge"` actually moved work, and `left` whether
   * `"leave"` actually stashed any. A tree that went clean between the probe
   * and the operation switches with nothing to move, and the caller must not
   * then claim it moved something.
   */
  "branch:switch": {
    req: {
      worktreeId: string;
      branch: string;
      /** Explicit remote-tracking ref (e.g. `refs/remotes/upstream/feat`) to
       *  create and track unambiguously via `git switch -c <branch> --track <trackingRef>`. */
      trackingRef?: string;
      /** When no local branch exists and Git could not choose between several
       *  remotes that have it, take `origin`'s, else the first configured.
       *  Only for a caller that names a branch, not one remote's copy of it. */
      resolveAmbiguous?: boolean;
      changes?: "merge" | "leave";
    };
    res: { carried: boolean; left: boolean };
  };
  /**
   * Create a branch at an arbitrary commit and optionally check it out. The
   * worktree supplies the git directory the branch is written to, and is also
   * the checkout target for `"here"`.
   */
  "branch:create": {
    req: {
      worktreeId: string;
      branch: string;
      /** Commit the new branch points at. */
      startPoint: string;
      checkout: BranchCheckoutTarget;
    };
    res: {
      /** Worktree now holding the branch — added or switched — else null. */
      checkedOutWorktreeId: string | null;
      /** Path of a worktree added for the branch, else null. */
      worktreePath: string | null;
    };
  };
  /**
   * Rename one local branch. `expectedHead` is the exact tip shown in the refs
   * browser; main rejects the request if another Git client moved the branch
   * before the mutation reaches it.
   */
  "branch:rename": {
    req: {
      repoId: string;
      branch: string;
      newBranch: string;
      expectedHead: string;
    };
    res: null;
  };
  /**
   * Delete one local branch at the reviewed tip. The ordinary path preserves
   * Git's merged/upstream check; `force` is reserved for the renderer's
   * separately confirmed destructive retry. Remote branches are never in
   * scope for this command.
   */
  "branch:delete": {
    req: {
      repoId: string;
      branch: string;
      expectedHead: string;
      force?: boolean;
    };
    res: null;
  };
  /** Explicit PwrGit sync preferences, independent of Git branch upstreams. */
  "repo:trackedBranches": {
    req: { repoId: string; query?: string; includeTrackingRefs?: boolean };
    res: Array<{ remote: string; branch: string; trackingRef?: string | null }>;
  };
  "repo:setBranchTracking": {
    req: { repoId: string; remote: string; branch: string; tracked: boolean };
    res: { changed: boolean };
  };
  /** Repository-wide local branches and configured remote-tracking refs. */
  "repo:refs": { req: { repoId: string }; res: RepoRefs };
  /**
   * Every remote's name and push URL, from one `git remote -v` — for a
   * question that only has to NAME the remotes (the toolbar Push's publish
   * dialog). `repo:refs` carries the same list, after walking every ref.
   */
  "repo:remotes": { req: { repoId: string }; res: RemoteEndpoint[] };
  /**
   * What the project card shows beyond the row: each remote with its forge
   * page and, for a mirror, its default branch against the source; and every
   * other checkout of the same project (same root commit), with how its
   * default branch relates. Read when the card opens, never per row.
   */
  "repo:projectCard": { req: { repoId: string; remotesOnly?: boolean }; res: ProjectCardInfo };
  /**
   * The plan for folding `outgoingRepoId` into `keptRepoId`: what moves, what
   * is renamed on the way, and anything that blocks it. Changes nothing.
   */
  "repo:planConsolidation": {
    req: { keptRepoId: string; outgoingRepoId: string };
    res: ConsolidationPlan;
  };
  /**
   * Run a plan from `repo:planConsolidation`. Refused with
   * `consolidation_stale` when a fresh plan differs from `token`. `mirror`
   * declares the plan's `mirrorCandidate` a mirror once it is added.
   */
  "repo:consolidate": {
    req: { keptRepoId: string; outgoingRepoId: string; token: string; mirror: boolean };
    res: ConsolidationResult;
  };
  /**
   * One page of a remote's branches, newest commit first. `repo:refs` carries
   * only a preview per remote; every surface that browses or picks from the
   * full set pages through here so a fork network's thousands of
   * remote-tracking refs never cross IPC in one response.
   */
  "repo:remoteBranches": {
    req: {
      repoId: string;
      /** Restrict to one remote; omitted searches across all of them. */
      remote?: string;
      /** Case-insensitive substring over qualified name and commit subject. */
      query?: string;
      offset?: number;
      limit?: number;
    };
    res: RemoteBranchPage;
  };

  /**
   * Resolve a typed revision (HEAD, a branch, a short id) to the one commit a
   * tag would be created at, so the dialog can confirm it before creating.
   * `tag:create` still accepts only an explicit object id.
   */
  "tag:resolveCommit": {
    req: { repoId: string; revision: string };
    res: ResolvedCommit;
  };
  /** Create a tag at one explicitly supplied commit object. */
  "tag:create": {
    req: {
      repoId: string;
      name: string;
      targetCommit: string;
      kind: "lightweight" | "annotated";
      message?: string;
    };
    res: TagSummary;
  };
  /** Delete only the still-reviewed local tag object; remote tags are untouched. */
  "tag:deleteLocal": {
    req: { repoId: string; name: string; expectedObjectId: string };
    res: null;
  };
  /** Read the exact local/remote objects for a separate remote-tag review. */
  "tag:planRemote": {
    req: {
      repoId: string;
      name: string;
      remote: string;
      action: RemoteTagAction;
    };
    res: RemoteTagPlan;
  };
  /** Revalidate and apply exactly one reviewed remote-tag action. */
  "tag:applyRemote": {
    req: { repoId: string; plan: RemoteTagPlan };
    res: RemoteTagResult;
  };
  /**
   * The Tags tab: local tags compared with the published remote's stored
   * snapshot, filtered and paged in main. Runs no network command.
   */
  "repo:tagStatus": {
    req: {
      repoId: string;
      filter?: TagStatusFilter;
      /** Case-insensitive substring over name, annotation, and tagger. */
      query?: string;
      offset?: number;
      limit?: number;
    };
    res: TagStatusPage;
  };
  /** Choose which remote's tags count as published for this repository. */
  "tag:setPrimaryRemote": {
    req: { repoId: string; remote: string };
    res: TagSourceState;
  };
  /**
   * List one remote's tags (`ls-remote --tags`) into PwrGit's snapshot.
   * `auto` checks only when the snapshot is stale and the remote has not
   * opted out with `tagOpt=--no-tags`, and runs as a background check;
   * `explicit` always checks, as a tracked remote activity. `remote`
   * defaults to the published remote.
   */
  "tag:refreshRemote": {
    req: { repoId: string; remote?: string; mode: "auto" | "explicit" };
    res: { checked: boolean; source: TagSourceState };
  };
  /**
   * Make one local tag equal the published remote's reviewed value: a
   * `--no-tags` fetch of that one ref into a staging ref, a check that it is
   * the reviewed object, then a compare-and-swap of refs/tags/<name>. The
   * previous value is kept under refs/pwrgit/replaced-tags/ first.
   */
  "tag:adoptRemote": {
    req: {
      repoId: string;
      name: string;
      remote: string;
      expectedRemoteObjectId: string;
      /** Null when the tag must not exist locally (a download). */
      expectedLocalObjectId: string | null;
    };
    res: TagAdoptResult;
  };
  /** Record (or clear) "keep the local value" for one exact pair of objects. */
  "tag:keepLocal": {
    req: {
      repoId: string;
      name: string;
      remote: string;
      localObjectId: string;
      remoteObjectId: string;
      keep: boolean;
    };
    res: null;
  };
  /** Every remote's stored value and every replaced value for one tag. */
  "tag:details": {
    req: { repoId: string; name: string };
    res: TagDetails;
  };
  /** Put a replaced value back. The current value is kept the same way first. */
  "tag:restoreReplaced": {
    req: {
      repoId: string;
      name: string;
      ref: string;
      expectedLocalObjectId: string | null;
    };
    res: TagAdoptResult;
  };

  // Remotes (U9 / U13)
  /**
   * Every live remote operation in this process, for a window that opened (or
   * reloaded) while one was already running. `remote:activity` carries every
   * later move, but it only fires when something *changes* — a fetch that has
   * been silent for four minutes emits nothing, so a new window would show an
   * empty toolbar over a running Git process without this snapshot.
   */
  "remote:activities": { req: void; res: RemoteActivity[] };
  /**
   * The complete retained Git output for one live operation — what the status
   * popover's Copy action hands over. The live event carries only a short tail
   * so a per-chunk broadcast stays small. Null once the operation is gone.
   */
  "remote:activityLog": {
    req: { operationId: string };
    res: { lines: string[] } | null;
  };
  /** Ask a live remote operation to stop. Git is signalled; Pull then rolls
   *  its checkout back exactly as it does for a watchdog timeout. */
  "remote:cancelActivity": {
    req: { operationId: string };
    res: { canceled: boolean };
  };
  /**
   * Header Fetch requests watched and active branches. Explicit `remotes` take precedence.
   * The reset dialog passes every remote a target card came from, since a bare
   * fetch leaves a fork's source untouched.
   */
  "remote:fetch": {
    req: { worktreeId: string; remotes?: string[]; activeBranches?: boolean; origin?: "reset-to-remote" };
    /** The remotes the fetch asked, so the receipt can name them; empty when
     *  a bare fetch let Git choose. */
    res: { remotes: string[]; trackingWarning?: string };
  };
  /** Fetch one named remote, or every non-skipped remote when omitted. */
  "remote:fetchRepo": {
    req: { repoId: string; remote?: string; origin?: "add-fork-parent" };
    res: null;
  };
  /**
   * Discover newly pushed remote branches via `ls-remote --heads --refs`
   * without transferring any Git objects. Returns only advertised heads that
   * do not yet have a local remote-tracking ref, filtered by optional query.
   */
  "remote:discoverBranches": {
    req: {
      repoId: string;
      /** Restrict to one configured remote; omitted checks all non-skipped remotes. */
      remote?: string;
      /** Case-insensitive substring matched against `<remote>/<branch>`. */
      query?: string;
      /** Maximum rows to return (default 100, capped at 500). */
      limit?: number;
      /** Read only from the in-memory name-only cache; never run `ls-remote` or Git. */
      cachedOnly?: boolean;
      /** Bypass the cache and re-query the remote via `ls-remote --heads --refs`. */
      force?: boolean;
    };
    res: RemoteBranchDiscoveryResult;
  };
  /**
   * Fetch one remote branch (`+<source>:<destination>`) using `--no-tags
   * --refmap= --stdin` with case-folding ref-store review, transferring only
   * that branch's objects. Optionally adds it to watched branches.
   */
  "remote:fetchBranch": {
    req: {
      repoId: string;
      remote: string;
      branch: string;
      watch?: boolean;
    };
    res: FetchBranchResult;
  };
  /**
   * Fetch older history into a shallow repository, from the remote its
   * History named (`ShallowHistory.remote`; main refuses one that is not
   * configured): `--deepen=N` or `--unshallow`.
   * A tracked fetch activity, so it shows progress and can be stopped. Keeps
   * the configured refspec: a single-branch clone stays single-branch. A
   * complete repository answers `fetched: false` without a network call.
   */
  "remote:deepenHistory": {
    req: { repoId: string; worktreeId?: string; remote: string; mode: DeepenHistoryMode };
    res: DeepenHistoryResult;
  };
  /**
   * Quiet, bounded check of the selected branch's tracked and fork-source
   * tips. `superseded`: a fetch, pull, push, backoff/budget gate, or focus
   * change stopped it, so it learned nothing — keep whatever was known before.
   * Selection uses the immediate queue and skips SSH when the checkout/repo was
   * already confirmed or synced within the freshness window; periodic checks
   * share the bounded ambient queue (top-5 recently interacted repos,
   * exponential backoff to pause when unchanged, and global token bucket).
   */
  "remote:checkSelected": {
    req: { worktreeId: string; intent?: "selected" | "hover" | "periodic" };
    res: { status: "checked" | "untracked" | "unavailable" | "superseded" };
  };
  /** Fetch each repository once, optionally applying only proven-safe FFs. */
  "remote:bulkSync": {
    req: {
      operationId: string;
      profileId: ProfileId;
      mode: BulkSyncMode;
      /** Set by the interval timer. User-triggered runs omit this. */
      automatic?: boolean;
      /** Only these repositories of the profile (Fetch recent). Absent means
       *  every visible repository. An id outside the profile is ignored. */
      repoIds?: string[];
      /** Per-repository fork handling from the Pull menu (`sync` / `source` /
       *  `tracked`). Repositories absent from this map default to `sync` when
       *  `general.syncForksOnBulkPull` is enabled. */
      forkModes?: Record<RepoId, BulkSyncForkMode>;
    };
    res: BulkSyncSummary;
  };
  /** Request cancellation; an in-flight non-network Git mutation finishes. */
  "remote:cancelBulkSync": {
    req: { operationId: string };
    res: { cancelled: boolean };
  };
  "remote:listAutomaticSyncPauses": {
    req: { profileId: ProfileId };
    res: { pauses: AutomaticSyncPause[] };
  };
  "remote:pauseAutomaticSync": {
    req: { profileId: ProfileId; repoId: RepoId };
    res: { pause: AutomaticSyncPause | null };
  };
  "remote:resumeAutomaticSync": {
    req: { profileId: ProfileId; repoId: RepoId };
    res: { resumed: boolean };
  };
  "maintenance:run": {
    req: MaintenanceScope & { operationId: string; action: MaintenanceAction };
    res: MaintenanceSummary;
  };
  "maintenance:cancel": {
    req: { operationId: string };
    res: { cancelled: boolean };
  };
  /**
   * The run this profile's Maintenance dialog should show: the live one, or
   * the last finished one. A window reload keeps main's run going but loses
   * the dialog; this is how the reloaded window gets it back.
   */
  "maintenance:current": {
    req: { profileId: string };
    res: MaintenanceCurrent;
  };
  /** A dialog drew this run's receipt (or its own `maintenance:run`
   *  answered), so it is not shown again on the next open. */
  "maintenance:seen": {
    req: { profileId: string; operationId: string };
    res: null;
  };
  /**
   * Recreate a branch the finished-branch clean-up deleted, at the tip it had.
   * Refused when the name is taken again, and fails plainly once Git has
   * pruned the commit — a deleted branch's reflog goes with it, so the
   * receipt's SHA is the one handle left.
   */
  /**
   * The one-time Clones offer for this profile: on the first call with no
   * record, main dry-runs `git worktree reflink -n` on every linked worktree
   * and stores its verdict. Answers the offer only on the call that made it;
   * every later call, and any call on a Git that cannot re-share, is null.
   */
  "maintenance:clonesOffer": {
    req: { profileId: string };
    res: ClonesOffer | null;
  };
  /** The offer's toast was answered. Recorded only; it is never shown again
   *  either way. */
  "maintenance:clonesOfferAnswer": {
    req: { profileId: string; answer: "accepted" | "dismissed" };
    res: null;
  };
  "maintenance:restoreBranch": {
    req: { repoId: string; branch: string; head: string };
    res: null;
  };
  /**
   * Sweep a profile for worktrees that are safe to remove.
   *
   * Per-worktree Git state is otherwise computed lazily, one repo at a time,
   * when a sidebar row is expanded — so on a profile nobody has browsed there
   * is nothing to filter and the Stale lens is empty by construction. This is
   * the pruner's own bounded pass over every repo: concurrency-capped inside
   * main, cancellable, and resumable because the states it computes stay
   * cached (a re-run reports the untouched repos as `cached`).
   */
  "prune:scan": {
    req: {
      operationId: string;
      profileId: ProfileId;
      /** Re-run git even where a fresh state snapshot already exists. */
      force?: boolean;
      /** Days without commits before a merged branch counts as finished
       *  (`WORKTREE_FINISHED_AFTER_DAYS`). Omitted: STALE_AGE_DAYS. */
      finishedAfterDays?: WorktreeFinishedAfterDays;
    };
    res: PruneScanSummary;
  };
  /** Request cancellation; repos already swept keep their candidates. */
  "prune:cancelScan": {
    req: { operationId: string };
    res: { cancelled: boolean };
  };
  /**
   * What `git clean -Xd` would delete in one worktree — git's own dry run,
   * with sizes, biggest first. Read-only; nothing is removed.
   */
  "prune:reclaimPreview": {
    req: {
      worktreeId: string;
      /** `-e` patterns; omitted means RECLAIM_DEFAULT_EXCLUDES. */
      excludes?: string[];
      /**
       * Pass one to make this preview cancellable via `prune:cancelReclaim`.
       * A preview walks every ignored directory it finds, so previewing a
       * selection of worktrees is minutes of filesystem work holding one
       * worktree lock at a time — the user has to be able to stop it.
       */
      operationId?: string;
    };
    res: ReclaimPlan;
  };
  /**
   * Delete the ignored files in each worktree (`git clean -Xd -f`), keeping
   * every tracked file and the worktree itself. Destructive: ignored files
   * have no git object behind them. Callers confirm, having shown the preview.
   */
  "prune:reclaim": {
    req: {
      operationId: string;
      worktreeIds: string[];
      excludes?: string[];
    };
    res: ReclaimSummary;
  };
  "prune:cancelReclaim": {
    req: { operationId: string };
    res: { cancelled: boolean };
  };
  "remote:add": {
    req: { repoId: string; name: string; fetchUrl: string; pushUrl?: string };
    res: null;
  };
  /** Add the forge-confirmed fork parent without accepting a URL from the UI. */
  "remote:addForkParent": {
    req: { repoId: string; name: string; renameExistingTo?: string };
    res: { name: string };
  };
  "remote:update": {
    req: {
      repoId: string;
      originalName: string;
      name: string;
      fetchUrl: string;
      pushUrl?: string;
    };
    res: null;
  };
  /**
   * Inspect a GitHub HTTPS remote after `operation` failed for want of a
   * credential. When `remote` is omitted, inspects the checked-out branch's
   * tracked upstream; when `remote` is named (e.g. a fork push-back or
   * branch publish), inspects that remote directly. `null` when changing that
   * remote to SSH would not change how `operation` reaches it — for a push,
   * one that goes through a separate push URL or another remote.
   */
  "remote:inspectSshRecovery": {
    req: {
      worktreeId: string;
      operation: RemoteActivityKind;
      remote?: string;
      remotes?: string[];
    };
    res: SshRemoteRecovery | null;
  };
  /** Test the reviewed SSH URL without fetching or changing local refs. */
  "remote:testSshRecovery": {
    req: { worktreeId: string; recovery: SshRemoteRecovery };
    res: null;
  };
  /** Revalidate and replace only the reviewed remote's fetch URL. */
  "remote:applySshRecovery": {
    req: { worktreeId: string; recovery: SshRemoteRecovery };
    res: null;
  };
  "remote:remove": { req: { repoId: string; remote: string }; res: null };
  /** Fetch current tips and classify a source ref against push destinations. */
  "remote:planPushRefs": {
    req: {
      repoId: string;
      sourceRef: string;
      destinations: { remote: string; branch: string }[];
    };
    res: PushRefPlan[];
  };
  /** Execute only still-safe create/fast-forward plans; each target is isolated. */
  "remote:pushRefs": {
    req: { repoId: string; plans: PushRefPlan[] };
    res: PushRefResult[];
  };
  "remote:pull": {
    req: { worktreeId: string };
    res: {
      fastForwarded: boolean;
      trackingWarning?: string;
      /** Local work was auto-stashed to let the fast-forward through. */
      stashed: boolean;
      /** Reapplying the stashed work after the pull hit conflicts. */
      reappliedWithConflicts: boolean;
      /** Verified recovery commit retained in Stashes. */
      recoveryStash?: string;
    };
  };
  /**
   * Push the checkout's branch to its upstream — or, with `publish`, create it
   * on a remote and track it from now on. `publish` is how a branch with no
   * upstream gets one: a bare `git push` there is Git telling the user to go
   * run `--set-upstream` in a terminal.
   */
  "remote:push": {
    req: { worktreeId: string; publish?: PushPublishTarget };
    res: null;
  };
  /**
   * Fresh branch/upstream comparison after a non-fast-forward pull. `ref`
   * compares against another fetched remote-tracking branch instead of the
   * one the branch tracks: the fork's source, when a sync could not
   * fast-forward.
   */
  "remote:inspectDivergence": {
    req: { worktreeId: string; ref?: string };
    res: RemoteDivergence;
  };
  /** Move the inspected clean local branch to the exact upstream tip shown. */
  "remote:resetToUpstream": {
    req: {
      worktreeId: string;
      branch: string;
      head: string;
      upstreamHead: string;
    };
    res: null;
  };
  /**
   * Rank the reset targets worth naming before the user opens a 39-row list:
   * the checked-out branch's own upstream first, then the remote's default
   * branch. Also reports how stale the fetched view the reset acts on is.
   */
  "remote:resetTargets": {
    req: { worktreeId: string };
    res: ResetTargets;
  };
  /**
   * Resolve a checked-out local branch and one fetched remote ref for review,
   * with the commits that would leave the branch and Git's patch-aware
   * alignment between the two ranges — a rebased upstream strands nothing
   * even though every hash differs.
   */
  "remote:inspectReset": {
    req: { worktreeId: string; remoteRef: string };
    res: RemoteResetPreview;
  };
  /** Repair a branch left tracking the parent after origin was renamed.
   *  Revalidates the reviewed tracking and forge relationship; moves no refs. */
  "remote:repairForkTracking": {
    req: {
      worktreeId: string;
      branch: string;
      upstream: string;
      /** The fork chosen from the offer's `targets`; absent is `origin`.
       *  Carries the repository it was reviewed as, so a remote re-pointed
       *  since the dialog opened is refused rather than tracked. */
      target?: { remote: string; nameWithOwner: string };
    };
    res: null;
  };
  /**
   * The remote-tracking refs a local branch could track: every remote's
   * same-named branch, plus the one it tracks now. Local reads only.
   */
  "remote:trackingOptions": {
    req: { worktreeId: string; branch: string };
    res: TrackingChoices;
  };
  /** What changing `branch` to track `remote/remoteBranch` would do. */
  "remote:inspectRetrack": {
    req: { worktreeId: string; branch: string; remote: string; remoteBranch: string };
    res: RetrackReview;
  };
  /**
   * Make `branch` track `remote/remoteBranch`, moving its tip first when
   * `move` asks. Every tip the review read is re-read under the repository
   * lock; a change since is refused with nothing changed. A tip move never
   * stashes: in the asking worktree it is `merge --ff-only` or
   * `reset --keep`, which keep uncommitted changes and refuse when one would
   * be overwritten.
   */
  "remote:retrack": {
    req: {
      worktreeId: string;
      branch: string;
      remote: string;
      remoteBranch: string;
      /** Full object names the review showed. */
      head: string;
      targetHead: string;
      /** The upstream refname the review showed, or null. */
      upstreamRef: string | null;
      move: RetrackMove;
      /** Keep the old tip on this new branch before a `reset`. */
      copy?: string;
    };
    res: { moved: boolean; copied: string | null };
  };
  /** Inspection after a denied push, or from Pull or Remotes: origin may
   *  already be the fork, and other remotes may be forks you can push to. */
  "remote:inspectForkTracking": {
    req: { worktreeId: string };
    res: ForkTrackingOffer | null;
  };
  /**
   * The checked-out branch against its counterpart on the fork's source, or
   * null when the checkout is not a fork branch with one fetched. Local reads
   * only — Fetch is what refreshes the source.
   */
  "remote:forkStatus": {
    req: { worktreeId: string };
    res: ForkStatus | null;
  };
  /**
   * Bring a fork branch up to its source in one step: fetch the tracked
   * remote and the source, fast-forward the checkout to the source's tip the
   * way Pull does (stash, `merge --ff-only`, reapply), then — with `push` —
   * push that tip to the tracked branch when doing so is a fast-forward too.
   * Refuses when the branch has commits the source lacks, and never forces
   * the push. `branch` and `sourceRef` are what the header showed; a checkout
   * that has moved to another branch or source since is refused rather than
   * synced.
   */
  "remote:syncFork": {
    req: { worktreeId: string; branch: string; sourceRef: string; push: boolean };
    res: ForkSyncOutcome;
  };
  /**
   * Enable or disable pushing synced upstream commits to a specific fork
   * remote on a repository. Writable fork remotes are enabled by default;
   * disabling one opts it out of future fork sync pushes until re-enabled.
   */
  /**
   * Declare `remote` a mirror of the repository's source, or stop. A mirror
   * receives the source's default branch on every fork sync, as a confirmed
   * sibling fork does; it is never inferred. Refused for the source itself
   * and for a remote that does not name one forge repository.
   */
  "remote:setMirror": {
    req: { repoId: string; remote: string; mirror: boolean };
    res: { remote: string; mirror: boolean };
  };
  "remote:setForkSyncRemote": {
    req: { repoId: string; remote: string; enabled: boolean };
    res: { remote: string; enabled: boolean };
  };
  /** The remote's Tags setting, picked on its card or in the moved-on
   *  decision. `skip` writes `tagOpt --no-tags`; leaving it unsets only a
   *  value PwrGit wrote. */
  "remote:setTagVisibility": {
    req: { repoId: string; remote: string; mode: RemoteTagMode };
    res: RemoteTagVisibility;
  };
  /** The fork's moved-on answer, for its source remote. `movedOn` hides the
   *  source's tags unless the remote already has a setting; `false` ends a
   *  hide the answer made. Never writes Git config. */
  "remote:noteMovedOn": {
    req: { repoId: string; remote: string; movedOn: boolean };
    res: { changed: boolean };
  };
  /**
   * Push one exact object to one branch on one remote, leased on the tip the
   * user reviewed — the reset dialog bringing a fork's `origin/main` along.
   * Forces when the lease holds, so a diverged fork is replaced; refuses when
   * the remote moved since.
   */
  "remote:pushBranchWithLease": {
    req: {
      worktreeId: string;
      remote: string;
      branch: string;
      /** Full object name to push. */
      head: string;
      /** Full object name the remote branch must still point at. */
      expectedHead: string;
    };
    res: null;
  };
  /** Reset only the still-current checkout/ref pair from the reviewed snapshot. */
  "remote:resetToRemote": {
    req: RemoteResetSnapshot & {
      worktreeId: string;
      mode: RemoteResetMode;
    };
    res: null;
  };
  /**
   * Replay the inspected clean local commits on the exact upstream tip shown.
   * `ref` names the tip's remote-tracking branch when it is not the tracked
   * one (the fork's source). `pushTo` then carries the rebased branch on to
   * the branch the checkout tracks, forced and leased on `expectedHead`: the
   * rebase rewrote commits that branch already holds. `push` is null when no
   * push was asked for.
   */
  "remote:rebaseOntoUpstream": {
    req: {
      worktreeId: string;
      branch: string;
      head: string;
      upstreamHead: string;
      ref?: string;
      pushTo?: { remote: string; branch: string; expectedHead: string };
    };
    res: { push: ForkSyncPush | null };
  };

  // Lineage graph (U10)
  "graph:log": {
    req: { worktreeId: string; limit?: number };
    res: GraphLog;
  };
  /** Multi-lane lineage across active (or all) branches. The branch set + log
   *  is cached per repo; `force` recomputes it (else only HEAD is re-resolved). */
  "graph:lanes": {
    req: {
      /** Explicit navigation target; adds a bounded history window if absent. */
      revealHash?: string;
      worktreeId: string;
      scope: "active" | "all";
      limit?: number;
      force?: boolean;
    };
    res: LaneGraph;
  };

  // Local rebase planning, isolated checking, and guarded apply (U15 / U16)
  "rebase:draft": {
    req: {
      worktreeId: string;
      commits: RebaseCommitRef[];
      op: RebaseOperation;
      /** For Squash, carries the edited commit message. */
      program?: HistoryEditProgram;
    };
    res: RebasePlan;
  };
  /**
   * Replays the program in a disposable clone and proves it: every selected
   * commit used exactly once, a clean replay, and a final tree identical to
   * the current tip. Only a clean result carries an approval token.
   */
  "rebase:check": {
    req: {
      worktreeId: string;
      commits: RebaseCommitRef[];
      op: RebaseOperation;
      program?: HistoryEditProgram;
    };
    res: RebaseCheckResult;
  };
  /**
   * The approval binds the program's shape — which commits fold into which,
   * in what order. Messages may still be edited after the check: they are
   * data, and cannot change the tree the check proved.
   */
  "rebase:apply": {
    req: {
      worktreeId: string;
      commits: RebaseCommitRef[];
      op: RebaseOperation;
      program?: HistoryEditProgram;
      approvalToken: string;
      /**
       * Apply follows Git's `commit.gpgSign`. After a `signing_failed`
       * refusal (the worktree was restored, and the approval survives it),
       * this re-applies once with signing off, at the user's explicit choice.
       */
      unsigned?: boolean;
    };
    res: null;
  };

  // Changes (U11 / U12)
  "changes:list": { req: { worktreeId: string }; res: ChangeSet };
  /** Stage the named paths. A folder row sends every file it lists, so the
   *  command stages exactly what the user saw. */
  "changes:stage": { req: { worktreeId: string; paths: string[] }; res: null };
  "changes:unstage": {
    req: { worktreeId: string; paths: string[] };
    res: null;
  };
  /** Apply selected textual lines to the real Git index. `staged=false`
   * stages them; `staged=true` reverses them out of the index. The main
   * process regenerates the zero-context diff and rejects a stale fingerprint
   * before accepting any line ID. */
  "changes:applySelection": {
    req: {
      worktreeId: string;
      path: string;
      staged: boolean;
      fingerprint: string;
      lineIds: string[];
    };
    res: null;
  };
  /** Discard uncommitted changes to the named paths (revert to HEAD, or delete
   *  if new). A folder row sends every file it lists. */
  "changes:discard": { req: { worktreeId: string; paths: string[] }; res: null };
  /** Write one Git-derived pattern to a selected ignore layer. The renderer
   * sends the source path and choice, while main resolves the destination and
   * escapes the exact line. */
  "changes:ignore": {
    req: {
      worktreeId: string;
      path: string;
      directory: boolean;
      pattern: IgnorePatternChoice;
      destination: IgnoreDestination;
    };
    res: { added: string[]; targetPath: string };
  };
  "changes:ignoreOptions": {
    req: { worktreeId: string; path: string; directory: boolean };
    res: IgnoreOptions;
  };
  "changes:ignoredSummary": {
    req: { worktreeId: string };
    res: IgnoredSummary;
  };
  /** Discard every uncommitted change while preserving ignored files. */
  "changes:discardAll": { req: { worktreeId: string }; res: null };
  "changes:commit": {
    req: { worktreeId: string; message: string; amend?: boolean; noVerify?: boolean };
    res: { hooks: HookRun[] };
  };
  /** What Git is mid-operation on, plus how many paths are still unmerged. */
  "operation:state": { req: { worktreeId: string }; res: OperationState };
  "operation:checkPullStash": { req: { worktreeId: string }; res: PullStashReview };
  "operation:restorePullStashConflicts": {
    req: { worktreeId: string; review: PullStashReview };
    res: null;
  };
  /**
   * Continue only the exact operation the renderer last observed. Refuses
   * while any path is still unmerged, so Git is never asked to commit
   * conflict markers.
   */
  "operation:continue": {
    req: { worktreeId: string; operation: GitOperationKind };
    res: OperationContinueOutcome;
  };
  /**
   * Of the given paths, which still contain conflict markers. Used to warn
   * before staging a "resolved" file that would commit `<<<<<<<` into history.
   */
  "operation:markerScan": {
    req: { worktreeId: string; paths: string[] };
    res: string[];
  };
  /** Abort only the exact operation the renderer last observed. */
  "operation:abort": {
    req: { worktreeId: string; operation: GitOperationKind };
    res: null;
  };
  /** Contextual display patch and typed zero-context selection snapshot for a
   * single staged or unstaged file. */
  "diff:fileSelection": {
    req: { worktreeId: string; path: string; staged: boolean };
    res: PartialFileDiff;
  };
  // Git-native repository stash stack. Entries live only in refs/stash; the
  // worktree id selects where create/apply/pop operate.
  "stash:list": { req: { worktreeId: string }; res: StashEntry[] };
  "stash:details": {
    req: { worktreeId: string; stashHash: string };
    res: StashDetails;
  };
  "stash:create": {
    req: {
      worktreeId: string;
      message: string;
      includeUntracked: boolean;
    };
    res: { created: boolean };
  };
  "stash:apply": {
    req: { worktreeId: string; stashHash: string };
    res: null;
  };
  "stash:pop": {
    req: { worktreeId: string; stashHash: string };
    res: null;
  };
  "stash:drop": {
    req: { worktreeId: string; stashHash: string };
    res: null;
  };
  /** Unified diff of the changes a commit introduced. */
  "diff:commit": { req: { worktreeId: string; hash: string }; res: string };
  /** Unified diff recorded in one current stash, including untracked files. */
  "diff:stash": {
    req: { worktreeId: string; stashHash: string };
    res: string;
  };
  /** Resolve a full or abbreviated object ID in the selected repository. */
  "commit:lookup": {
    req: { worktreeId: string; hash: string };
    res: Commit | null;
  };
  /** One commit's message. Separate from `commit:lookup` because the shared
   *  log format feeds the 200-commit graph walk, and a body per row there is
   *  payload nobody reads. */
  "commit:message": {
    req: { worktreeId: string; hash: string };
    res: { subject: string; body: string } | null;
  };
  /** The files a commit touched (rail's commit-scoped list). */
  "commit:files": {
    req: { worktreeId: string; hash: string };
    res: CommitFileChange[];
  };
  /** Summed +/− count for a commit, read lazily by the lineage context card. */
  "commit:stats": {
    req: { worktreeId: string; hash: string };
    res: CommitStats;
  };
  /** Unified diff of ONE file within a commit. */
  "diff:commitFile": {
    req: { worktreeId: string; hash: string; path: string };
    res: string;
  };
  /** Bytes of one side of an image diff, raw — see `ImagePreview`. */
  "diff:image": {
    req: { worktreeId: string; path: string; rev: ImageRevision };
    res: ImagePreview;
  };
  /** Put a PNG on the system clipboard. `pngBase64` is raw base64 with no
   *  `data:` prefix. The renderer composes the picture — a single revision, or
   *  a labelled strip of several — because only it has the decoded bitmaps;
   *  the main process just owns the clipboard. */
  "clipboard:writeImage": {
    req: { pngBase64: string };
    res: null;
  };
  /** Rename-aware, bounded commit history for one selected file. */
  "file:history": {
    req: {
      operationId: string;
      worktreeId: string;
      path: string;
      context: FileInsightContext;
      cursor?: string;
      limit?: number;
    };
    res: FileHistoryPage;
  };
  /** Bounded porcelain blame page for current or committed file contents.
   *  `aimLine` asks for the page holding that 1-based line; the server owns
   *  the page arithmetic and clamps past-EOF aims to the file's last page. */
  "file:blame": {
    req: {
      operationId: string;
      worktreeId: string;
      path: string;
      context: FileInsightContext;
      cursor?: string;
      aimLine?: number;
      limit?: number;
    };
    res: FileBlamePage;
  };
  /** The file itself at a revision (or in the working tree), complete —
   *  history shows what each commit changed; this shows what the file WAS. */
  "file:contents": {
    req: {
      operationId: string;
      worktreeId: string;
      path: string;
      context: FileInsightContext;
    };
    res: FileContents;
  };
  /** Stop a file-insight Git read (history, blame, contents, message)
   *  owned by this renderer. */
  "file:cancelInsight": { req: { operationId: string }; res: null };
  /** Ranked tracked-file matches, so history and blame are reachable for a
   *  file that has not changed recently — the app has no file browser, and a
   *  file only ever entered through a diff it happened to appear in. */
  "file:search": {
    req: { worktreeId: string; query: string; limit?: number };
    res: FileSearchHit[];
  };

  "git:runtimeStatus": { req: void; res: GitRuntimeStatus };
  /**
   * Run repository commands with an installed Git, or `null` for the bundle.
   * Main probes the path first and refuses one that cannot run Git and Git
   * LFS, so a typo is never written as the runtime.
   */
  "git:selectRuntime": {
    /** `managed` picks a verified downloaded build by id (and clears an
     *  installed Git); otherwise `path` is an installed Git, or null for the
     *  bundle. */
    req: { path: string | null; managed?: string };
    res: GitRuntimeStatus;
  };
  /** Settings › Git › PwrGit's Git, from what main already knows. No network. */
  "gitManaged:status": { req: void; res: ManagedGitStatus };
  /** Ask GitHub for newer builds. `force` skips the cooldown (Check now);
   *  without it a recent answer is reused. A failed check keeps the last
   *  good answer and reports `checkError`. */
  "gitManaged:check": { req: { force: boolean }; res: ManagedGitStatus };
  /** Download, verify and install one build. Never changes which Git runs:
   *  that is `git:selectRuntime` with `managed`. Progress arrives as
   *  `gitManaged:progress`; the result is the status after it. */
  "gitManaged:install": { req: { version: string }; res: ManagedGitStatus };
  /** Stop the running install, if any. Nothing partial is kept. */
  "gitManaged:cancel": { req: void; res: null };
  /** Follow the Latest or Prerelease track. Answers from the last check (no
   *  network), and never changes which Git runs. */
  "gitManaged:setTrack": { req: { track: ManagedGitTrack }; res: ManagedGitStatus };
  /** What the Git in use can do with copy-on-write clones. Answered from the
   *  probe main keeps for the running Git (refreshed when Settings changes
   *  it), so Maintenance can ask on open without spawning a Git. */
  "git:reflinkSupport": { req: void; res: GitReflinkStatus };

  // App settings (Settings window)
  "settings:read": { req: void; res: AppSettingsSnapshot };
  "settings:update": { req: { patch: AppSettingsPatch }; res: AppSettingsSnapshot };
  /** Fail-closed standalone MCP authorization policy and effective scopes. */
  "localAgents:read": { req: void; res: McpAgentPolicySnapshot };
  "localAgents:revoke": { req: { id: string }; res: McpAgentSession };
  "localAgents:assignRole": {
    req: { sessionId: string; roleId: string };
    res: McpAgentSession;
  };
  "localAgents:roleCreate": { req: McpAgentRoleInput; res: McpAgentRole };
  "localAgents:roleUpdate": {
    req: { id: string; patch: McpAgentRolePatch };
    res: McpAgentRole;
  };
  "localAgents:roleDelete": { req: { id: string }; res: null };
  /** Loopback OAuth MCP listener state. */
  "agentAccess:bootstrapHttp": { req: void; res: { token: string; expiresAt: string } };
  "agentAccess:read": { req: void; res: AgentAccessSnapshot };
  "agentAccess:setEnabled": { req: { enabled: boolean }; res: AgentAccessSnapshot };
  /** Native approval is bound to the requesting window. */
  "agentAccess:consentRead": { req: void; res: AgentConsentPrompt };
  "agentAccess:consentDecide": { req: AgentConsentDecision; res: null };
  /** Current preference plus native-resolved palette; closes bootstrap races. */
  "appearance:read": { req: void; res: AppAppearance };
  /** Open (or focus) the Settings window on a page, and a card within it.
   *  Checked against `SETTINGS_PAGE_SUBS`; an unknown sub still lands on the
   *  page. */
  "settings:open": { req: SettingsRoute; res: null };

  // Desktop auto-update (Settings → Updates)
  "app:readIdentity": { req: void; res: AppIdentity };
  "app:readProcessIds": { req: void; res: AppProcessIds };
  /** Help → Copy Diagnostics Info, re-copied with the asking window's
   *  repository once main's `ui:copyDiagnostics` reaches it. `written` is
   *  false when the user copied something else meanwhile, which is kept. */
  "app:copyDiagnostics": {
    req: { repository: DiagnosticsRepositoryContext | null };
    res: { written: boolean };
  };
  "app:readUpdateStatus": { req: void; res: AppUpdateStatus };
  "app:readUpdateReleases": { req: void; res: AppUpdateReleaseVersions };
  "app:checkForUpdate": { req: void; res: AppUpdateCheckResult };
  "app:installUpdate": { req: void; res: AppUpdateInstallResult };
  "app:cancelUpdateDownload": { req: void; res: AppUpdateCancelResult };

  // App logs (diagnosability — silent failures must be findable somewhere)
  "logs:read": { req: void; res: LogSnapshot };
  "logs:openWindow": { req: void; res: null };
  "logs:reportRendererError": { req: RendererErrorReport; res: null };

  // Bundled legal notices (Settings → About and Help menu).
  "app:readDocument": { req: { kind: AppDocumentKind }; res: AppDocument };
  "app:openDocumentWindow": { req: { kind: AppDocumentKind }; res: null };

  "dialog:pickDirectories": { req: void; res: string[] };

  // Reveal a path in the OS file manager (Finder / Explorer / …).
  "shell:revealPath": { req: { path: string }; res: null };
  // This launch's startup CPU capture, until someone dismisses its notice.
  // A window that mounts after the capture finished reads it here.
  "diagnostics:readStartupCpuProfile": { req: void; res: StartupCpuProfileCapturedEvent | null };
  "diagnostics:dismissStartupCpuProfile": { req: { sessionId: string }; res: null };
  "shell:openPath": { req: { path: string }; res: null };
  // Open a URL in the default browser (e.g. a PR link).
  "shell:openExternal": { req: { url: string }; res: null };
}

export type CommandName = keyof Commands;
export type Req<C extends CommandName> = Commands[C]["req"];
export type Res<C extends CommandName> = Commands[C]["res"];

/** Server → renderer push events. */
export interface Events {
  "profile:changed": ProfileList;
  /** A domain's icon lookup finished (see `profile:domainIcons`). */
  "profile:domainIconsChanged": DomainIconSet;
  /**
   * Something about the profile's repositories changed. With `repoIds`, only
   * those repositories changed, in place: the list and its order did not, so
   * a listener re-reads just them. Without it, re-read the whole list (a
   * scan, clone, removal, hide, pin or reorder).
   */
  "repo:trackedBranchesChanged": { profileId: ProfileId; repoId: RepoId };
  "repo:changed": { profileId: ProfileId; repoIds?: RepoId[]; visibilityChanged?: true };
  /** Tag rows or listing metadata changed. Only open tag surfaces re-read.
   *  A successful listing also refreshes the local Tags preview and summary.
   *  A page that updated the stored comparison only needs to notify the preview. */
  "tag:changed": { profileId: ProfileId; repoId: RepoId; refreshPreview: boolean; previewOnly?: true };
  /** Find my repositories, while it walks: folders opened, repositories so
   *  far. Throttled in main; correlated by `searchId`. */
  "repo:searchProgress": RepoSearchProgress;
  /** Each step of a running `repo:remove`, as the whole step list. */
  "repo:removalProgress": RepoRemovalProgress;
  /** Live Git progress for one clone command, correlated by operation id. */
  "repo:cloneProgress": {
    operationId: string;
    profileId: ProfileId;
    progress: CloneProgress;
  };
  /** Live progress for one fork, correlated by operation id. Carries the two
   *  forge-side phases the clone event has no vocabulary for. */
  "repo:forkProgress": {
    operationId: string;
    profileId: ProfileId;
    progress: ForkProgress;
  };
  /** Forge identities that changed, as a delta the renderer patches onto the
   *  tree in place — the same shape `pr:changed` uses, and for the same
   *  reason: a full `repo:list` reload would collapse the sidebar. */
  "repo:identityChanged": {
    profileId: ProfileId;
    identities: { repoId: string; identity: RepoIdentity }[];
  };
  "worktree:changed": { worktreeId: string };
  /** Repo-wide commit/ref data moved; invalidate every graph view of this repo. */
  "graph:changed": { repoId: RepoId };
  "stack:changed": { repoId: RepoId; profileId: ProfileId };
  /**
   * The index or working tree of one worktree moved — re-read `changes:list`.
   * Distinct from `worktree:changed`, which only fires when the *coarse* state
   * (dirty count, head, ahead/behind, …) moved: staging or unstaging a single
   * file leaves every one of those identical, so the Changes list needs its own
   * signal or it silently shows a stale set.
   */
  "changes:changed": { worktreeId: string };
  /**
   * Every live remote operation, whenever the set or any member moves.
   *
   * The whole set travels on each emit rather than a per-operation delta: it
   * is a handful of small records, and a renderer that misses one delta would
   * otherwise keep a finished operation on screen forever. Broadcast to every
   * window; each filters to its own profile.
   */
  "remote:activity": { activities: RemoteActivity[] };
  /** The repository-wide refs/stash reflog moved; re-read `stash:list`. */
  "stash:changed": { repoId: string };
  /** Per-repository progress for profile-wide fetch / conservative pull. */
  "remote:bulkSyncProgress": BulkSyncProgress;
  "remote:automaticSyncPauseChanged": { profileId: ProfileId; repoId: RepoId; pause: AutomaticSyncPause | null };
  "maintenance:progress": MaintenanceProgress;
  /** A PwrGit's Git install moved to a new phase, or its byte meter moved. */
  "gitManaged:progress": ManagedGitProgress;
  /** A worktree finished being removed (streamed during a batch remove). */
  "worktree:removed": { worktreeId: string };
  /**
   * A worktree's folder is being deleted: entries removed so far. Throttled
   * in main to a few per second; a `worktree:removed` follows on success.
   */
  "worktree:removeProgress": { worktreeId: string; itemsDeleted: number };
  /** Per-repository progress for the pruner's profile-wide sweep. */
  "prune:scanProgress": PruneScanProgress;
  /** Per-worktree progress while ignored files are being deleted. */
  "prune:reclaimProgress": ReclaimProgress;
  /**
   * PR status changed for some of a repo's branches — a targeted delta the
   * renderer patches onto the tree in place (no full reload). null clears a
   * branch's PR. Keyed by branch name.
   */
  "pr:changed": { repoId: string; prs: Record<string, PrSummary | null> };
  /** Commit SHA → associated PR delta (null is an authoritative no-PR result). */
  "pr:commitChanged": {
    repoId: string;
    prs: Record<string, PrSummary | null>;
  };
  /** A repository's open change-request list changed; re-read `pr:openList`. */
  "pr:openChanged": { repoId: string };
  /**
   * A forge became usable, stopped being usable, or changed what it can do.
   *
   * Pushed by main so the renderer never has to poll for it — the UI repaints
   * the affected surfaces instead of re-probing.
   */
  "forge:statusChanged": { forges: ForgeStatus[] };
  /** A step of a browser sign-in started with `forge:signInStart`. */
  "forge:signInChanged": ForgeSignInEvent;
  /**
   * The people store learned something new about some of a worktree's commit
   * authors — a targeted delta keyed by `commitAuthorPersonKey`.
   */
  "people:changed": {
    worktreeId: string;
    people: Record<string, CommitAuthorPerson>;
  };
  /** Native Profiles-menu action — handled by whichever window has focus. */
  "ui:newProfile": Record<string, never>;
  /** Help → Replay Onboarding. Re-opens the wizard for a look;
   *  deliberately never clears `onboardingCompleted`. */
  "ui:replayOnboarding": Record<string, never>;
  /** Help → Copy Diagnostics Info tried to put the app report on the
   *  clipboard (`copied` says whether it did). Main names the one profile
   *  window that adds its repository (`app:copyDiagnostics`) and confirms
   *  with a toast: the focused one, else the active profile's, else any open
   *  one — so the copy is confirmed even when Settings, Logs or nothing has
   *  focus. */
  "ui:copyDiagnostics": { profileId: string | null; copied: boolean };
  /** Main captures are app-wide (null); renderer captures belong to one profile. */
  "diagnostics:cpuProfileCaptured": HotCpuProfileCapturedEvent & { profileId: string | null };
  /** This launch's startup capture finished (app-wide; never a hot trigger). */
  "diagnostics:startupCpuProfileCaptured": StartupCpuProfileCapturedEvent;
  /** Its notice was dismissed in one window; the others drop theirs too. */
  "diagnostics:startupCpuProfileDismissed": { sessionId: string };
  /** App settings changed (any window) — payload is the fresh snapshot. */
  "settings:changed": AppSettingsSnapshot;
  /** Git identity config changed through PwrGit, or a launch notice was
   *  dismissed. Readers re-ask; nothing rides on the payload. */
  "identity:changed": Record<string, never>;
  /** Sessions, roles, or repository boundaries changed in Settings. */
  "localAgents:changed": McpAgentPolicySnapshot;
  "agentAccess:changed": AgentAccessSnapshot;
  /** Move an already-open Settings window to a page (see `settings:open`). */
  "settings:navigate": SettingsRoute;
  /** Resolved color theme changed, including a live OS change in System mode. */
  "appearance:changed": AppAppearance;
  /** Auto-update status changed — Settings and the update toast subscribe. */
  "app:updateStatus": AppUpdateStatus;
  /** Outcome of a user-initiated Help → Check for Updates, including the
   *  `checking` tick raised the moment the item is clicked. Background
   *  (startup/periodic) checks never emit this: they move `app:updateStatus`
   *  and stay silent unless what they find is actionable. */
  "app:updateCheckResult": AppUpdateCheckResult;
  /** Reveal a repo (and optionally a worktree) in the window bound to
   *  `profileId` — cross-profile ⌘F pick landing in an open window. */
  "ui:revealRepo": {
    profileId: ProfileId;
    repoId: string;
    worktreeId: string | null;
    branch: BranchReveal | null;
  };
  /** A new main-process log line — streamed live to the Logs window. */
  "logs:entry": LogEntry;
}

export type EventChannel = keyof Events;
export type EventPayload<C extends EventChannel> = Events[C];
