import { createRoot, type Root } from "react-dom/client";
import {
  FORGE_KINDS,
  FORGE_PRODUCTS,
  GENERAL_DEFAULTS,
  err,
  forgeCapabilities,
  ok,
  pwrGitError,
  type AppSettingsSnapshot,
  type ForgeHostRow,
  type ForgeKind,
  type ForgeSignInEvent,
  type ForgeStatus
} from "@pwrgit/shared";
import "../../../src/renderer/src/styles/app.css";
import { SettingsWindow } from "../../../src/renderer/src/features/settings/SettingsWindow";

// Settings › Forges and Setup › Forges, signed out, against a fake bridge that
// plays main's half of a sign-in: `forge:signInStart` answers with an id and
// pushes `forge:signInChanged` steps the way `ForgeSignInService` does, and
// completing one flips the world's sign-in and pushes the new status. Every
// host, account, code and token is contrived. Design: Forge Sign-In - UX
// Review, turns 3a and 4.
//
// The Setup step is reached through `OnboardingWizard` when this build has
// the door (it is imported lazily, so a build from before the door — the
// "before" shot — still mounts the Settings scenes).

export type Scene = "signed-out" | "device-code" | "token-error" | "self-managed" | "signed-in";

type World = {
  installed: Record<ForgeKind, boolean>;
  /** host → active account, per CLI. */
  signedIn: Record<ForgeKind, Record<string, string>>;
  /** host → the other accounts gh holds there (gh keeps several). */
  more?: Record<string, string[]>;
};

const START: World = {
  installed: { github: true, gitlab: true, gitcafe: true },
  signedIn: { github: { "github.com": "octo-dev" }, gitlab: {}, gitcafe: {} }
};
/** Nobody signed in anywhere — GitHub's own signed-out card, for parity. */
const FRESH: World = {
  installed: { github: true, gitlab: true, gitcafe: true },
  signedIn: { github: {}, gitlab: {}, gitcafe: {} }
};
/** GitLab already signed in, so its row offers "Sign in as someone else". */
const CONNECTED: World = {
  installed: { github: true, gitlab: true, gitcafe: true },
  signedIn: { github: { "github.com": "octo-dev" }, gitlab: { "gitlab.com": "o.dev" }, gitcafe: {} }
};
const STARTS = { default: START, fresh: FRESH, connected: CONNECTED } as const;
const writes: unknown[] = [];

let world: World = structuredClone(START);
let theme: "light" | "dark" = "light";
const listeners = new Map<string, Set<(payload: unknown) => void>>();
const emit = (channel: string, payload: unknown): void => {
  for (const listener of listeners.get(channel) ?? []) listener(payload);
};

function rows(): ForgeHostRow[] {
  return FORGE_KINDS.flatMap((kind) =>
    world.installed[kind]
      ? Object.entries(world.signedIn[kind]).map(
          ([host, account]): ForgeHostRow => ({
            host,
            kind,
            cli: FORGE_PRODUCTS[kind].cli,
            origin: "cli",
            kindSource: "auto",
            enabled: true,
            enabledSource: "auto",
            account,
            accounts: [
              { login: account, active: true },
              ...(world.more?.[host] ?? []).map((login) => ({ login, active: false }))
            ]
          })
        )
      : []
  );
}

function statuses(): ForgeStatus[] {
  return FORGE_KINDS.map((kind) => {
    const base = { kind, cli: FORGE_PRODUCTS[kind].cli, capabilities: forgeCapabilities(kind) };
    if (!world.installed[kind]) return { ...base, installed: false, loggedIn: false, hosts: [] };
    const hosts = Object.keys(world.signedIn[kind]).map((host) => ({ host, enabled: true, loggedIn: true }));
    const saas = FORGE_PRODUCTS[kind].saasHost;
    return {
      ...base,
      installed: true,
      loggedIn: hosts.length > 0,
      hosts,
      ...(saas in world.signedIn[kind] ? {} : { assumedHost: { host: saas, enabled: true, loggedIn: false } })
    };
  });
}

const CODES: Record<ForgeKind, string> = { github: "6FE0-0737", gitlab: "WDJBMJHT", gitcafe: "NDPZ-57VF" };
const DEVICE_URL: Record<ForgeKind, (host: string) => string> = {
  github: (host) => `https://${host}/login/device`,
  gitlab: (host) => `https://${host}/oauth/device`,
  gitcafe: (host) => `https://${host}/device?user_code=${CODES.gitcafe}`
};
let pending: { attemptId: string; kind: ForgeKind; host: string; mode?: "addAccount" } | null = null;
let attempts = 0;

