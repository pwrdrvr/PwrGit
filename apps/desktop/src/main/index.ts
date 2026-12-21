import { hostname } from "node:os";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  shell,
  webContents
} from "electron";
import {
  GENERAL_DEFAULTS,
  canonicalForgeHostname,
  err,
  isAppearanceTheme,
  MANAGED_GIT_TRACK_DEFAULT,
  ok,
  resolveProfileAppearance,
  resolveUpdateSelection,
  sanitizeSettingsRoute,
  type AppAppearance,
  type DiagnosticsSettings,
  type Profile,
  type BranchReveal
} from "@pwrgit/shared";
import { readAppIdentity, registerAppIdentityHandlers } from "./app-identity";
import { registerAppDocumentHandlers } from "./app-document-handlers";
import { wireAppMenuBridge } from "./app-menu-bridge";
import {
  installWindowFrameSync,
  wireWindowControlsBridge
} from "./window-controls-bridge";
import { linuxWindowIconPath } from "./window-icon";
import { openAppDocumentWindow } from "./app-document-window";
import { createQuitDrain } from "./bounded-shutdown";
import { quitWithExitFailSafe } from "./quit-retry";
import {
  initAutoUpdater,
  handleUpdateSelectionChange,
  registerAppUpdateHandlers
} from "./auto-updater";
import { CommandBus, type CommandContext } from "./command-bus";
import { registerClipboardHandlers } from "./clipboard-handlers";
import {
  captureDiagnosticsBuild,
  copyDiagnosticsFromMenu,
  registerDiagnosticsCopyHandler,
  type DiagnosticsCopyDeps
} from "./diagnostics-copy";
import { registerDialogHandlers } from "./dialog-handlers";
import { configureManagedGitRuntime, refreshActiveGitReflink, registerGitRuntimeHandlers } from "./git/runtime-status";
import { ManagedGitService } from "./git/managed/managed-git-service";
import customGitPin from "../../custom-git-runtime.json";
import { activeGitReflinkProbe, configureBundledGit, configureBundledGitConfig, execGit, gitReady, holdGitUntil, installedGitSelection, useInstalledGit, useManagedGit, useReflinkCheckout } from "./git/dugite";
import { openExternalUrlFromMenu } from "./external-links";
import { registerBranchHandlers } from "./git/branch-handlers";
import { registerBulkSyncHandlers } from "./git/bulk-sync-handlers";
import { AutoFetchCoordinator } from "./git/auto-fetch-coordinator";
import { checkPullWatchdogDeadlines } from "./git/pull-watchdog";
import { registerMaintenanceHandlers } from "./git/maintenance-handlers";
import { registerPruneHandlers } from "./git/prune-handlers";
import pruneSizeWorker from "./util/prune-size-worker.ts?modulePath";
import chromiumTraceWorker from "./diagnostics/chromium-trace-worker.ts?modulePath";
import { SshHostTrustService } from "./git/ssh-host-trust";
import { registerSshHostTrustHandlers } from "./git/ssh-host-trust-handlers";
import { registerCloneHandlers } from "./git/clone-handlers";
import { CloneService } from "./git/clone-service";
import { registerForkHandlers } from "./git/fork-handlers";
import { registerFileInsightHandlers } from "./git/file-insights-handlers";
import { ForkService } from "./git/fork-service";
import { ForgeRepoRegistry } from "./forge/repo-provider";
import { createE2EForgeFixtureServices } from "./forge/e2e-forge-fixture";
import { IdentityService } from "./forge/identity-service";
import { ForgeStatusService } from "./forge/status";
import { ForgeHostDirectory } from "./forge/cli-hosts";
import { githubCredentials } from "./github/gh-cli";
import { ForgeHosts, ForgeHostsView } from "./forge/hosts";
import { resolveForge } from "./forge/providers";
import { resolveForgeRepo } from "./forge/resolve";
import { registerRepoProviders } from "./forge/repo-providers";
import { registerChangesHandlers } from "./git/changes-handlers";
import { registerRepositorySetupHandlers } from "./git/repository-setup-handlers";
import { registerOperationHandlers } from "./git/operation-handlers";
import {
  ChangeSetWatch,
  createChangeSetAnnouncer
} from "./git/changes-watch";
import { registerGraphHandlers } from "./git/graph-handlers";
import { registerRebaseHandlers } from "./git/rebase-handlers";
import { installSyncAudit } from "./git/sync-audit";
import { registerRemoteHandlers } from "./git/remote-handlers";
import { tagAutoChecksFor } from "./git/tag-auto-check";
import { registerRepoHandlers } from "./git/repo-handlers";
import { registerRepoSearchHandlers } from "./git/repo-search-handlers";
import { NewRootService } from "./profiles/new-root";
import {
  registerRepoRemovalHandlers,
  trashIntoDirectory
} from "./git/repo-removal-handlers";
import { RepoIndexer } from "./git/repo-indexer";
import { registerSearchStatusHandlers } from "./git/search-status-handlers";
import { registerSubmoduleHandlers } from "./git/submodule-handlers";
import { registerTagHandlers } from "./git/tag-handlers";
import { registerStashHandlers } from "./git/stash-handlers";
import { createStashAnnouncer, StashWatch } from "./git/stash-watch";
import {
  createWorktreeRefresher,
  registerWorktreeHandlers
} from "./git/worktree-handlers";
import { CheckoutCostTracker } from "./git/checkout-cost";
import { createActiveStatusBudget } from "./git/status-cost-budget";
import { registerSparseCheckoutHandlers } from "./git/sparse-checkout-handlers";
import { WorktreeOperationQueue } from "./git/worktree-operation-queue";
import { createForkSourceProbe } from "./git/fork-source-probe";
import { VisibleWorktreeRefresher } from "./git/visible-refresh";
import { registerWorktreeLifecycleHandlers } from "./git/worktree-lifecycle-handlers";
import { createMissingRepoRescan } from "./git/missing-repo-rescan";
import {
  createRootDiscovery,
  ROOT_DISCOVERY_INTERVAL_MS
} from "./git/root-discovery";
import { createVanishedWorktreeRefresh } from "./git/vanished-worktrees";
import { WorktreeStateService } from "./git/worktree-state";
import {
  FetchGitHubAvatarThumbnailTransport,
  GITHUB_AVATAR_THUMBNAIL_PROTOCOL_SCHEME,
  GitHubAvatarThumbnailCache
} from "./github/avatar-thumbnail-cache";
import { GitHubCommitAuthorIdentityService } from "./github/commit-author-identity";
import { registerGitHubHandlers } from "./github/github-handlers";
import { ForgeSignInService, registerForgeSignInHandlers } from "./forge/sign-in";
import { ContributionService } from "./forge/contribution-service";
import { registerContributionHandlers } from "./forge/contribution-handlers";
import { createGonePrRefresh } from "./github/gone-pr-refresh";
import { OpenPrService } from "./github/open-pr-service";
import { StackHistoryService } from "./github/stack-history-service";
import { registerChangeRequestHandlers } from "./github/change-request-handlers";
import { PrService } from "./github/pr-service";
import { emitEvent, emitEventToWindow, observeEvent, registerIpc } from "./ipc";
import { indexDuplicateRelations } from "./git/duplicate-index";
import { RepoRootIndex } from "./git/repo-roots";
import { registerConsolidationHandlers } from "./git/consolidation-handlers";
import { registerCommitIdentityHandlers } from "./git/commit-identity-handlers";
import {
  initLogFile,
  logMain,
  readLogSnapshot,
  subscribeLogEntries
} from "./logs";
import { closeContributionsWindow, contributionWindowProfile, openContributionsWindow } from "./contributions-window";
import { forwardLogEntry, openLogsWindow } from "./logs-window";
import {
  createRendererErrorLog,
  sanitizeRendererErrorReport
} from "./renderer-errors";
import { watchEventLoopStalls } from "./event-loop-stalls";
import { watchProcessIds } from "./process-ids";
import { withResourceSource } from "./diagnostics/resource-usage";
import { SYSTEM_SHUTDOWN_FLUSH_MS, watchSystemShutdown } from "./system-shutdown";
import { ensureMacKeychainAccess } from "./mac-keychain-access";
import { openDatabase } from "./persistence/db";
import { readSeedIdentity } from "./profiles/git-identity";
import { registerProfileHandlers } from "./profiles/profile-handlers";
import { createImageFetch } from "./image-fetch";
import { DomainIconStore, FetchIconTransport } from "./profiles/domain-icon-store";
import { readEffectiveGitIdentity } from "./profiles/git-identity-read";
import {
  ProfileScanCoordinator,
  survivingActiveWorktreeId
} from "./profiles/profile-runtime";
import { ProfileService } from "./profiles/profile-service";
import { registerShellHandlers } from "./shell-handlers";
import { SettingsService } from "./settings/settings-service";
import {
  registerSettingsHandlers,
  settingsSnapshot
} from "./settings/settings-handlers";
import {
  DiagnosticsManager,
  startStartupCpuProfiling
} from "./diagnostics/diagnostics-manager";
import { takeStartupCpuProfileRequest } from "./diagnostics/startup-cpu-request";
import { StartupCpuProfileNotice } from "./diagnostics/startup-cpu-notice";
import { rebuildAppMenu } from "./menu";
import { checkForAppUpdatesFromMenu } from "./menu-update-check";
import { createProfileWindows } from "./profile-windows";
import { createWindowAppearances } from "./window-appearance";
import { repaintWindowChrome } from "./window-chrome";
import { openSettingsWindow } from "./settings-window";
import { createAuxiliaryWindowPlacer } from "./auxiliary-window-placement";
import { createNativeThemeController } from "./native-theme";
import { McpAccessError, McpPolicyStore } from "@pwrgit/mcp-server/access-policy";
import { registerLocalAgentHandlers } from "./local-agents/local-agent-handlers";
import { ConsentBroker } from "./agent-access/consent-broker";
import { createConsentWindow } from "./agent-access/consent-window";
import { createDesktopMcpRunner } from "./agent-access/desktop-mcp-runner";
import { createAppBackend } from "./agent-access/app-backend";
import { mcpExecutablePath } from "./agent-access/mcp-executable";
import { NativeStackLocks } from "./git/stack-catalog-store";
import { StackReader, stackRunner } from "./git/stack-reader";
import { registerStackReadHandlers } from "./git/stack-read-handlers";
import { registerStackWriteHandlers } from "./git/stack-write-handlers";
import { StackGit } from "./git/stack-engine/git";
import { expireStackUndo } from "./git/stack-engine/undo-retention";
import { AgentAccessService } from "./agent-access/agent-access-service";
import { registerAgentAccessHandlers } from "./agent-access/agent-access-handlers";
import { initLogConsole } from "./log-console";

