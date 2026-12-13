import { createRoot, type Root } from "react-dom/client";
import {
  DIAGNOSTICS_DEFAULTS,
  EXPERIMENTAL_DEFAULTS,
  GENERAL_DEFAULTS,
  ok,
  resolveUpdateSelection,
  type AgentConsentPrompt,
  type AppSettingsSnapshot,
  type WindowFrameState
} from "@pwrgit/shared";
import "../../../src/renderer/src/styles/app.css";
import { AuxiliaryTitleBar } from "../../../src/renderer/src/features/chrome/AuxiliaryTitleBar";
import { AppDocumentWindow } from "../../../src/renderer/src/features/documents/AppDocumentWindow";
import { LogsWindow } from "../../../src/renderer/src/features/logs/LogsWindow";
import { AgentConsentWindow } from "../../../src/renderer/src/features/settings/AgentConsentWindow";
import { SettingsWindow } from "../../../src/renderer/src/features/settings/SettingsWindow";
import { ContributionsWindow } from "../../../src/renderer/src/features/contributions/ContributionsWindow";
import { contributionLedgerFixture } from "../../../src/renderer/src/features/contributions/contribution-fixture";
import { RootErrorFallback } from "../../../src/renderer/src/features/shell/ErrorFallbacks";
import {
  __resetWindowFrameForTests,
  startWindowFrameSync
} from "../../../src/renderer/src/lib/window-frame";

export type ChromeScene =
  | "settings"
  | "logs"
  | "document"
  | "contributions"
  | "consent"
  | "narrow-strip"
  | "root-error";

export type PlatformKind = "linux" | "win32" | "darwin";
export type ThemeKind = "dark" | "light";

export type SceneMeasure = {
  viewportWidth: number;
  titlebarHeight: number;
  gutterWidth: number;
  brandLeft: number | null;
  breadcrumbRight: number | null;
  detailRight: number | null;
  controlsLeft: number | null;
  controlsRight: number | null;
  controlSizes: Array<{ label: string; width: number; height: number; right: number }>;
  rootAfterBorderTopWidth: string;
  rootAfterContent: string;
  titlebarBg: string;
  sidebarBg: string;
};

const DEMO_SETTINGS: AppSettingsSnapshot = {
  general: GENERAL_DEFAULTS,
  experimental: EXPERIMENTAL_DEFAULTS,
  diagnostics: DIAGNOSTICS_DEFAULTS,
  updates: resolveUpdateSelection(undefined, "0.76.1"),
  forges: { hosts: {} },
  diagnosticsEnv: {
    heapMonitorForcedOn: false,
    hotCpuProfilingForcedOn: false,
    startupCpuProfilingForcedOn: false
  },
  diagnosticsOutputRoot: "/home/demo/.config/PwrGit/diagnostics"
};

const DEMO_CONSENT: AgentConsentPrompt = {
  requestId: "req-demo-1",
  clientName: "Atlas Code Agent",
  sessionName: "Atlas Code Agent — local session",
  roles: [
    {
      id: "builtin.local-reader",
      name: "Local reader",
      description: "Read bounded repositories and clone into approved folders.",
      builtIn: true,
      permissions: ["repository.roots.read", "repository.checkout.locate", "repository.clone"],
      repositoryRoots: ["/home/demo/projects/orbit", "/home/demo/projects/beacon"]
    }
  ]
};

const DEMO_LEDGER = contributionLedgerFixture("complete");

let currentPlatformValue: PlatformKind = "linux";
let currentMaximized = false;
let pushFrameState: ((state: WindowFrameState) => void) | undefined;
let profileName = "Work — Very Long Contrived Organization Workspace Name";