const snapshot = { general: GENERAL_DEFAULTS } as AppSettingsSnapshot;
const bridge = {
  profileId: null,
  platform: "darwin",
  get appearance() {
    return { theme, resolvedTheme: theme };
  },
  getAppMenuModel: async () => [],
  popupAppMenu: () => undefined,
  runWindowControl: async () => undefined,
  readWindowFrameState: async () => null,
  onWindowFrameState: () => () => undefined,
  dispatch: async (name: string, req: Record<string, unknown>) => {
    if (name === "settings:read") return ok(snapshot);
    if (name === "appearance:read") return ok({ theme, resolvedTheme: theme });
    if (name === "profile:list") {
      return ok({
        activeProfileId: "demo",
        profiles: [{ id: "demo", name: "Demo", email: "demo@example.com", mono: "D", roots: [], onboardingCompleted: true, showInMenu: true }]
      });
    }
    if (name === "forge:status") return ok({ forges: statuses() });
    if (name === "forge:hosts") return ok({ hosts: rows(), overrides: {} });
    if (name === "forge:signInStart") {
      const kind = req["kind"] as ForgeKind;
      const host = req["host"] as string;
      const mode = req["mode"] === "addAccount" ? ("addAccount" as const) : undefined;
      attempts += 1;
      const attemptId = `attempt-${attempts}`;
      pending = { attemptId, kind, host, ...(mode === undefined ? {} : { mode }) };
      // As main does: `starting` inside the call, the code once the CLI
      // prints it.
      emit("forge:signInChanged", { attemptId, kind, host, phase: "starting" } satisfies ForgeSignInEvent);
      setTimeout(() => {
        emit("forge:signInChanged", {
          attemptId,
          kind,
          host,
          phase: "code",
          code: CODES[kind],
          url: DEVICE_URL[kind](host)
        } satisfies ForgeSignInEvent);
      }, 30);
      return ok({ attemptId });
    }
    if (name === "forge:signInToken") {
      // A token with "good" in it is accepted, as main would after the CLI
      // stored it and the probe read the host as signed in; any other is
      // turned down the way a 401 is reported.
      const kind = req["kind"] as ForgeKind;
      const host = String(req["host"]);
      if (String(req["token"]).includes("good")) {
        world.signedIn[kind] = { ...world.signedIn[kind], [host]: "o.dev" };
        emit("forge:statusChanged", { forges: statuses() });
        return ok({ account: "o.dev" });
      }
      return err(
        pwrGitError(
          "remote",
          "forge_sign_in",
          `${String(req["host"])} turned that token down. Check it was copied whole and has not expired.`
        )
      );
    }
    if (name === "forge:signInCancel") return ok(null);
    if (name === "repo:hiddenList") return ok([]);
    if (name === "settings:update") {
      writes.push((req as { patch: unknown }).patch);
      return ok({});
    }
    return ok(null);
  },
  on: (channel: string, listener: (payload: unknown) => void) => {
    const set = listeners.get(channel) ?? new Set();
    set.add(listener);
    listeners.set(channel, set);
    return () => set.delete(listener);
  }
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.dataset["theme"] = "light";
document.documentElement.dataset["platform"] = "darwin";

let root: Root | null = null;
const harness = {
  ready: (async () => {
    await Promise.all(
      [
        '400 13px "Geist Sans"', '500 11px "Geist Sans"', '600 13px "Geist Sans"', '700 12px "Geist Sans"',
        '400 11px "Geist Mono"', '500 10px "Geist Mono"', '600 11px "Geist Mono"', '650 26px "Geist Mono"'
      ].map((font) => document.fonts.load(font))
    );
    await document.fonts.ready;
  })(),
  mountSettings(nextTheme: "light" | "dark" = "light", start: keyof typeof STARTS = "default"): void {
    root?.unmount();
    world = structuredClone(STARTS[start]);
    pending = null;
    theme = nextTheme;
    document.documentElement.dataset["theme"] = nextTheme;
    window.location.hash = "#settings?page=forges";
    root = createRoot(document.getElementById("root")!);
    root.render(<SettingsWindow />);
  },
  async mountWizard(nextTheme: "light" | "dark" = "light"): Promise<void> {
    root?.unmount();
    world = structuredClone(START);
    pending = null;
    theme = nextTheme;
    document.documentElement.dataset["theme"] = nextTheme;
    const { OnboardingWizard } = await import("../../../src/renderer/src/features/onboarding/OnboardingWizard");
    root = createRoot(document.getElementById("root")!);
    const noop = (): void => undefined;
    root.render(
      <OnboardingWizard
        profile={{ id: "demo", name: "Demo", email: "dana@example.com", authorName: "Dana Whitfield", mono: "D", roots: [], onboardingCompleted: true, showInMenu: true }}
        repos={[]}
        isReplay
        initialStep="forges"
        pickDirectories={async () => []}
        onSetRoots={async () => undefined}
        onSetIdentity={async () => undefined}
        onDismiss={noop}
        onOpenClone={noop}
      />
    );
  },
  /** The browser approved the pending code: the CLI now holds the host. */
  approve(account = "o.dev"): void {
    if (pending === null) return;
    const { attemptId, kind, host } = pending;
    pending = null;
    // As gh does: an account signed in on a host it already holds joins the
    // others and becomes the active one.
    const previous = world.signedIn[kind][host];
    if (previous !== undefined && previous !== account) {
      world.more = { ...world.more, [host]: [...(world.more?.[host] ?? []), previous] };
    }
    world.signedIn[kind] = { ...world.signedIn[kind], [host]: account };
    emit("forge:signInChanged", { attemptId, kind, host, phase: "verifying" } satisfies ForgeSignInEvent);
    emit("forge:statusChanged", { forges: statuses() });
    emit("forge:signInChanged", { attemptId, kind, host, phase: "done", account } satisfies ForgeSignInEvent);
  }
};
(harness as unknown as { writes: unknown[] }).writes = writes;
(window as unknown as { __harness: typeof harness }).__harness = harness;