initLogConsole();

const APP_NAME = "PwrGit";

// The renderer gets only opaque, versioned local thumbnail URLs. Mark the
// scheme standard + secure before Electron is ready so Chromium can retain
// image responses between short-lived commit context cards.
protocol.registerSchemesAsPrivileged([
  {
    scheme: GITHUB_AVATAR_THUMBNAIL_PROTOCOL_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
  }
]);

// Match PwrAgent #1656: disable the broader AppleParavirtGPU path before
// Electron becomes ready. The fixture's codec switches separately prevent
// VideoToolbox leaks; software rendering alone does not cover those codecs.
if (process.env["PWRGIT_E2E_DISABLE_GPU"] === "1") {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("disable-gpu");
}

// Playwright launches the built main entry directly, so Electron cannot find
// apps/desktop/package.json and otherwise identifies the process as the generic
// "Electron" app. Establish PwrGit's runtime identity before userData is
// derived or the single-instance lock is requested. Packaged builds already
// carry the product name, but setting it explicitly keeps every launch mode
// consistent.
app.setName(APP_NAME);
app.setAboutPanelOptions({
  applicationName: APP_NAME,
  applicationVersion: app.getVersion()
});

// Packaged Git lives outside the asar so universal builds can merge its symlinks.
// Never let a parent process select the app's Git runtime through its environment.
if (app.isPackaged) configureBundledGit(join(process.resourcesPath, "git"));

// Relocate all app data (db, settings, profiles) to an explicit directory when
// PWRGIT_USER_DATA_DIR is set. e2e uses this to give each run an isolated,
// disposable data dir; unset in normal use, so production is unaffected. Must
// run before anything reads app.getPath("userData").
/** Collapse a burst of per-host settings writes into one probe pass. */
const FORGE_REPROBE_DEBOUNCE_MS = 300;

/** The resolved probe targets as a comparable value — what the forge status is
 *  computed against, so a change to either input is detectable and anything else
 *  is free. */
function forgeTargetSignature(hosts: ForgeHosts): string {
  return hosts
    .statusTargets()
    // The account is part of the answer: pinning one that no longer resolves
    // turns the host signed out, so a choice must re-probe like a switch.
    .map(
      (target) =>
        `${target.kind} ${target.host} ${target.enabled} ${target.account ?? ""}`
    )
    .join("\n");
}

const dataDirOverride = process.env["PWRGIT_USER_DATA_DIR"];
if (dataDirOverride !== undefined && dataDirOverride !== "") {
  app.setPath("userData", dataDirOverride);
  // The app log lives in the OS log directory, which on macOS is keyed by app
  // name (~/Library/Logs/PwrGit) rather than by userData — an isolated run
  // would otherwise append to the real instance's log. Electron only creates
  // the *default* logs directory, so an override has to exist first.
  const logsDirOverride = join(dataDirOverride, "logs");
  mkdirSync(logsDirOverride, { recursive: true });
  app.setAppLogsPath(logsDirOverride);
}

// Settings and native appearance are established before app readiness so the
// first BrowserWindow, macOS traffic lights, Windows caption buttons, menus,
// and dialogs all start on the persisted palette. Invalid/legacy storage falls
// back to PwrGit's historical dark theme.
const settings = new SettingsService(
  join(app.getPath("userData"), "settings.json")
);
// Before any Git runs. The bundle's generated system config (LFS filter,
// keychain helper) lives with the rest of the app's data; an installed Git
// chosen in Settings is applied as stored — if it has broken since, commands
// fail naming it rather than quietly running the bundle instead.
configureBundledGitConfig(join(app.getPath("userData"), "git"));
const storedGitPath = settings.get().gitPath;
useInstalledGit(typeof storedGitPath === "string" && storedGitPath.trim() !== "" ? storedGitPath : null);
// Settings › Git › PwrGit's Git: newer verified builds of the bundled
// runtime. An installed Git above outranks a chosen build. A chosen build is
// verified before any Git command runs (they wait on the gate), and one that
// fails its check makes every command fail naming it, as a broken installed
// Git does. Pruning runs only here, before anything could be running a build.
const managedGit = new ManagedGitService({
  root: join(app.getPath("userData"), "git-runtimes"),
  platform: process.platform,
  arch: process.arch,
  bundled: { version: customGitPin.version, consumerSha256: customGitPin.consumer_sha256 },
  selection: () => settings.get().managedGit ?? {},
  track: () => settings.get().managedGitTrack ?? MANAGED_GIT_TRACK_DEFAULT,
  installedOverride: () => installedGitSelection() !== null,
  onProgress: (progress) => emitEvent("gitManaged:progress", progress),
  log: (level, message) => logMain(level, "git", message),
  // PWRGIT_E2E_MANAGED_GIT_OFFLINE (e2e seam): no E2E may contact GitHub
  // (e2e/AGENTS.md), so the release check fails as a network outage would.
  ...(!app.isPackaged && process.env["PWRGIT_E2E_MANAGED_GIT_OFFLINE"] === "1"
    ? {
        fetch: async () => {
          throw new TypeError("fetch failed: offline (e2e)");
        }
      }
    : {})
});
// Configured on every platform: where PwrGit offers no build (Windows), the
// service answers "not offered" rather than Settings' reads going unanswered.
configureManagedGitRuntime(
  managedGit,
  app.isPackaged && managedGit.key !== null ? (managedGit.key === "darwin-universal" ? "signed" : "checksum") : undefined
);
holdGitUntil(
  (async () => {
    await managedGit.prune().catch((cause: unknown) =>
      logMain("warn", "git", `managed Git prune failed: ${cause instanceof Error ? cause.message : String(cause)}`)
    );
    const directory = await managedGit.activateStored();
    useManagedGit(directory);
    if (directory !== null) logMain("info", "git", `repository commands use PwrGit’s Git at ${directory}`);
  })()
);
// Copy-on-write checkout: the switch is read now and on every settings write;
// the Git's support arrives with `refreshActiveGitReflink` below.
const applyReflinkCheckout = (): void =>
  useReflinkCheckout(settings.get().general?.gitReflinkCheckout ?? GENERAL_DEFAULTS.gitReflinkCheckout);
applyReflinkCheckout();
settings.onWrite(applyReflinkCheckout);
const probeReflink = (): void => {
  // After the launch check of a chosen build: nothing probes an unchecked one.
  void gitReady().then(() => refreshActiveGitReflink()).catch((cause: unknown) =>
    logMain("warn", "git", `copy-on-write probe failed: ${cause instanceof Error ? cause.message : String(cause)}`)
  );
};
probeReflink();
const storedTheme = settings.get().general?.theme;
// Assigned once the window registries exist (below). A window with a palette
// of its own — a profile window, or an auxiliary window that borrowed a
// profile's — is repainted by those registries, not by the app controller.
let hasOwnAppearance = (_window: BrowserWindow): boolean => false;
let publishAppAppearance = (): void => undefined;
/** The window a command came from, while it is still around. Resolved through
 *  Electron so an embedded frame answers with the window that owns it. */
const senderWindow = (context: CommandContext): BrowserWindow | null => {
  if (context.webContentsId === undefined) return null;
  const sender = webContents.fromId(context.webContentsId);
  return sender === undefined ? null : BrowserWindow.fromWebContents(sender);
};
const appearance = createNativeThemeController({
  nativeTheme,
  initialTheme: isAppearanceTheme(storedTheme)
    ? storedTheme
    : GENERAL_DEFAULTS.theme,
  // Profile frames — and the auxiliary windows that borrow from them — can
  // have their own palette; the app controller owns every window that does
  // not, while the registries below repaint the ones that do.
  windows: () =>
    BrowserWindow.getAllWindows().filter((win) => !hasOwnAppearance(win)),
  onChanged: () => publishAppAppearance()
});

/**
 * Open an auxiliary window in the palette of whichever window summoned it —
 * the command's sender, or the focused window for a menu item. Reassigned
 * below, once the registries that know which palette that is exist.
 */
let openAuxiliaryWindow = (
  open: (appearance: AppAppearance) => BrowserWindow,
  _opener?: BrowserWindow | null
): BrowserWindow => open(appearance.appearance());

const bus = new CommandBus();
bus.register("ping", () => ok("pong"));

// Development launches do not pass through electron-builder, so macOS would
// otherwise show the generic Electron tile in the Dock. Packaged builds get
// theirs from build/icon.icon, which electron-builder compiles with actool
// (apps/desktop/AGENTS.md "macOS app icon").
function installDevelopmentDockIcon(): void {
  if (process.platform !== "darwin" || app.isPackaged) return;

  const iconPath = join(app.getAppPath(), "build", "icon-macos.png");
  const icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) {
    logMain("warn", "app", "failed to load development Dock icon", { iconPath });
    return;
  }

  app.dock?.setIcon(icon);
}

/**
 * What every window gets, whoever opens it — profile frames, Settings, Logs,
 * the document viewers, and anything added later.
 *
 * **An icon, on Linux.** A Linux desktop matches a window's WM_CLASS to an
 * installed `.desktop` file and takes the icon from there, so a dev run —
 * Electron's own binary, nothing installed — draws the shell's generic
 * application tile instead (the gear in Ubuntu's dock). Handing the window the
 * icon covers that, and a packaged build whose WM_CLASS never matches its
 * `.desktop` entry. macOS and Windows read the bundle and the executable,
 * where `linuxWindowIconPath` answers null.
 *
 * **Its maximize state, everywhere.** The renderer draws two things from it on
 * Linux — the caption button's glyph and the hairline that stands in for the
 * window border a frameless window is not given — and the window manager
 * changes it behind our back.
 */
function installWindowDefaults(): void {
  const iconPath = linuxWindowIconPath({
    platform: process.platform,
    packaged: app.isPackaged,
    appPath: app.getAppPath(),
    resourcesPath: process.resourcesPath
  });
  const icon = iconPath === null ? null : nativeImage.createFromPath(iconPath);
  if (icon?.isEmpty() === true) {
    logMain("warn", "app", "failed to load the window icon", { iconPath });
  }

  app.on("browser-window-created", (_event, window) => {
    if (icon !== null && !icon.isEmpty()) window.setIcon(icon);
  });
}

/**
 * Where the app log file goes. getPath("logs") creates the directory and throws
 * if it cannot — a startup this early has no window and no log to explain
 * itself, so an unwritable log directory falls back to the pre-0.14 location
 * rather than taking the app down with it.
 */
