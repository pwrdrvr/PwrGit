import { createRoot, type Root } from "react-dom/client";
import {
  DIAGNOSTICS_DEFAULTS,
  EXPERIMENTAL_DEFAULTS,
  GENERAL_DEFAULTS,
  MCP_AGENT_CAPABILITIES,
  MCP_AGENT_CAPABILITY_DETAILS,
  ok,
  resolveUpdateSelection,
  type AgentConsentPrompt,
  type AppSettingsPatch,
  type AppSettingsSnapshot,
  type AppUpdateStatus,
  type FolderIdentityReport,
  type MachineGitIdentity,
  type McpAgentPolicySnapshot
} from "@pwrgit/shared";
import "../../../src/renderer/src/styles/app.css";
import { AgentConsentWindow } from "../../../src/renderer/src/features/settings/AgentConsentWindow";
import { SettingsWindow } from "../../../src/renderer/src/features/settings/SettingsWindow";

// The Settings panes with no harness of their own (Updates, Profiles, Local
// Agents, Experimental, Troubleshooting, About) and the consent window, against
// a fake bridge. Every person, path, version and address is contrived.

export type View =
  | "updates"
  | "profiles"
  | "profiles-unset"
  | "agents"
  | "experimental"
  | "diagnostics"
  | "about"
  | "consent";

const HOME = "/Users/rowan";
const WORK = "rowan@northwind.example";
const PERSONAL = "rowan@vale.example";

let settings: AppSettingsSnapshot;
const freshSettings = (): AppSettingsSnapshot => ({
  general: GENERAL_DEFAULTS,
  experimental: EXPERIMENTAL_DEFAULTS,
  diagnostics: DIAGNOSTICS_DEFAULTS,
  updates: resolveUpdateSelection(undefined, "0.61.0"),
  forges: { hosts: {} },
  diagnosticsEnv: { heapMonitorForcedOn: false, hotCpuProfilingForcedOn: false, startupCpuProfilingForcedOn: false },
  diagnosticsOutputRoot: `${HOME}/Library/Application Support/PwrGit/diagnostics`
});

const configured: MachineGitIdentity["outside"] = {
  kind: "configured",
  author: { name: "Rowan Vale", email: PERSONAL },
  committer: { name: "Rowan Vale", email: PERSONAL }
};
const guessed: MachineGitIdentity["outside"] = {
  kind: "guessed",
  author: { name: "Rowan Vale", email: "rowan@rowans-mac.local" },
  source: "system"
};
const machine = (): MachineGitIdentity =>
  ({
    outside: view === "profiles-unset" ? guessed : configured,
    config: [],
    globalFile: `${HOME}/.gitconfig`,
    notice: view === "profiles-unset"
  }) as MachineGitIdentity;

const folders: FolderIdentityReport = {
  enabled: true,
  globalFile: `${HOME}/.gitconfig`,
  machine: configured,
  profiles: [
    {
      profileId: "work",
      name: "Work",
      mono: "W",
      email: WORK,
      authorName: null,
      roots: [`${HOME}/work`],
      overlaps: [],
      includeFile: `${HOME}/.gitconfig-pwrgit-work`,
      repos: [
        { repoId: "r-api", name: "atlas-api", path: `${HOME}/work/atlas-api`, email: WORK, authorName: null, source: "pwrgit", origin: `${HOME}/.gitconfig-pwrgit-work`, matches: true },
        { repoId: "r-infra", name: "infra-live", path: `${HOME}/work/infra-live`, email: PERSONAL, authorName: null, source: "local", origin: `${HOME}/work/infra-live/.git/config`, matches: false }
      ]
    }
  ]
};

const policy: McpAgentPolicySnapshot = {
  protocol: "pwrgit.mcp-policy/v1",
  version: 1,
  policyFile: `${HOME}/Library/Application Support/PwrGit/mcp-policy.json`,
  capabilities: MCP_AGENT_CAPABILITIES.map((capability) => ({ capability, ...MCP_AGENT_CAPABILITY_DETAILS[capability] })),
  roles: [
    {
      id: "builtin.discovery",
      name: "Repository Discovery",
      description: "Find repositories.",
      builtIn: true,
      permissions: ["repository.roots.read", "repository.checkout.locate"],
      repositoryRoots: null
    },
    {
      id: "role_scoped",
      name: "Atlas Status",
      description: "Status inside Atlas.",
      builtIn: false,
      permissions: [...MCP_AGENT_CAPABILITIES],
      repositoryRoots: [`${HOME}/work/atlas-api`]
    }
  ],
  sessions: [
    { id: "s1", name: "PwrAgent", roleId: "role_scoped", createdAt: "2026-11-20T09:00:00.000Z", updatedAt: "2026-11-20T09:00:00.000Z", revokedAt: null },
    { id: "s2", name: "Release bot", roleId: "builtin.discovery", createdAt: "2026-11-21T09:00:00.000Z", updatedAt: "2026-11-21T09:00:00.000Z", revokedAt: null }
  ]
};

const consent: AgentConsentPrompt = {
  requestId: "req-1",
  clientName: "Atlas Code Agent",
  sessionName: "Atlas Code Agent",
  roles: policy.roles
};