const bridge = {
  profileId: null,
  get platform() {
    return currentPlatformValue;
  },
  appearance: { theme: "dark", resolvedTheme: "dark" },
  getAppMenuModel: async () => [],
  popupAppMenu: () => undefined,
  runWindowControl: async () => undefined,
  readWindowFrameState: async () => ({ maximized: currentMaximized }),
  onWindowFrameState: (handler: (state: WindowFrameState) => void) => {
    pushFrameState = handler;
    return () => {
      if (pushFrameState === handler) pushFrameState = undefined;
    };
  },
  dispatch: async (name: string) => {
    if (name === "settings:read") return ok(DEMO_SETTINGS);
    if (name === "appearance:read") return ok({ theme: "dark", resolvedTheme: "dark" });
    if (name === "app:readProcessIds") {
      return ok({
        line: "main=4201 gpu=4208 renderer=4215 utility=4222",
        diagnosticsText: "PwrGit 0.76.1 (demo)"
      });
    }
    if (name === "profile:list") {
      return ok({
        activeProfileId: "demo-profile",
        profiles: [
          {
            id: "demo-profile",
            name: profileName,
            email: "demo@example.test",
            mono: "W",
            roots: [],
            onboardingCompleted: true,
            showInMenu: true
          }
        ]
      });
    }
    if (name === "forge:status") return ok({ forges: [] });
    if (name === "forge:hosts") {
      return ok({
        hosts: [{ kind: "github", host: "github.com", enabled: true, account: "demo-user" }],
        overrides: {}
      });
    }
    if (name === "identity:machine") {
      return ok({
        outside: { kind: "configured", author: { name: "Demo User", email: "demo@example.test" }, committer: { name: "Demo User", email: "demo@example.test" } },
        config: [],
        globalFile: "/home/demo/.gitconfig",
        notice: false
      });
    }
    if (name === "identity:folders") {
      return ok({
        enabled: false,
        globalFile: "/home/demo/.gitconfig",
        machine: { kind: "configured", author: { name: "Demo User", email: "demo@example.test" }, committer: { name: "Demo User", email: "demo@example.test" } },
        profiles: []
      });
    }
    if (name === "gitManaged:status") {
      return ok({
        supported: true,
        bundledVersion: "2.56.0",
        track: "latest",
        tracks: { latest: null, prerelease: null },
        latest: null,
        needsAppUpdate: null,
        checkedAt: null,
        checkError: null,
        builds: [],
        selected: null,
        previous: null,
        inUse: false,
        selectedError: null,
        progress: null
      });
    }
    if (name === "logs:read") {
      return ok({
        logFilePath: "/home/demo/.config/PwrGit/logs/main.log",
        truncated: false,
        entries: [
          {
            sequence: 1,
            level: "info",
            line: "[2026-12-13T11:12:00.000Z] [INFO] (app) PwrGit 0.76.1 starting pid=4201"
          }
        ]
      });
    }
    if (name === "app:readDocument") {
      return ok({
        kind: "third-party-notices",
        title: "Third-Party Notices",
        content: "Contrived third-party notice text for layout verification."
      });
    }
    if (name === "agentAccess:consentRead") return ok(DEMO_CONSENT);
    if (name === "contribution:ledger-hosts") return ok([]);
    if (name === "contribution:ledger-verify") {
      return ok({ identity: DEMO_LEDGER.identity, ledger: DEMO_LEDGER });
    }
    if (name.startsWith("contribution:ledger-")) return ok(DEMO_LEDGER);
    if (name === "repo:hiddenList" || name === "remote:activities") return ok([]);
    if (name === "app:readUpdateStatus") return ok({ status: "idle" });
    return ok(null);
  },
  on: () => () => undefined
};