function appLogFilePath(fallback: string): string {
  try {
    return join(app.getPath("logs"), "main.log");
  } catch (cause) {
    // The console and Logs window can report this before file logging starts.
    logMain("warn", "app", "log directory unavailable; using", fallback, cause);
    return fallback;
  }
}

/**
 * Single-instance: PwrGit is a single-instance app — one window per profile
 * inside it. A second launch focuses an existing window instead of spawning
 * another process.
 */
const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win === undefined) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(async () => {
    const systemShutdown = watchSystemShutdown();
    wireAppMenuBridge();
    wireWindowControlsBridge();
    installWindowFrameSync(app);
    // App log: ring buffer + file, streamed to the Logs window (Help › Logs).
    // The file sits in the OS log directory (~/Library/Logs/PwrGit on macOS,
    // <userData>/logs elsewhere) beside the other Pwr apps, rather than in
    // userData where nobody goes looking for a log.
    const legacyLogPath = join(app.getPath("userData"), "pwrgit-main.log");
    await initLogFile(appLogFilePath(legacyLogPath), legacyLogPath);
    subscribeLogEntries(forwardLogEntry);
    // Process ids ride on the log itself: the main one here, the helpers as
    // watchProcessIds sees them appear, so a copied log identifies its own
    // processes without a trip to Activity Monitor or Task Manager.
    logMain("info", "app", `PwrGit ${app.getVersion()} starting pid=${process.pid}`);
    // The dev checkout's branch and commit as they were at launch.
    void captureDiagnosticsBuild();
    watchProcessIds();
    // Started once the log file is open, so a stall during the rest of startup
    // lands in main.log. Sleep stops the clock the heartbeat reads on some
    // platforms and not others; pausing across it keeps a closed lid from
    // reading as a blocked main thread.
    const eventLoopStalls = watchEventLoopStalls();
    powerMonitor.on("suspend", () => {
      logMain("info", "process", "system suspending");
      eventLoopStalls.pause();
    });
    powerMonitor.on("resume", () => {
      logMain("info", "process", "system resumed");
      eventLoopStalls.resume();
      checkPullWatchdogDeadlines();
    });
    installDevelopmentDockIcon();
    installWindowDefaults();
    bus.register("logs:read", () => ok(readLogSnapshot()));
    // Render errors never kill the renderer process, so neither
    // render-process-gone nor anything else in main would see them otherwise.
    const rendererErrors = createRendererErrorLog();
    bus.register("logs:reportRendererError", (req, context) => {
      const report = sanitizeRendererErrorReport(req);
      if (report === null) {
        return err({
          kind: "validation",
          code: "invalid_renderer_error_report",
          message: "Malformed renderer error report."
        });
      }
      rendererErrors.report(report, context.webContentsId);
      return ok(null);
    });
    bus.register("logs:openWindow", (_req, context) => {
      openAuxiliaryWindow(openLogsWindow, senderWindow(context));
      return ok(null);
    });
    bus.register("settings:open", (req, context) => {
      const route = sanitizeSettingsRoute(req);
      if (route === null) {
        return err({
          kind: "validation",
          code: "invalid_settings_route",
          message: "Unknown Settings page."
        });
      }
      openAuxiliaryWindow(
        (palette) => openSettingsWindow(palette, route),
        senderWindow(context)
      );
      return ok(null);
    });
    registerAppDocumentHandlers(bus, (kind, context) => {
      openAuxiliaryWindow(
        (palette) => openAppDocumentWindow(kind, palette),
        senderWindow(context)
      );
    });
    registerAppIdentityHandlers(bus);
    const keychainReady = await ensureMacKeychainAccess({
      platform: process.platform,
      packaged: app.isPackaged,
      settings,
      showMessageBox: (options) => dialog.showMessageBox(options),
      encryptString: (plainText) => safeStorage.encryptString(plainText),
      onAccessDenied: () =>
        logMain("warn", "keychain", "macOS Keychain access was not granted")
    });
    if (!keychainReady) {
      logMain("info", "keychain", "startup canceled before opening a window");
      app.quit();
      return;
    }
    // macOS's keychain prompt holds the main thread until it is answered, and
    // the launch probe's Git runs time out behind it. Ask again once it's
    // done, if that probe got no answer.
    if (activeGitReflinkProbe() === null) probeReflink();

    const db = openDatabase(join(app.getPath("userData"), "pwrgit.db"));
    installSyncAudit(db);
    const diagnosticsOutputRoot = join(app.getPath("userData"), "diagnostics");
    // Read once and thread it through every snapshot: `settingsSnapshot`
    // defaults this to "" and an empty version re-infers to Stable/Latest, so
    // a call site that forgets it silently broadcasts the wrong release feed
    // to every window rather than failing.
    const appVersion = app.getVersion();
    const cpuCaptureIdentity = readAppIdentity();
    const cpuCaptureHostname = hostname();
    const mcpPolicy = new McpPolicyStore(
      join(app.getPath("userData"), "mcp-policy.json")
    );
    // Main-owned diagnostics writes: persist, then tell every window.
    const persistDiagnostics = (patch: Partial<DiagnosticsSettings>): void => {
      settings.update({
        diagnostics: { ...settings.get().diagnostics, ...patch }
      });
      emitEvent(
        "settings:changed",
        settingsSnapshot(settings, diagnosticsOutputRoot, appVersion)
      );
    };
    const diagnostics = new DiagnosticsManager({
      chromiumTraceWorker,
      usesLegacyHotCpuSettings: () => settings.get().diagnostics?.hotCpuProfilingRules === undefined,
      outputRoot: diagnosticsOutputRoot,
      getDiagnostics: () =>
        settingsSnapshot(settings, diagnosticsOutputRoot, appVersion)
          .diagnostics,
      // Resource recording's expiry is written by main, at the start of a
      // legacy recording and when one ends. The manager already acts on it.
      persistDiagnostics,
      onHotCpuProfileCaptured: (event, profileId) => {
        emitEvent("diagnostics:cpuProfileCaptured", { ...event, profileId, sourceHostname: cpuCaptureHostname, appIdentity: cpuCaptureIdentity });
      },
      onHotCpuHeapSnapshotLimitReached: () => {
        // Mirror PwrAgnt: a session that hits its heap-snapshot cap turns the
        // capture flag off so the next arm doesn't silently refill the disk.
        persistDiagnostics({ hotCpuProfilingCaptureHeapSnapshot: false });
        diagnostics.sync();
      }
    });
    // A resource recording's stop timer can run late across sleep; check the
    // wall clock again on wake.
    powerMonitor.on("resume", () => diagnostics.recheckResourceUsage());
    // Startup CPU profiling must begin before the first window exists to
    // cover window creation. Settings arms one launch (taken here, so it is
    // already off by the time anyone opens Settings); PWRGIT_* env arms every
    // launch that carries it.
    const startupCpuNotice = new StartupCpuProfileNotice({
      captured: (event) => emitEvent("diagnostics:startupCpuProfileCaptured", event),
      dismissed: (sessionId) => emitEvent("diagnostics:startupCpuProfileDismissed", { sessionId })
    });
    startupCpuNotice.register(bus);
    const startupCpu = await startStartupCpuProfiling({
      enabled: takeStartupCpuProfileRequest(settings),
      outputRoot: diagnosticsOutputRoot,
      onCompleted: (event) => {
        startupCpuNotice.publish({ ...event, sourceHostname: cpuCaptureHostname, appIdentity: cpuCaptureIdentity });
      }
    });
    let startupCpuWindowPending = startupCpu !== null;
    const profiles = new ProfileService(db);
    // PWRGIT_GITCONFIG (e2e seam) pins the seeded identity to a known file.
    // The profile NAME is a workspace label ("Personal", "Acme", "PwrDrvr"),
    // not a person — the git identity name seeds the commit AUTHOR instead.
    // (Seeding name from user.name gave every profile the same title.)
    // Asked of Git, and only when there is no profile to keep: every later
    // launch would spend two Git processes on a seed nobody uses.
    const identity =
      profiles.list().length === 0
        ? await readSeedIdentity(execGit, process.env["PWRGIT_GITCONFIG"])
        : {};
    profiles.ensureSeed(
      {
        name: "Personal",
        email: identity.email ?? "",
        ...(identity.name !== undefined ? { authorName: identity.name } : {}),
        kind: "Personal",
        roots: []
      },
      // PWRGIT_E2E_ONBOARDING_DONE (e2e seam): seed the profile as already set
      // up so the first-run wizard does not cover the window every spec drives.
      // Unset in a real install, which is how the wizard gets its first run.
      {
        onboardingCompleted:
          process.env["PWRGIT_E2E_ONBOARDING_DONE"] === "1"
      }
    );
    const indexer = new RepoIndexer(db, execGit);
    // Root commits pair two checkouts of one project (duplicate-checkouts.ts).
    // Read once per repository, in the background, after a list-wide change
    // (a scan, a clone, an add) may have brought a new one. A change that
    // names its repositories is a row update and brings none.
    const repoRoots = new RepoRootIndex(db, execGit, (profileId, repoIds) =>
      emitEvent("repo:changed", { profileId, repoIds }),
      (profileId, changed) => indexDuplicateRelations(db, execGit, profileId, changed)
    );
    let rootFill: ReturnType<typeof setTimeout> | undefined;
    const scheduleRoots = (payload: { profileId: string; repoIds?: string[] }) => {
      repoRoots.enqueue(payload.profileId, payload.repoIds);
      if (rootFill) return;
      rootFill = setTimeout(() => {
        rootFill = undefined;
        void withResourceSource("other", () => repoRoots.drain()).catch(
          (cause: unknown) => logMain("warn", "scan", "root commit read failed:", cause)
        );
      }, 1_500);
    };
    observeEvent("repo:changed", scheduleRoots);
    for (const profile of profiles.list()) scheduleRoots({ profileId: profile.id });
    // Both forges are registered unconditionally. A provider whose CLI is
    // missing reports that through `status()`, which is what the dialogs
    // render — registering conditionally would instead make GitLab look like
    // a host PwrGit has never heard of.
    // The fixture provider is an unpackaged-test seam, never a packaged-app
    // configuration surface. Ignore an inherited/user-set variable in a real
    // installation so production always constructs the real forge clients.
    const forgeFixturePath = app.isPackaged
      ? undefined
      : process.env["PWRGIT_E2E_FORGE_FIXTURE"];
    const fixtureServices =
      forgeFixturePath === undefined || forgeFixturePath === ""
        ? null
        : createE2EForgeFixtureServices(
            forgeFixturePath,
            execGit,
            () => forgeHosts.statusTargets()
          );
    const forges = fixtureServices?.forges ?? new ForgeRepoRegistry();
    if (fixtureServices === null) registerRepoProviders(forges);
    // Which forge hosts exist, and whether we may read them. Enumeration costs
    // two subprocesses, so the directory caches and the resolvers below read it
    // synchronously — a PR refresh must never wait on `gh auth status`.
    // Under the E2E forge fixture the registry and status service are stubbed;
    // enumerating for real would spawn the developer's own `gh`/`glab` and put
    // their actual Enterprise hostnames and account names on a screen the
    // fixture exists to keep contrived.
    const forgeHostDirectory = new ForgeHostDirectory(
      fixtureServices === null ? {} : { discover: fixtureServices.discoverHosts }
    );
    const forgeHosts: ForgeHosts = new ForgeHosts({
      // `?.hosts` as well as `?.forges`: nothing validates settings.json, so a
      // hand-edited or truncated `"forges": {}` reaches `Object.keys(undefined)`
      // — now inside an unawaited probe, where it becomes an unhandled rejection
      // rather than a caught read failure.
      readSettings: () => {
        const forges = settings.get().forges;
        return forges?.hosts === undefined ? { hosts: {} } : forges;
      },
      discovered: () => forgeHostDirectory.current()
    });
    // Every `gh` spawn and token read asks this which account a host reads
    // as. The same `ForgeHosts` the rows and the probe targets come from, so
    // the row, the card and every read name one account.
    githubCredentials.setAccountChooser((host) => forgeHosts.accountFor(host));
    // One probe for the whole app: `ForgeStatusService` caches and dedups
    // in-flight reads, and a second instance would quietly undo both by
    // keeping its own cache and spawning its own `gh`/`glab`.
    //
    // Built after the host list, and reading it, so "which forges work" is a
    // summary of the same per-host answers the transport obeys rather than a
    // second opinion about two hardcoded SaaS hosts. That second opinion is what
    // made Settings say "GitLab: Signed out" beside a self-managed GitLab the
    // user was signed in to. The clone and fork paths now ask per instance
    // (`forgeBlockAt(status, provider.hostname)`), so `statusTargets()` has to
    // cover every host `overrides()` can resolve — otherwise the probe never
    // reports a host the dialogs can name, and the forge-wide fallback answers
    // in its place.
    const forgeStatus =
      fixtureServices?.status ??
      new ForgeStatusService({ hosts: () => forgeHosts.statusTargets() });
    // Primed in the background: blocking boot on two CLI spawns would delay the
    // first window for a feature that degrades to the two SaaS hosts meanwhile.
    // The first probe can therefore run before this lands; `reprobe` below is
    // what picks up the Enterprise hosts it did not know about yet.
    const forgeDirectoryPrimed = forgeHostDirectory.refresh();
    /**
     * The per-host switch, enforced at the transport rather than in the UI.
     *
     * A disabled host resolves to null, so nothing downstream ever spawns its
     * CLI or mints its token — including on the background refresh. An "off"
     * that still shells out is a setting that lies.
     */
    /**
     * Re-probe when the resolved host list moves, and only then.
     *
     * `statusTargets()` has two inputs — the per-host switches and the enumerated
     * directory — and both are *inputs* to a five-minute cache, so a change to
     * either makes the cached answer wrong immediately. Keying on the resolved
     * output covers both with one rule: an unrelated settings write (a theme
     * toggle) leaves the signature alone and costs nothing, while a terminal
     * `gh auth login` followed by the Hosts pane's own Re-check moves it and
     * re-probes. Without this the card kept reading "Signed out" beneath a row
     * that said "signed in as …" until the TTL expired — the exact contradiction
     * the per-host status exists to remove.
     *
     * Debounced because each host switch is its own settings write: turning four
     * hosts off otherwise chained four full probe passes, three of them
     * immediately superseded.
     */
    let probedTargets = forgeTargetSignature(forgeHosts);
    let reprobeTimer: NodeJS.Timeout | undefined;
    const reprobeMovedTargets = async (refreshCredentials = false): Promise<void> => {
      // A forced read retires the cache and any in-flight pass itself.
      const probing = forgeStatus.list({ force: true, refreshCredentials }).catch(() => undefined);
      // Same signature, same trigger: the gate the identity refresh obeys is
      // built from exactly these targets, so anything that moves them moves
      // its answer too, and anything that leaves them alone must cost nothing.
      // Defined below, and only ever reached once startup has wired it.
      refreshIdentitiesAfterGateChange();
      await probing;
    };
    /** Schedules the re-probe and says whether the targets moved. */
    const onForgeTargetsMaybeMoved = (): boolean => {
      const next = forgeTargetSignature(forgeHosts);
      if (next === probedTargets) return false;
      probedTargets = next;
      if (reprobeTimer !== undefined) clearTimeout(reprobeTimer);
      reprobeTimer = setTimeout(() => {
        reprobeTimer = undefined;
        void reprobeMovedTargets();
      }, FORGE_REPROBE_DEBOUNCE_MS);
      return true;
    };
    const forgeHostsView = new ForgeHostsView(forgeHosts, async () => {
      const refreshed = await forgeHostDirectory.refresh({ force: true });
      // Swallowed: a probe that refuses is not a reason to discard host
      // enumeration that already succeeded, and Re-check must still hand back
      // `refreshed`.
      if (onForgeTargetsMaybeMoved()) {
        // An explicit Re-check is a caller waiting on the answer — Settings'
        // button, Setup › Forges sorting its strip. The debounce is for a burst
        // of switch writes, not for this, so run the pass now and return only
        // once it has: answering first let the caller read the pre-sign-in
        // status that the scheduled pass was about to replace.
        if (reprobeTimer !== undefined) clearTimeout(reprobeTimer);
        reprobeTimer = undefined;
        await reprobeMovedTargets(true);
      } else {
        // Login/logout can change credentials without changing a configured
        // host's target signature. An explicit Re-check must refresh auth too.
        await forgeStatus.list({ refreshCredentials: true }).catch(() => undefined);
      }
      return refreshed;
    });
    // Enumeration has landed: adopt whatever hosts it found.
    void forgeDirectoryPrimed.then(onForgeTargetsMaybeMoved, () => undefined);
    const resolveEnabledForge: typeof resolveForge = (url, overrides) => {
      const resolved = resolveForge(url, overrides ?? forgeHosts.overrides());
      if (resolved === null) return null;
      return forgeHosts.isEnabled(resolved.repo.host).enabled ? resolved : null;
    };
    const resolveEnabledForgeRepo: typeof resolveForgeRepo = (url, overrides) => {
      const repo = resolveForgeRepo(url, overrides ?? forgeHosts.overrides());
      if (repo === null) return null;
      return forgeHosts.isEnabled(repo.host).enabled ? repo : null;
    };
    // Re-read when availability changes — signing in to an Enterprise host from
    // a terminal should start resolving it without a restart. NOT forced: the
    // first probe of a session always reports "changed", and a forced refresh
    // there would re-spawn both CLIs seconds after the boot priming above for
    // data that has not moved. The TTL is what makes this cheap; the pane's
    // own Re-check is the forced path.
    forgeStatus.onChange(() => {
      // Whatever that re-read discovers is a gate input, so it goes through the
      // same signature check as every other edge — the pane's Re-check reaches
      // the gate through here, not only through its own callback.
      void forgeHostDirectory
        .refresh()
        .then(onForgeTargetsMaybeMoved, () => undefined);
    });
    // Same host list AND the same off switch the PR and commit-author
    // resolvers use. Without the list an `origin` on a self-managed instance
    // classifies as `other` and the repo silently loses its visibility and
    // fork-lineage marks; without the switch a host turned off in Settings
    // still spawns its CLI on every identity refresh. `isEnabled` is passed
    // whole rather than narrowed to its boolean: the identity refresh backs
    // off on a decided "off" and re-asks promptly on a host nothing has
    // recognized yet, and `.enabled` alone cannot tell those apart.
    const identityService = new IdentityService(db, execGit, forges, {
      overrides: () => forgeHosts.overrides(),
      isEnabled: (hostname) => forgeHosts.isEnabled(hostname)
    });
    /**
     * Re-ask for identities whose answer the gate may have just changed.
     *
     * The gate reads host enumeration and the forge settings, and both land
     * AFTER the profile-load refresh has already run: enumeration is two
     * subprocesses primed at boot, and a switch is flipped whenever the user
     * opens Settings. Without this, a self-managed host that was still
     * unknown when the window mounted stays unmarked until a profile switch
     * or a fetch, and turning a host back on repaints nothing at all — the
     * sidebar glyph is the only manual trigger, and it does not render for a
     * repository that never got a row.
     *
     * Every open profile, not just the active one: windows are per-profile and
     * several can be up at once, so refreshing only `getActiveId()` makes the
     * unfocused ones pay the invalidation and get none of the repaint.
     *
     * Called only from the debounced, signature-guarded hook above, which is
     * why nothing here re-checks whether anything forge-related moved. Its
     * timer also puts every call after `windows` below is initialized.
     */
    const refreshIdentitiesAfterGateChange = (): void => {
      // Async from the first statement: `listRepos` and `settled` can both
      // throw or reject, and on the settings edge this runs inside the command
      // handler, where an escaping throw is reported to the user as a failed
      // save for a save that already succeeded.
      void (async () => {
        const byProfile = windows
          .openProfileIds()
          .map((profileId) => ({ profileId, repos: indexer.listRepos(profileId) }))
          .filter(({ repos }) => repos.length > 0);
        if (byProfile.length === 0) return;
        // A pass already running holds every repo in its in-flight set, where
        // the unforced `due` filter drops them — so wait it out rather than
        // refreshing nothing and never retrying.
        await identityService.settled();
        identityService.clearGateBackoff();
        await Promise.all(
          byProfile.map(async ({ profileId, repos }) => {
            const changed = await identityService.refresh(repos);
            if (changed.length > 0) {
              emitEvent("repo:identityChanged", { profileId, identities: changed });
            }
          })
        );
      })().catch((cause: unknown) => {
        logMain("debug", "forge", "identity refresh after gate change failed:", cause);
      });
    };
    const cloneService = new CloneService(
      db,
      execGit,
      indexer,
      profiles,
      forges,
      forgeStatus,
      () => forgeHosts.overrides()
    );

    const worktreeOperations = new WorktreeOperationQueue();
    const checkoutCostTracker = new CheckoutCostTracker();
    const stateService = new WorktreeStateService(
      db,
      execGit,
      worktreeOperations
    );
    stateService.onStatusDuration((worktreeId, durationMs, failed) => {
      checkoutCostTracker.recordStatusDuration(worktreeId, durationMs, failed);
    });
    const refresher = createWorktreeRefresher(stateService, db);
    const prService = new PrService(db, execGit, {
      // Without the overrides a self-managed or Enterprise host classifies as
      // `other` and silently produces no change-request status at all.
      resolveForge: (url) => resolveEnabledForge(url)
    });
    const openPrService = new OpenPrService(db, execGit, {
      resolveForge: (url) => resolveEnabledForge(url)
    });
    const stackHistory = new StackHistoryService(
      db, path => openPrService.forgeRemotes(path), scope => emitEvent("stack:changed", scope),
      host => forgeHosts.isEnabled(host).enabled
    );
    indexer.onRepoDeleted(repoId => stackHistory.forgetRepo(repoId));
    const stackReader = new StackReader(
      stackRunner(execGit), new NativeStackLocks(mcpExecutablePath),
      repoId => openPrService.list(repoId),
      (repoId, branch) => prService.cachedBranchPrObservation(repoId, branch),
      repo => stackHistory.list(repo),
      (repoId, forgeRepo) => prService.cachedPrTitles(repoId, forgeRepo)
    );
    registerStackReadHandlers(bus, id => indexer.getRepo(id), stackReader);
    registerStackWriteHandlers(bus, {
      findRepo: id => indexer.getRepo(id),
      findProfile: id => profiles.get(id),
      reader: stackReader,
      git: execGit,
      queue: worktreeOperations,
      changed: async repo => {
        await indexer.refreshRepoWorktrees(repo.id);
        emitEvent("stack:changed", { repoId: repo.id, profileId: repo.profileId });
        for (const worktree of repo.worktrees) emitEvent("changes:changed", { worktreeId: worktree.id });
        await refresher.refreshRepoWorktrees(repo.id);
      },
    });
    const fetchImage = createImageFetch(net);
    const avatarThumbnails = new GitHubAvatarThumbnailCache(db, {
      transport: new FetchGitHubAvatarThumbnailTransport(fetchImage),
      cacheDir: join(app.getPath("userData"), "cache", "github-avatar-thumbnails")
    });
    protocol.handle(GITHUB_AVATAR_THUMBNAIL_PROTOCOL_SCHEME, (request) =>
      avatarThumbnails.respondToRendererUrl(request.url)
    );
    const commitAuthorIdentityService = new GitHubCommitAuthorIdentityService(
      db,
      execGit,
      {
        thumbnailStore: avatarThumbnails,
        resolveForgeRepo: (url) => resolveEnabledForgeRepo(url)
      }
    );

    // The worktree the user is currently viewing; refreshed on focus + a gentle
    // interval instead of via filesystem watchers (which peg fseventd on large
    // trees). PwrGit's own git ops refresh directly through the refresher.
    let activeWorktreeId: string | null = null;
    const profileScans = new ProfileScanCoordinator();

    const rescanInBackground = (
      profile: Profile,
      { force = false }: { force?: boolean } = {}
    ): boolean => {
      if (!force && !indexer.shouldRescanProfile(profile.id)) return false;
      const signal = profileScans.begin(profile.id);
      if (signal === null) return false;
      // Scan lists repos + worktrees (cheap). Per-worktree *state*
      // (dirty/ahead/behind/staleness) is computed lazily per repo when its row
      // is expanded (repo:computeState) — computing all 156 at launch storms git.
      const startedAt = Date.now();
      void indexer
        .rescanProfile(profile, { signal })
        .then((repos) => {
          if (signal.aborted) return;
          logMain(
            "info",
            "scan",
            `rescanned profile "${profile.name}": ${repos.length} repos` +
              ` (${((Date.now() - startedAt) / 1000).toFixed(1)}s)`
          );
          emitEvent("repo:changed", { profileId: profile.id });
        })
        .catch((cause) => {
          if (!signal.aborted) {
            logMain("error", "scan", "rescan failed:", cause);
          }
        })
        .finally(() => profileScans.finish(profile.id, signal));
      return true;
    };
    // A repository that appears under a root while PwrGit runs (a clone, an
    // agent's checkout): walk the roots after launch, before each Fetch/Pull
    // run and every 15 minutes, and scan when the walk finds a folder the last scan did not
    // (root-discovery.ts says why).
    const rootDiscovery = createRootDiscovery({
      profiles: () => profiles.list(),
      indexer,
      rescan: (profile, { force }) => withResourceSource("root-discovery", () => rescanInBackground(profile, { force })),
      onFound: (profile, dirs) =>
        logMain(
          "info",
          "scan",
          `${dirs.length} new repository ${dirs.length === 1 ? "folder" : "folders"}` +
            ` under the roots; rescanning profile "${profile.name}"`
        )
    });
    // And once soon after launch: a clone made while PwrGit was closed, less
    // than a day after the last scan, is not due a scan at window open.
    const rootDiscoveryStart = setTimeout(() => void rootDiscovery.check(), 15_000);
    const rootDiscoveryPoll = setInterval(
      () => void rootDiscovery.check(),
      ROOT_DISCOVERY_INTERVAL_MS
    );

    // A repository's folder was deleted or moved: its row only leaves
    // through a rescan, so ask for one now (missing-repo-rescan.ts says why
    // that is safe).
    stateService.onRepoPathMissing(
      createMissingRepoRescan({
        profileOf: (repoId) =>
          (
            db
              .prepare("SELECT profile_id AS profileId FROM repos WHERE id = ?")
              .get(repoId) as { profileId: string } | undefined
          )?.profileId ?? null,
        rescan: (profileId) => {
          const profile = profiles.get(profileId);
          if (profile === null) return false;
          const started = rescanInBackground(profile, { force: true });
          if (started) {
            logMain(
              "info",
              "scan",
              `a repository folder is gone; rescanning profile "${profile.name}"`
            );
          }
          return started;
        }
      })
    );

    // A linked worktree's folder was deleted: re-index its repo so git's
    // stale record and the row go now, not at the next refresh
    // (vanished-worktrees.ts says which ones stay).
    stateService.onWorktreePathMissing(
      createVanishedWorktreeRefresh({
        refresh: (repoId) =>
          indexer
            .refreshRepoWorktrees(repoId, { refreshBranches: false })
            .then((res) => {
              if (!res.ok) throw new Error(res.error.message);
              const refresh = res.value;
              if (refresh.outcome === "deindexed") {
                emitEvent("repo:changed", { profileId: refresh.profileId });
              } else if (refresh.removed > 0) {
                emitEvent("repo:changed", {
                  profileId: refresh.repo.profileId,
                  repoIds: [refresh.repo.id]
                });
              }
            })
            .catch((cause) => {
              logMain(
                "warn",
                "worktree",
                "re-index after a worktree folder vanished failed:",
                cause
              );
            })
      })
    );

    // One window per profile. Opening a profile that already has a window
    // focuses it; cross-profile reveals are stashed until the new window asks.
    const appearanceForProfile = (profileId: string): AppAppearance =>
      resolveProfileAppearance(
        profiles.get(profileId)?.theme,
        appearance.appearance()
      );
    const windows = createProfileWindows({ appearance: appearanceForProfile });
    const diagnosticsCopy: DiagnosticsCopyDeps = {
      profileName: (profileId) => profiles.get(profileId)?.name ?? null,
      openProfileIds: () => windows.openProfileIds(),
      profileFor: (window) => windows.profileFor(window),
      windowFor: (profileId) => windows.windowFor(profileId),
      paths: {
        userData: app.getPath("userData"),
        database: join(app.getPath("userData"), "pwrgit.db"),
        settings: join(app.getPath("userData"), "settings.json"),
        diagnosticsOutput: diagnosticsOutputRoot
      }
    };
    registerDiagnosticsCopyHandler(bus, diagnosticsCopy);
    // Settings, Logs and the document viewers have no profile of their own, so
    // they render in the palette of the window that opened them.
    const windowAppearances = createWindowAppearances<BrowserWindow>({
      profileFor: (window) => windows.profileFor(window) ?? contributionWindowProfile(window),
      appAppearance: () => appearance.appearance(),
      profileAppearance: appearanceForProfile
    });
    hasOwnAppearance = (window) => windowAppearances.sourceFor(window) !== null;

    /** Repaint one window's native frame and tell its renderer. */
    const syncWindowAppearance = (window: BrowserWindow): void => {
      const next = windowAppearances.appearanceFor(window);
      repaintWindowChrome(window, next.resolvedTheme);
      emitEventToWindow("appearance:changed", next, window);
    };

    /** One profile's palette changed: repaint its own window, and every
     *  auxiliary window that borrowed it. */
    const syncProfileAppearance = (profileId: string): void => {
      for (const window of BrowserWindow.getAllWindows()) {
        if (windowAppearances.sourceFor(window) === profileId) {
          syncWindowAppearance(window);
        }
      }
    };

    // `screen` is usable only once the app is ready, which this is.
    const placeAuxiliaryWindow = createAuxiliaryWindowPlacer(screen);
    openAuxiliaryWindow = (open, from) => {
      const opener = from === undefined ? BrowserWindow.getFocusedWindow() : from;
      const window = open(windowAppearances.appearanceFor(opener));
      placeAuxiliaryWindow(window, opener);
      const known = windowAppearances.knows(window);
      const previous = windowAppearances.sourceFor(window);
      windowAppearances.inherit(window, opener);
      // A window just constructed already has the right palette. A singleton
      // that was already up opened in some earlier window's, so summoning it
      // from a differently-themed one re-themes it — the gesture for fixing
      // one that reads wrong.
      if (known && windowAppearances.sourceFor(window) !== previous) {
        syncWindowAppearance(window);
      }
      return window;
    };

    const showContributions = (profileId: string, opener: BrowserWindow | null) => {
      const window = openContributionsWindow(profileId, appearanceForProfile(profileId));
      placeAuxiliaryWindow(window, opener);
    };
    bus.register("contribution:openWindow", ({ profileId }, context) => {
      if (profiles.list().some(profile => profile.id === profileId))
        showContributions(profileId, senderWindow(context));
      return ok(null);
    });

    // The app default moved. Every window re-resolves against it: one on the
    // app palette follows, one borrowing a profile that inherits follows too,
    // and a pinned profile's windows hold. The controller has already
    // committed the new value by the time it calls.
    publishAppAppearance = () => {
      for (const window of BrowserWindow.getAllWindows()) {
        syncWindowAppearance(window);
      }
    };

    bus.register("appearance:read", (_req, context) =>
      ok(windowAppearances.appearanceFor(senderWindow(context)))
    );
    type Reveal = {
      repoId: string;
      worktreeId: string | null;
      branch: BranchReveal | null;
    };
    const pendingReveals = new Map<string, Reveal>();

    const refreshMenu = (): void => {
      rebuildAppMenu({
        profiles: profiles.snapshot().profiles,
        currentProfileId: windows.focusedProfileId() ?? profiles.getActiveId(),
        openProfileIds: windows.openProfileIds(),
        onOpenProfile: (profileId) => openProfileWindow(profileId),
        onNewProfile: () => emitEvent("ui:newProfile", {}),
        // The profile LIST, not the focused window's profile: that one is a
        // click away in the sidebar's profile chip.
        onManageProfiles: (opener) =>
          openAuxiliaryWindow(
            (palette) => openSettingsWindow(palette, { page: "profiles" }),
            opener
          ),
        // Settings → About on every platform: it carries the version, the
        // release notes link and the build, where the native panel shows a
        // name and a version (and on Linux, a bare GTK dialog).
        onAbout: (opener) =>
          openAuxiliaryWindow(
            (palette) => openSettingsWindow(palette, { page: "about" }),
            opener
          ),
        onReplayOnboarding: () => emitEvent("ui:replayOnboarding", {}),
        onCheckForUpdates: () => {
          void checkForAppUpdatesFromMenu();
        },
        onOpenSettings: (opener) => openAuxiliaryWindow(openSettingsWindow, opener),
        onOpenContributions: (opener) => {
          const profileId = windows.profileFor(opener) ?? contributionWindowProfile(opener) ?? profiles.getActiveId();
          if (profileId) showContributions(profileId, opener);
        },
        onOpenLogs: (opener) => openAuxiliaryWindow(openLogsWindow, opener),
        onOpenChangelog: (opener) =>
          openAuxiliaryWindow(
            (palette) => openAppDocumentWindow("changelog", palette),
            opener
          ),
        onCopyDiagnostics: (opener) => {
          void copyDiagnosticsFromMenu(
            diagnosticsCopy,
            {
              focused: windows.profileFor(opener),
              activeId: profiles.getActiveId()
            },
            (profileId, copied) =>
              emitEvent("ui:copyDiagnostics", { profileId, copied })
          );
        },
        onOpenLicense: (opener) =>
          openAuxiliaryWindow(
            (palette) => openAppDocumentWindow("license", palette),
            opener
          ),
        onOpenThirdPartyNotices: (opener) =>
          openAuxiliaryWindow(
            (palette) => openAppDocumentWindow("third-party-notices", palette),
            opener
          ),
        onOpenExternalLink: (label, url) => {
          void openExternalUrlFromMenu(label, url);
        },
        developerMode: settingsSnapshot(
          settings,
          diagnosticsOutputRoot,
          appVersion
        ).general.developerMode
      });
    };

    const openProfileWindow = (
      profileId: string,
      revealRepoId?: string,
      revealWorktreeId?: string,
      revealBranch?: BranchReveal
    ): boolean => {
      const profile = profiles.get(profileId);
      if (profile === null) return false;
      profiles.switch(profileId); // record last-used (boot + activate default)
      rescanInBackground(profile);
      const wasOpen = windows.has(profileId);
      if (revealRepoId !== undefined) {
        const reveal: Reveal = {
          repoId: revealRepoId,
          worktreeId: revealWorktreeId ?? null,
          branch: revealBranch ?? null
        };
        if (wasOpen) emitEvent("ui:revealRepo", { profileId, ...reveal });
        else pendingReveals.set(profileId, reveal);
      }
      const opened = windows.open(profileId);
      if (opened.created) {
        diagnostics.attachWindow(opened.window, profileId);
        // The Window menu lists open profile windows off macOS.
        opened.window.once("closed", () => refreshMenu());
        if (startupCpuWindowPending) {
          startupCpuWindowPending = false;
          startupCpu?.attachFirstWindow(opened.window);
        }
      }
      refreshMenu();
      return true;
    };

    registerProfileHandlers(bus, profiles, {
      onChanged: (profile) => {
        syncProfileAppearance(profile.id);
        refreshMenu();
      },
      openWindow: openProfileWindow,
      onReordered: () => refreshMenu(),
      onDeleted: (deletedProfileId, activeProfileId) => {
        // A renderer's profile binding is immutable, so it cannot survive the
        // row it represents. Drop ephemeral selections/reveals and close it.
        closeContributionsWindow(deletedProfileId);
        contributionService.abortProfile(deletedProfileId);
        pendingReveals.delete(deletedProfileId);
        profileScans.abort(deletedProfileId);
        prService.invalidatePendingWrites();
        openPrService.invalidatePendingWrites();
        stackHistory.forgetProfile(deletedProfileId);
        activeWorktreeId = survivingActiveWorktreeId(db, activeWorktreeId);
        if (windows.close(deletedProfileId)) {
          openProfileWindow(activeProfileId);
        }
        // Profile ids are slugged from names and recycle, so a window left
        // bound to this one would be adopted by the next profile that slugs
        // the same. Hand the borrowers back to the app default.
        for (const window of BrowserWindow.getAllWindows()) {
          if (!windowAppearances.borrows(window, deletedProfileId)) continue;
          windowAppearances.inherit(window, null);
          syncWindowAppearance(window);
        }
      },
      consumeReveal: (profileId) => {
        const reveal = pendingReveals.get(profileId) ?? null;
        pendingReveals.delete(profileId);
        return reveal;
      }
    });

    // Profile avatars: the email domain's icon, asked once and cached.
    const domainIcons = new DomainIconStore(db, {
      transport: new FetchIconTransport(fetchImage),
      onChanged: (set) => emitEvent("profile:domainIconsChanged", set)
    });
    bus.register("profile:domainIcons", (req) => {
      if (typeof req?.domain !== "string") {
        return err({ kind: "validation", code: "domain_invalid", message: "A domain is required" });
      }
      return ok(domainIcons.read(req.domain, { refresh: req.refresh === true }));
    });
    registerRepoHandlers(
      bus,
      indexer,
      profiles,
      refresher,
      () =>
        settingsSnapshot(settings, diagnosticsOutputRoot, appVersion).general
          .searchAllProfiles
    );
    registerGitRuntimeHandlers(bus, settings);
    registerSshHostTrustHandlers(bus, new SshHostTrustService({
      allowed: (kind, hostname) => forgeHosts.kindFor(hostname).kind === kind && forgeHosts.isEnabled(hostname).enabled
    }));
    // Folders that may not exist yet: the wizard's "I do not have any" and
    // Clone or Fork on a profile with no folder. Main creates one only by a
    // suggested name under home or a path the folder picker returned.
    const newRoots = new NewRootService(profiles, () => app.getPath("home"));
    const newRootHooks = {
      service: newRoots,
      rootsChanged: () => emitEvent("profile:changed", profiles.snapshot()),
      scanExisting: (profileId: string) => {
        const profile = profiles.get(profileId);
        if (profile === null) return;
        void indexer
          .rescanProfile(profile)
          .then(() => emitEvent("repo:changed", { profileId }))
          .catch((cause: unknown) => {
            logMain("warn", "repo", "scan of a newly added folder failed:", cause);
          });
      }
    };
    const repoSearchHandlers = registerRepoSearchHandlers(bus, {
      profiles,
      indexer,
      newRoots,
      home: () => app.getPath("home")
    });
    registerWorktreeHandlers(bus, stateService, db, refresher, execGit, (id) => {
      activeWorktreeId = id;
    });
    registerSparseCheckoutHandlers(
      bus,
      db,
      execGit,
      worktreeOperations,
      refresher,
      checkoutCostTracker
    );
    // Every probe also counts the branch against its fork's source, from the
    // stored forge identity — never a forge call — so the sidebar, the header
    // chip and Pull's accent share one number (worktree_state, 0038).
    stateService.setForkSourceProbe(
      createForkSourceProbe(execGit, (repoId) => {
        const identity = identityService.read([repoId]).get(repoId);
        return identity?.parent === undefined
          ? null
          : {
              hostname: identity.hostname,
              nameWithOwner: identity.parent.nameWithOwner
            };
      })
    );
    const visibleRefresher = new VisibleWorktreeRefresher({
      db,
      state: stateService,
      emit: {
        worktreeChanged: (worktreeId) =>
          emitEvent("worktree:changed", { worktreeId }),
        graphChanged: (repoId) => emitEvent("graph:changed", { repoId }),
        repoChanged: (profileId, repoIds) =>
          emitEvent("repo:changed", { profileId, repoIds })
      },
      isFocused: () => BrowserWindow.getFocusedWindow() !== null,
      statusCostMs: (worktreeId) =>
        checkoutCostTracker.getLastStatusDurationMs(worktreeId)
    });
    bus.register("worktree:reportVisible", (req, ctx) => {
      if (ctx.webContentsId !== undefined) {
        visibleRefresher.report(ctx.webContentsId, req.worktreeIds);
        remoteTipChecker.report(ctx.webContentsId, req.worktreeIds);
      }
      return ok(null);
    });
    registerWorktreeLifecycleHandlers(bus, db, indexer, settings, stateService, worktreeOperations);
    // PWRGIT_E2E_TRASH_DIR (e2e seam): move removed folders into a test
    // directory instead of the machine's Trash.
    const e2eTrashDir = app.isPackaged
      ? undefined
      : process.env["PWRGIT_E2E_TRASH_DIR"];
    const trashFolder =
      e2eTrashDir === undefined || e2eTrashDir === ""
        ? (path: string) => shell.trashItem(path)
        : trashIntoDirectory(e2eTrashDir);
    const repoRemovalHandlers = registerRepoRemovalHandlers(bus, {
      db,
      git: execGit,
      indexer,
      state: stateService,
      lockRepoForRemoval: (repoId) => remoteTipChecker.lockForRemoval(repoId),
      operations: worktreeOperations,
      sizeWorkerModule: pruneSizeWorker,
      trash: trashFolder
    });
    registerConsolidationHandlers(bus, {
      db,
      git: execGit,
      indexer,
      operations: worktreeOperations,
      trash: trashFolder,
      readIdentity: (id) => identityService.read([id]).get(id),
      hostsForRemotes: () => forgeHosts.overrides(),
      lockRepoForRemoval: (repoId) => remoteTipChecker.lockForRemoval(repoId)
    });
    registerBranchHandlers(
      bus,
      db,
      indexer,
      refresher,
      worktreeOperations,
      settings,
      openPrService,
      (repoId) => identityService.read([repoId]).get(repoId),
      () => forgeHosts.overrides(),
      (repoId, candidates) =>
        identityService.ensureRemoteIdentities(repoId, candidates)
    );
    registerTagHandlers(bus, db);
    const refreshIdentity = (
      repoId: string,
      options: { force?: boolean } = {}
    ): void => {
      // Fetch carries no forge visibility. Ask separately in the background;
      // IdentityService skips fresh rows and concurrent lookups of this repo.
      // A remote edit passes `force`, because the thing that changed is one of
      // the facts the stored row holds.
      const repo = indexer.getRepo(repoId);
      if (repo === null) return;
      void identityService
        .refresh([repo], options)
        .then((changed) => {
          if (changed.length > 0) {
            emitEvent("repo:identityChanged", {
              profileId: repo.profileId,
              identities: changed
            });
          }
        })
        .catch((cause: unknown) => {
          logMain("debug", "forge", "post-fetch identity refresh failed:", cause);
        });
    };
    registerCloneHandlers(bus, cloneService, refreshIdentity, newRootHooks);
    // The sync menu's "Check tags after sync", read at each sync.
    tagAutoChecksFor(db).afterSyncWhen(
      () => settings.get().general?.tagCheckAfterSync ?? GENERAL_DEFAULTS.tagCheckAfterSync
    );
    const autoFetchCoordinator = new AutoFetchCoordinator();
    // Active signed-in forge account per host (structured as a list so future
    // user-configured tracked accounts / bot personas append cleanly here).
    const trackedAuthorsForHost = (host: string): readonly string[] => {
      const canonical = canonicalForgeHostname(host) ?? host.trim().toLowerCase();
      const login = forgeHostsView.rows().find((row) => row.host === canonical)?.account;
      return login === undefined ? [] : [login];
    };
    const {
      tipChecker: remoteTipChecker,
      readOriginHead,
      invalidateDiscoveryCache
    } = registerRemoteHandlers(
      bus,
      db,
      refresher,
      worktreeOperations,
      indexer,
      refreshIdentity,
      (repoId) => identityService.read([repoId]).get(repoId),
      () => forgeHosts.overrides(),
      async (identity, nameWithOwner) => {
        // The same off switch every other forge read honours.
        if (!forgeHosts.isEnabled(identity.hostname).enabled) return null;
        const provider = forges.get(identity.host, identity.hostname);
        return provider === null ? null : provider.viewRepo(nameWithOwner);
      },
      () => BrowserWindow.getFocusedWindow() !== null,
      (repoId, candidates) =>
        identityService.ensureRemoteIdentities(repoId, candidates),
      autoFetchCoordinator,
      trackedAuthorsForHost
    );
    const forkService = new ForkService(
      execGit,
      indexer,
      profiles,
      forges,
      cloneService,
      forgeStatus,
      // Only the checkout-rewiring path reads it, and only to classify the
      // remotes a checkout already has. Same map, same reason as
      // `IdentityService`: a hostname is not evidence of which forge runs on
      // it, and without it a self-managed instance reads as `other`.
      () => forgeHosts.overrides(),
      readOriginHead
    );
    registerForkHandlers(bus, forkService, identityService, indexer, refresher, newRootHooks);
    const bulkSyncHandlers = registerBulkSyncHandlers(
      bus,
      db,
      refresher,
      worktreeOperations,
      indexer,
      refreshIdentity,
      (profileId) => void rootDiscovery.check(profileId),
      {
        enabled: () =>
          settings.get().general?.syncForksOnBulkPull ??
          GENERAL_DEFAULTS.syncForksOnBulkPull,
        readIdentity: (repoId) => identityService.read([repoId]).get(repoId),
        hostsForRemotes: () => forgeHosts.overrides(),
        ensureRemoteIdentities: (repoId, candidates) =>
          identityService.ensureRemoteIdentities(repoId, candidates),
        trackedAuthorsForHost,
        onRemoteRefsChanged: invalidateDiscoveryCache
      },
      autoFetchCoordinator,
      remoteTipChecker
    );
    const pruneHandlers = registerPruneHandlers(
      bus,
      db,
      execGit,
      indexer,
      refresher,
      worktreeOperations,
      pruneSizeWorker
    );
    const maintenanceHandlers = registerMaintenanceHandlers(
      bus, db, execGit, worktreeOperations, indexer, prService, Date.now,
      async (repoId, repoPath) => (await stateService.resolveDefaultBranch(repoId, repoPath)).name || null,
      async repoId => {
        const repo = indexer.getRepo(repoId);
        if (!repo) return;
        const git = new StackGit(stackReader.runner, repo.path);
        try {
          if (!await git.output(["for-each-ref", "--count=1", "refs/pwrgit/undo/"])) return;
          const { commonDir, store } = await stackReader.location(repo);
          await store.withOperationLock(commonDir, () => expireStackUndo(git, Date.now()));
        } catch (error) {
          logMain("warn", "stack", "Could not expire stack undo refs", error);
        }
      }
    );
    const invalidateGraphLanes = registerGraphHandlers(bus, db, stateService);
    observeEvent("graph:changed", ({ repoId }) => invalidateGraphLanes(repoId));
    observeEvent("pr:changed", ({ repoId }) => invalidateGraphLanes(repoId));
    registerChangesHandlers(bus, db, refresher, worktreeOperations);
    registerRepositorySetupHandlers(bus, db, worktreeOperations, () => forgeHosts.overrides());
    registerOperationHandlers(bus, db, refresher, worktreeOperations);
    registerSubmoduleHandlers(bus, db);
    const fileInsightHandlers = registerFileInsightHandlers(bus, db);
    registerStashHandlers(bus, db, refresher, worktreeOperations);
    registerRebaseHandlers(bus, db, refresher, worktreeOperations);
    const identityHandles = registerCommitIdentityHandlers(bus, db, {
      git: execGit,
      reminderEnabled: () =>
        settingsSnapshot(settings, diagnosticsOutputRoot, appVersion).general
          .gitIdentityReminder,
      windowAlive: (id) => {
        const contents = webContents.fromId(id);
        return contents !== undefined && !contents.isDestroyed();
      },
      emitChanged: () => emitEvent("identity:changed", {}),
      folderSyncEnabled: () =>
        settingsSnapshot(settings, diagnosticsOutputRoot, appVersion).general
          .gitIdentityByFolder,
      setFolderSyncEnabled: (enabled) => {
        settings.update({ general: { ...settings.get().general, gitIdentityByFolder: enabled } });
        emitEvent("settings:changed", settingsSnapshot(settings, diagnosticsOutputRoot, appVersion));
      }
    });
    // "Match Git to each profile" follows the profiles: an edit to an email,
    // author name or folders rewrites the includes (a no-op when nothing an
    // include carries moved), and launch repairs an include a later
    // `[user]` section has shadowed.
    let folderResync: ReturnType<typeof setTimeout> | null = null;
    observeEvent("profile:changed", () => {
      if (folderResync !== null) clearTimeout(folderResync);
      folderResync = setTimeout(() => {
        folderResync = null;
        void identityHandles.resyncFolders();
      }, 300);
    });
    void identityHandles.resyncFolders();
    // Asked of git rather than parsed out of ~/.gitconfig: the first-run seed
    // above is not section-aware and does not follow `include`, and the wizard
    // puts this value on screen as what commits will carry.
    bus.register("git:readIdentity", async () =>
      ok(await readEffectiveGitIdentity(execGit))
    );
    registerDialogHandlers(bus, { onPicked: (paths) => newRoots.rememberPicked(paths) });
    registerClipboardHandlers(bus);
    registerShellHandlers(bus);
    const changeRequestHandlers = registerChangeRequestHandlers(
      bus,
      openPrService,
      {
        // A fetched head is a new remote-tracking ref; index it so ⌘K and the
        // refs browser find the branch rather than the bare change request.
        onHeadFetched: async (repoId) => {
          invalidateDiscoveryCache(repoId);
          await indexer.refreshRepoRemoteBranches(repoId);
        }
      }
    );
    const githubHandlers = registerGitHubHandlers(
      bus,
      prService,
      commitAuthorIdentityService,
      forgeStatus,
      forgeHostsView,
      (repoId) => changeRequestHandlers.refreshInBackground(repoId, "scheduled"),
      (repoId) => changeRequestHandlers.refreshInBackground(repoId, "user", true)
    );
    // A branch whose upstream is gone almost always had its PR merged; ask
    // again now rather than leave an open chip beside "gone" until the repo
    // sweep's TTL comes round (see gone-pr-refresh.ts).
    // Signing in from Settings › Forges and Setup › Forges: drives the CLI's
    // own login and judges success by the same refresh the pane's Re-check
    // runs. Off under the E2E fixture, which must never reach a real account.
    const forgeSignIn = new ForgeSignInService({
      refresh: () => forgeHostsView.refresh(),
      readStatus: () => forgeStatus.list(),
      accountFor: (host) => forgeHostsView.rows().find((row) => row.host === host)?.account,
      accountsFor: (host) => {
        const row = forgeHostsView.rows().find((entry) => entry.host === host);
        return row?.accounts?.map((entry) => entry.login) ?? (row?.account === undefined ? [] : [row.account]);
      },
      hostSwitch: (host) =>
        forgeHosts.kindFor(host).kind === null
          ? "unknown"
          : forgeHosts.isEnabled(host).enabled
            ? "on"
            : "off",
      emit: (event) => emitEvent("forge:signInChanged", event),
      enabled: fixtureServices === null
    });
    registerForgeSignInHandlers(bus, forgeSignIn);
    const gonePrRefresh = createGonePrRefresh(githubHandlers.refreshBranches);
    stateService.onUpstreamGone(({ repoId, branch, firstSeen }) => {
      if (prService.cachedBranchPr(repoId, branch)?.state !== "open") return;
      gonePrRefresh.queue(repoId, branch, firstSeen);
    });
    registerSearchStatusHandlers(bus, db);
    const contributionService = new ContributionService(db, forgeHosts);
    registerContributionHandlers(bus, contributionService);
    registerSettingsHandlers(bus, settings, {
      diagnosticsOutputRoot,
      appVersion,
      onChanged: (snapshot) => {
        appearance.setTheme(snapshot.general.theme);
        emitEvent("settings:changed", snapshot);
        diagnostics.sync();
        refreshMenu(); // Developer Mode toggles View-menu items live
        // A host switch is an input to the probe and to the identity gate; a
        // theme toggle is neither. The signature tells them apart, and costs
        // nothing when it has not moved — without it a theme toggle re-reads
        // `origin` for every repository in the profile, because a repo on a
        // switched-off host has no row for the TTL to suppress.
        onForgeTargetsMaybeMoved();
      }
    });
    registerLocalAgentHandlers(bus, mcpPolicy, () => {
      emitEvent("localAgents:changed", mcpPolicy.snapshot());
    });
    // The loopback listener stays off until the operator turns it on: it is a
    // standing grant on their repositories, not a default.
    const mcpPolicyFile = join(app.getPath("userData"), "mcp-policy.json");
    const consent = new ConsentBroker(mcpPolicy, () =>
      openAuxiliaryWindow(createConsentWindow)
    );
    consent.register(bus);
    const agentAccess = new AgentAccessService({
      desktopVersion: app.getVersion(),
      ...(!app.isPackaged && process.env["PWRGIT_E2E_AGENT_ACCESS"] === "1" ? {
        endpoint: process.platform === "win32" ? `\\\\.\\pipe\\pwrgit-e2e-${process.pid}` : join(app.getPath("userData"), "mcp.sock")
      } : {}),
      appBackend: createAppBackend(db, profiles, indexer, bus, hostname => ({
        kind: forgeHosts.kindFor(hostname).kind,
        enabled: forgeHosts.isEnabled(hostname).enabled
      })),
      runner: createDesktopMcpRunner(execGit),
      policyFile: mcpPolicyFile,
      requestConsent: consent.request,
      saveEnabled: (enabled) => settings.update({ localAgentAccessEnabled: enabled }),
      onChanged: () => {
        emitEvent("agentAccess:changed", agentAccess.status());
        try {
          emitEvent("localAgents:changed", mcpPolicy.snapshot());
        } catch (cause) {
          // An unreadable policy must still deny agent requests. A status
          // broadcast should never let that failure prevent desktop startup.
          if (!(cause instanceof McpAccessError)) throw cause;
          logMain("warn", "agent-access", "Unable to read local agent policy", cause.message);
        }
      }
    });
    app.on("will-quit", () => void agentAccess.dispose());
    registerAgentAccessHandlers(bus, agentAccess);
    if (settings.get().localAgentAccessEnabled === true) await agentAccess.setEnabled(true);
    registerIpc(bus, {
      onRendererReleased: (webContentsId) => {
        githubHandlers.releaseWebContents(webContentsId);
        repoRemovalHandlers.releaseWebContents(webContentsId);
        fileInsightHandlers.releaseWebContents(webContentsId);
        repoSearchHandlers.releaseWebContents(webContentsId);
        visibleRefresher.releaseWebContents(webContentsId);
        remoteTipChecker.releaseWebContents(webContentsId);
      },
      onWebContentsDestroyed: (webContentsId) => {
        bulkSyncHandlers.releaseWebContents(webContentsId);
        maintenanceHandlers.releaseWebContents(webContentsId);
        pruneHandlers.releaseWebContents(webContentsId);
      }
    });
    const quitDrain = createQuitDrain({
      onDeadline: (remainingMs) => diagnostics.limitTraceShutdown(remainingMs),
      stop: async () => {
        await Promise.allSettled([
          Promise.resolve().then(() => diagnostics.shutdown()),
          Promise.resolve().then(() => startupCpu?.stop())
        ]);
      },
      // Quit in one pass when there is no diagnostics work to flush.
      hasPendingWork: () =>
        diagnostics.hasPendingWork() ||
        startupCpu?.isRecording() === true,
      // The drain re-issues this from a macrotask (quit-retry.ts), which is
      // what lets Electron finish the quit; the exit is only a safety net.
      resumeQuit: () =>
        quitWithExitFailSafe(app, {
          afterMs: 500,
          warn: (message) => logMain("warn", "app", message)
        }),
      warn: (message, error) => logMain("warn", "diagnostics", message, error)
    });
    // Flush while renderer windows (and their inspector targets) still exist.
    app.on("before-quit", (event) => quitDrain.beforeQuit(event));
    // An OS shutdown exits within seconds; finish the flush inside that, so
    // the quit still reaches will-quit and quit instead of the exit.
    systemShutdown.beforeQuit(() => quitDrain.hurry(SYSTEM_SHUTDOWN_FLUSH_MS));
    registerAppUpdateHandlers(bus);
    settings.onWrite(() => {
      handleUpdateSelectionChange();
    });
    initAutoUpdater({
      beforeQuitAndInstall: () => quitDrain.flushForUpdate(),
      resolveSelection: () =>
        resolveUpdateSelection(settings.get().updates, appVersion)
    });

    // The refresher only speaks up when the *coarse* state moved, which a
    // .gitignore edit need not do even as it empties the change list — so the
    // active worktree also gets its status compared entry by entry.
    const announceChangeSetMoves = createChangeSetAnnouncer({
      watch: new ChangeSetWatch(execGit, (worktreeId, durationMs, failed) =>
        checkoutCostTracker.recordChangeSetDuration(worktreeId, durationMs, failed)
      ),
      pathOf: (worktreeId) =>
        (
          db
            .prepare("SELECT path FROM worktrees WHERE id = ?")
            .get(worktreeId) as { path: string } | undefined
        )?.path ?? null,
      run: (worktreeId, operation) =>
        worktreeOperations.run(worktreeId, operation),
      announce: (worktreeId) => emitEvent("changes:changed", { worktreeId }),
      onError: (cause) =>
        logMain("error", "changes", "change-set watch failed:", cause)
    });
    // refs/stash and its reflog live in the repository's common Git dir. A
    // terminal can add/drop a stash from another linked worktree without
    // changing this checkout's status, so status watching alone cannot keep
    // the repository stack fresh.
    const announceStashMoves = createStashAnnouncer({
      watch: new StashWatch(execGit),
      repoOf: (worktreeId) =>
        (
          db
            .prepare(
              // A missing nested checkout would run Git in its parent repo.
              `SELECT w.repo_id AS repoId, w.path AS path
               FROM worktrees w WHERE w.id = ? AND w.missing = 0`
            )
            .get(worktreeId) as
            | { repoId: string; path: string }
            | undefined
        ) ?? null,
      run: (repoId, operation) =>
        worktreeOperations.runRepository(repoId, operation),
      announce: (repoId) => emitEvent("stash:changed", { repoId }),
      onError: (cause) =>
        logMain("error", "stash", "stash watch failed:", cause)
    });
    // The selected worktree's poll and focus refresh each run two full
    // `git status` reads (state, then the -uall change-set look). For a
    // checkout whose status takes 16s, every 15s is two cores' worth of
    // battery; the budget stretches the poll's gap to ~10x the measured cost
    // of both reads together (CheckoutCostTracker.getActiveRefreshCostMs).
    // Regaining focus is the user coming back to look, so it is held back
    // only while a read is still running (factor 1), never for the full gap.
    const activeStatusBudget = createActiveStatusBudget({
      tracker: checkoutCostTracker,
      lastReadAt: (worktreeId) => {
        const updated = stateService.getCached(worktreeId)?.updatedAt;
        return updated === undefined ? null : Date.parse(updated);
      }
    });
    const refreshActive = (trigger: "poll" | "focus"): void => {
      const id = activeWorktreeId;
      if (id === null) return;
      withResourceSource("active-refresh", () => {
        const admitted = trigger === "focus"
          ? activeStatusBudget.tryStart(id, 1)
          : activeStatusBudget.tryStart(id);
        if (admitted) {
          void refresher.refreshWorktree(id);
          announceChangeSetMoves(id);
        }
        announceStashMoves(id);
      });
    };
    app.on("browser-window-focus", () => {
      refreshActive("focus");
      remoteTipChecker.focus();
      refreshMenu();
    });
    const activeStatePoll = setInterval(() => {
      if (BrowserWindow.getFocusedWindow() !== null) refreshActive("poll");
    }, 15_000);
    // The rows on screen, not just the selected one: a round every 5s decides
    // what is due (see VisibleWorktreeRefresher) and is usually a few stats.
    const visibleStatePoll = setInterval(() => {
      remoteTipChecker.tick();
      void withResourceSource("visible-refresh", () => visibleRefresher.tick()).catch((cause: unknown) =>
        logMain("warn", "state", "visible-row refresh failed:", cause)
      );
    }, 5_000);
    // "Recent" is your own commits across every repo, not just the rows on
    // screen (WorktreeStateService.sweepAuthored). Once soon after launch,
    // then every 15 minutes; a sweep still running skips the next tick.
    let authoredSweeping = false;
    const sweepAuthored = (): void => {
      if (authoredSweeping) return;
      authoredSweeping = true;
      void withResourceSource("authored-sweep", () => stateService.sweepAuthored())
        .then((moved) => {
          for (const [profileId, repoIds] of moved) {
            emitEvent("repo:changed", { profileId, repoIds });
          }
        })
        .catch((cause: unknown) =>
          logMain("warn", "state", "authored-commit sweep failed:", cause)
        )
        .finally(() => {
          authoredSweeping = false;
        });
    };
    const authoredSweepStart = setTimeout(sweepAuthored, 15_000);
    const authoredSweepPoll = setInterval(sweepAuthored, 15 * 60_000);
    app.on("before-quit", () => {
      clearTimeout(authoredSweepStart);
      clearInterval(authoredSweepPoll);
      clearTimeout(rootDiscoveryStart);
      clearInterval(rootDiscoveryPoll);
      clearInterval(activeStatePoll);
      clearInterval(visibleStatePoll);
      remoteTipChecker.stop();
      gonePrRefresh.stop();
      githubHandlers.stop();
      forgeSignIn.dispose();
      contributionService.stop();
      appearance.dispose();
    });

    // Boot into the last-used profile's window (its rescan kicks off inside).
    const activeId = profiles.getActiveId();
    if (activeId !== null) await diagnostics.prepareFirstRendererTrace();
    void diagnostics.sync();
    if (activeId !== null) openProfileWindow(activeId);
    refreshMenu();

    // Migrations 0019/0022 could not populate Git-derived rows in SQL, so both
    // derived branch tables (remote-only and local-only) are filled here.
    // Repair only repos that have never been attempted, after opening the first
    // window. The active profile's normal rescan owns its root-discovered
    // repos, so exclude only those scan rows. Manual repos still need this.
    setImmediate(() => {
      void indexer
        .hydrateRemoteBranches({ excludeScannedProfileId: activeId })
        .then(({ refreshed, failed }) => {
          if (refreshed === 0 && failed === 0) return;
          logMain(
            failed === 0 ? "info" : "warn",
            "scan",
            `hydrated missing branch index for ${refreshed} repos` +
              (failed === 0 ? "" : `; ${failed} failed`)
          );
        })
        .catch((cause) =>
          logMain("error", "scan", "branch-index hydration failed:", cause)
        );
    });

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        const lastActive = profiles.getActiveId();
        if (lastActive !== null) openProfileWindow(lastActive);
      }
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