const releases = {
  stable: { latest: { version: "v0.61.0" }, prerelease: { version: "v0.62.0-prerelease" } },
  beta: { latest: { unavailableReason: "No beta release found." }, prerelease: { version: "v0.63.0-alpha.2" } },
  fetchedAt: Date.now()
};

let view: View = "updates";
let updateStatus: AppUpdateStatus = { status: "idle" };
const listeners = new Map<string, Set<(payload: unknown) => void>>();
const emit = (channel: string, payload: unknown): void => {
  for (const listener of listeners.get(channel) ?? []) listener(payload);
};

const bridge = {
  profileId: null,
  platform: "darwin",
  appearance: { theme: "light", resolvedTheme: "light" },
  getAppMenuModel: async () => [],
  popupAppMenu: () => undefined,
  runWindowControl: async () => undefined,
  readWindowFrameState: async () => null,
  onWindowFrameState: () => () => undefined,
  dispatch: async (name: string, args?: unknown) => {
    switch (name) {
      case "settings:read":
        return ok(settings);
      case "settings:update": {
        const { patch } = args as { patch: AppSettingsPatch };
        settings = {
          ...settings,
          general: { ...settings.general, ...patch.general },
          experimental: { ...settings.experimental, ...patch.experimental },
          diagnostics: { ...settings.diagnostics, ...patch.diagnostics },
          updates: { ...settings.updates, ...patch.updates, ...(patch.updates ? { selectionSource: "user" as const } : {}) }
        };
        return ok(settings);
      }
      case "appearance:read":
        return ok({ theme: "light", resolvedTheme: "light" });
      case "app:readProcessIds":
        return ok({ line: "main=4101 gpu=4107 renderer=4120", diagnosticsText: "PwrGit 0.61.0 (demo)" });
      case "app:readIdentity":
        return ok({
          name: "PwrGit",
          version: "0.61.0",
          release: { train: "stable", channel: "latest" },
          buildType: "packaged",
          platform: { name: "macOS", version: "26.2", arch: "arm64" },
          electronVersion: "44.4.5",
          diagnosticsText: "PwrGit 0.61.0\nBuild: Packaged"
        });
      case "app:readUpdateStatus":
        return ok(updateStatus);
      case "app:readUpdateReleases":
        return ok(releases);
      case "profile:list":
        return ok({
          activeProfileId: "work",
          profiles: [
            { id: "work", name: "Work", email: WORK, mono: "W", roots: [`${HOME}/work`], onboardingCompleted: true, showInMenu: true },
            { id: "personal", name: "Personal", email: PERSONAL, mono: "P", roots: [`${HOME}/code`], onboardingCompleted: true, showInMenu: true }
          ]
        });
      case "identity:machine":
        return ok(machine());
      case "identity:folders":
        return ok(folders);
      case "repo:hiddenList":
        return ok([
          { profileId: "work", profileName: "Work", path: `${HOME}/work/legacy-billing`, name: "legacy-billing", hiddenAt: "2026-11-02T10:00:00.000Z", repoId: "r-old", worktreeCount: 2, missing: false }
        ]);
      case "localAgents:read":
        return ok(policy);
      case "agentAccess:read":
        return ok({ enabled: true, listening: true, mcpUrl: "unix:///tmp/pg/m.sock#/mcp", executable: "/Applications/PwrGit.app/Contents/Resources/bin/pwrgit-mcp", platform: "darwin" });
      case "agentAccess:consentRead":
        return ok(consent);
      case "forge:status":
        return ok({ forges: [] });
      case "forge:hosts":
        return ok({ hosts: [], overrides: {} });
      default:
        return ok(null);
    }
  },
  on: (channel: string, listener: (payload: unknown) => void) => {
    const set = listeners.get(channel) ?? new Set();
    set.add(listener);
    listeners.set(channel, set);
    return () => set.delete(listener);
  }
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.dataset["platform"] = "darwin";

let root: Root | null = null;
const harness = {
  ready: (async () => {
    await Promise.all(
      [
        '400 13px "Geist Sans"', '500 11px "Geist Sans"', '600 13px "Geist Sans"', '700 12px "Geist Sans"',
        '400 11px "Geist Mono"', '500 10px "Geist Mono"', '600 11px "Geist Mono"'
      ].map((font) => document.fonts.load(font))
    );
    await document.fonts.ready;
  })(),
  mount(next: View, theme: "light" | "dark" = "light"): void {
    root?.unmount();
    view = next;
    settings = freshSettings();
    updateStatus = { status: "idle" };
    document.documentElement.dataset["theme"] = theme;
    root = createRoot(document.getElementById("root")!);
    if (next === "consent") {
      window.location.hash = "#agent-consent";
      root.render(<AgentConsentWindow />);
      return;
    }
    window.location.hash = `#settings?page=${next === "profiles-unset" ? "profiles" : next}`;
    root.render(<SettingsWindow />);
  },
  update(status: AppUpdateStatus): void {
    updateStatus = status;
    emit("app:updateStatus", status);
  }
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