(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;

let root: Root | null = null;

function mountScene(opts: {
  scene: ChromeScene;
  platform: PlatformKind;
  theme?: ThemeKind;
  maximized?: boolean;
  detail?: string;
}): void {
  root?.unmount();
  root = null;
  currentPlatformValue = opts.platform;
  currentMaximized = opts.maximized ?? false;
  if (opts.detail !== undefined) profileName = opts.detail;

  document.documentElement.dataset["platform"] = opts.platform;
  if (opts.theme === "light") {
    document.documentElement.dataset["theme"] = "light";
  } else {
    delete document.documentElement.dataset["theme"];
  }

  __resetWindowFrameForTests();
  if (opts.platform === "linux") {
    startWindowFrameSync("linux");
    pushFrameState?.({ maximized: currentMaximized });
  }

  const container = document.getElementById("root")!;
  root = createRoot(container);

  switch (opts.scene) {
    case "settings":
      window.location.hash = "#settings?page=diagnostics";
      root.render(<SettingsWindow />);
      break;
    case "logs":
      window.location.hash = "#logs";
      root.render(<LogsWindow />);
      break;
    case "document":
      window.location.hash = "#document-third-party-notices";
      root.render(<AppDocumentWindow kind="third-party-notices" />);
      break;
    case "contributions":
      window.location.hash = "#contributions?profile=demo-profile";
      root.render(<ContributionsWindow profileId="demo-profile" />);
      break;
    case "consent":
      window.location.hash = "#agent-consent";
      root.render(<AgentConsentWindow />);
      break;
    case "narrow-strip":
      root.render(
        <div className="document-window">
          <AuxiliaryTitleBar
            section="Local Agents"
            title="Extremely Long Auxiliary Window Breadcrumb Title That Must Truncate Cleanly"
            platform={opts.platform}
          />
        </div>
      );
      break;
    case "root-error":
      root.render(
        <RootErrorFallback error={new Error("Simulated crash")} showLogs />
      );
      break;
  }
}

function measure(): SceneMeasure {
  const titlebar = document.querySelector<HTMLElement>(".titlebar");
  const gutter = document.querySelector<HTMLElement>(".titlebar__gutter");
  const brand = document.querySelector<HTMLElement>(".titlebar__brand");
  const breadcrumb = document.querySelector<HTMLElement>(".auxiliary-titlebar__breadcrumb");
  const detail = document.querySelector<HTMLElement>(".auxiliary-titlebar__detail");
  const controls = document.querySelector<HTMLElement>(".titlebar__controls");
  const buttons = [
    ...document.querySelectorAll<HTMLButtonElement>(".titlebar__controls .titlebar__control")
  ].map((btn) => {
    const rect = btn.getBoundingClientRect();
    return {
      label: btn.getAttribute("aria-label") ?? "",
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      right: Math.round(rect.right * 10) / 10
    };
  });

  const rootEl = document.getElementById("root")!;
  const afterStyle = getComputedStyle(rootEl, "::after");
  const rootStyle = getComputedStyle(document.documentElement);

  return {
    viewportWidth: window.innerWidth,
    titlebarHeight: titlebar ? Math.round(titlebar.getBoundingClientRect().height) : 0,
    gutterWidth: gutter ? Math.round(gutter.getBoundingClientRect().width) : 0,
    brandLeft: brand ? Math.round(brand.getBoundingClientRect().left) : null,
    breadcrumbRight: breadcrumb ? Math.round(breadcrumb.getBoundingClientRect().right * 10) / 10 : null,
    detailRight: detail ? Math.round(detail.getBoundingClientRect().right * 10) / 10 : null,
    controlsLeft: controls ? Math.round(controls.getBoundingClientRect().left * 10) / 10 : null,
    controlsRight: controls ? Math.round(controls.getBoundingClientRect().right * 10) / 10 : null,
    controlSizes: buttons,
    rootAfterBorderTopWidth: afterStyle.borderTopWidth,
    rootAfterContent: afterStyle.content,
    titlebarBg: titlebar ? getComputedStyle(titlebar).backgroundColor : "",
    sidebarBg: rootStyle.getPropertyValue("--bg-sidebar").trim()
  };
}

const harness = {
  ready: (async () => {
    await Promise.all(
      [
        '400 13px "Geist Sans"',
        '500 11px "Geist Sans"',
        '600 13px "Geist Sans"',
        '700 17px "Geist Sans"',
        '400 11px "Geist Mono"'
      ].map((font) => document.fonts.load(font))
    );
    await document.fonts.ready;
  })(),
  mount: mountScene,
  measure
};

(window as unknown as { __harness: typeof harness }).__harness = harness;
