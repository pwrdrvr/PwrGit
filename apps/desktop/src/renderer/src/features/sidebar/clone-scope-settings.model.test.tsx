// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { err, ok, type ForgeKind } from "@pwrgit/shared";

const dispatchMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: () => () => undefined
}));
import { CloneRepoDialog } from "./CloneRepoDialog";
import { cloneScopeSettingsKind } from "./clone-dialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The "Search in" select and the 404 sign-in button, driven the way Chromium
 * delivers a native select's events, mixed with typing and with exact-name
 * checks answered late and out of order.
 *
 * The browser is the boundary, so it is modelled here (`browserStep`):
 *  - A pointer pick or a commit in the open menu fires `change` with no
 *    stepping key on the select just before it.
 *  - A CLOSED select also fires `change` for a keyboard step. Typeahead (a
 *    printable key) does so on every platform: keys under a second apart
 *    build one search, and Space joins it while it is live ("add gitl"),
 *    where otherwise Space opens the menu. Plain arrows, Home/End and
 *    PageUp/PageDown step on Windows and Linux; on macOS they open the menu.
 *    `e2e/clone-scope-settings.spec.ts` pins typeahead in real Chromium.
 *  - Assistive technology (VoiceOver) sets the value and fires `change` with
 *    no key or pointer event on the select at all.
 *
 * Promises, checked after every step:
 *  M1. Settings opens exactly for a deliberate pick of a Settings entry (a
 *      pointer pick, a menu commit, a click on the sign-in button), for that
 *      product, and never for a keyboard step on the closed select.
 *  M2. The select always shows a scope, never a Settings entry.
 *  M3. The sign-in button shows exactly when the latest check of what is
 *      typed has answered `repository_not_found`.
 *  M4. Work: one exact-name check per change of what is typed to a new
 *      name, whatever the select does; Settings entries ask main nothing else.
 *
 * Every host and account is contrived. `MBT_RUNS` widens it.
 */

type Platform = "darwin" | "win32" | "linux";
const TEXTS = ["paper/kite", "paper/kite-docs", "glide/kite", "kite", ""];
const CODES = ["repository_not_found", "lookup_failed"] as const;

type Pending = { id: number; slug: string; resolve: (value: unknown) => void };
type World = {
  platform: Platform;
  kind: ForgeKind;
  pending: Pending[];
  nextId: number;
  /** The latest check request per slug, and how it answered. */
  latest: Map<string, { id: number; code: (typeof CODES)[number] | "found" | null }>;
  typed: string;
  checks: number;
  settings: ForgeKind[];
  /** Chromium's typeahead search: its text and when its last key landed. */
  typeahead: { buffer: string; at: number };
};
let world: World;

function install(): void {
  dispatchMock.mockImplementation((channel: string, request: Record<string, unknown>) => {
    switch (channel) {
      case "repo:cloneCatalog": {
        const host = world.kind === "github" ? "github.com" : "gitlab.com";
        return Promise.resolve(ok({ owners: [], forges: [{
          kind: world.kind, cli: world.kind === "github" ? "gh" : "glab", installed: true, loggedIn: true,
          hosts: [{ host, enabled: true, loggedIn: true }]
        }] }));
      }
      case "forge:hosts": return Promise.resolve(ok({ overrides: {} }));
      case "repo:cloneDestinations":
        return Promise.resolve(ok([{ path: "/src/code", root: "/src", relativePath: "code", repoCount: 1 }]));
      case "repo:checkCloneSource": {
        world.checks++;
        const slug = request["nameWithOwner"] as string;
        const id = world.nextId++;
        world.latest.set(slug, { id, code: null });
        return new Promise((resolve) => world.pending.push({ id, slug, resolve }));
      }
      case "settings:open":
        world.settings.push((request as { sub: ForgeKind }).sub);
        return Promise.resolve(ok(null));
      case "repo:searchCloneSources": return new Promise(() => undefined);
      case "repo:forkPreflight": return new Promise(() => undefined);
      default: return Promise.resolve(ok([]));
    }
  });
}

let container: HTMLDivElement | undefined;
let root: Root | undefined;
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(async () => {
  await unmount();
  vi.useRealTimers();
  vi.resetAllMocks();
});
async function unmount(): Promise<void> {
  if (root !== undefined) await act(async () => root!.unmount());
  container?.remove();
  root = undefined;
  container = undefined;
}

const flush = async (ms = 0) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
};
const select = () => container!.querySelector<HTMLSelectElement>("[data-clone-scope]")!;
const button = () => container!.querySelector<HTMLButtonElement>(".clone-empty__action");
const enabledOptions = () => [...select().options].filter((option) => !option.disabled);

async function typeText(text: string): Promise<void> {
  const input = container!.querySelector<HTMLInputElement>("#clone-source")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** What Chromium does to a select's value, and which events it fires. */
async function browserChange(value: string): Promise<void> {
  const el = select();
  if (el.value === value) return;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const keydown = (key: string, init: KeyboardEventInit = {}) =>
  act(async () => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    Object.defineProperty(event, "timeStamp", { value: Date.now() });
    select().dispatchEvent(event);
  });
const typeaheadLive = () => Date.now() - world.typeahead.at < 1000;

/** A keyboard step on the CLOSED select: where Chromium moves the value. */
function browserStep(key: string, platform: Platform): string | null {
  const options = enabledOptions();
  const at = options.findIndex((option) => option.value === select().value);
  if (key.length === 1) {
    // Space opens the menu unless a typeahead is live; then it searches.
    if (key === " " && !typeaheadLive()) return null;
    world.typeahead = { buffer: (typeaheadLive() ? world.typeahead.buffer : "") + key.toLowerCase(), at: Date.now() };
    // One repeated character cycles through the options it starts, after the
    // current one; a longer search matches from the current one on. Wraps.
    const { buffer } = world.typeahead;
    const cycle = [...buffer].every((ch) => ch === buffer[0]);
    const prefix = cycle ? buffer[0]! : buffer;
    for (let n = cycle ? 1 : 0; n < options.length + (cycle ? 1 : 0); n++) {
      const option = options[(at + n) % options.length]!;
      if (option.text.toLowerCase().startsWith(prefix)) return option.value;
    }
    return null;
  }
  if (platform === "darwin") return null; // arrows open the menu instead
  const last = options.length - 1;
  const index =
    key === "ArrowDown" || key === "ArrowRight" ? Math.min(at + 1, last)
      : key === "ArrowUp" || key === "ArrowLeft" ? Math.max(at - 1, 0)
        : key === "Home" || key === "PageUp" ? 0
          : key === "End" || key === "PageDown" ? last
            : at;
  return options[index]!.value;
}

type Cmd =
  | { kind: "type"; text: string }
  | { kind: "answer"; which: "latest" | "oldest"; code: (typeof CODES)[number] | "found" }
  | { kind: "pointer"; index: number }
  | { kind: "menu"; index: number }
  | { kind: "step"; key: string }
  | { kind: "typeahead"; text: string }
  | { kind: "assistive"; index: number }
  | { kind: "button" }
  | { kind: "wait" };

const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("type" as const), text: fc.constantFrom(...TEXTS) }) },
  { weight: 3, arbitrary: fc.record({
    kind: fc.constant("answer" as const), which: fc.constantFrom("latest" as const, "oldest" as const),
    code: fc.constantFrom(...CODES, "found" as const)
  }) },
  fc.record({ kind: fc.constant("pointer" as const), index: fc.nat(5) }),
  fc.record({ kind: fc.constant("menu" as const), index: fc.nat(5) }),
  { weight: 3, arbitrary: fc.record({
    kind: fc.constant("step" as const),
    key: fc.constantFrom("ArrowDown", "ArrowUp", "End", "Home", "PageDown", "a", "A", "g", "x", " ")
  }) },
  fc.record({ kind: fc.constant("typeahead" as const), text: fc.constantFrom("add gitl", "add gith", "ad", "a g", "x ") }),
  fc.record({ kind: fc.constant("assistive" as const), index: fc.nat(5) }),
  fc.constant({ kind: "button" as const }),
  fc.constant({ kind: "wait" as const })
);

async function replay(platform: Platform, kind: ForgeKind, commands: Cmd[]): Promise<void> {
  await unmount();
  vi.resetAllMocks();
  world = { platform, kind, pending: [], nextId: 0, latest: new Map(), typed: "", checks: 0, settings: [],
    typeahead: { buffer: "", at: -Infinity } };
  (window as unknown as { pwrgit: { platform: string } }).pwrgit = { platform };
  install();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(
    <CloneRepoDialog
      profile={{ id: "p", name: "Demo", email: "o-dev@northwind-labs.net", mono: "D", roots: ["/src"],
        onboardingCompleted: true, showInMenu: true }}
      onCloned={() => undefined} onReveal={() => undefined} onClose={() => undefined}
    />
  ));
  await flush();

  const expectedSettings: ForgeKind[] = [];
  let expectedChecks = 0;
  for (const [step, c] of commands.entries()) {
    const label = `${platform}/${kind} ${step}: ${JSON.stringify(c)}`;
    const scopeBefore = select().value;
    switch (c.kind) {
      case "type":
        if (c.text !== world.typed) {
          world.typed = c.text;
          if (c.text.includes("/")) expectedChecks++;
          await typeText(c.text);
        }
        await flush(400);
        break;
      case "answer": {
        if (world.pending.length === 0) continue;
        const req = c.which === "latest" ? world.pending.at(-1)! : world.pending[0]!;
        world.pending.splice(world.pending.indexOf(req), 1);
        const latest = world.latest.get(req.slug);
        if (latest?.id === req.id) latest.code = c.code;
        await act(async () => req.resolve(c.code === "found"
          ? ok({ name: "kite", owner: "paper", nameWithOwner: req.slug, visibility: "public", host: kind,
              hostname: kind === "github" ? "github.com" : "gitlab.com", sshUrl: "", httpsUrl: "", localPaths: [] })
          : err({ kind: "remote", code: c.code, message: `${kind} said ${c.code}.` })));
        await flush();
        break;
      }
      case "pointer":
      case "menu": {
        const options = enabledOptions();
        const target = options[c.index % options.length]!;
        if (c.kind === "pointer") {
          await act(async () => { select().dispatchEvent(new MouseEvent("mousedown", { bubbles: true })); });
        } else if (platform === "darwin") {
          // Space opens the menu, unless it would join a live typeahead.
          await keydown(typeaheadLive() ? "ArrowDown" : " ");
        } else {
          await keydown("ArrowDown", { altKey: true });
        }
        const settingsKind = cloneScopeSettingsKind(target.value);
        if (settingsKind !== null && target.value !== select().value) expectedSettings.push(settingsKind);
        await browserChange(target.value);
        await flush();
        break;
      }
      case "step": {
        await keydown(c.key);
        const next = browserStep(c.key, platform);
        if (next !== null) await browserChange(next);
        await flush();
        break;
      }
      case "typeahead":
        // Typed fast: every key lands inside the one-second search.
        for (const key of c.text) {
          await keydown(key);
          const next = browserStep(key, platform);
          if (next !== null) await browserChange(next);
          await flush();
        }
        break;
      case "assistive": {
        const options = enabledOptions();
        const target = options[c.index % options.length]!;
        const settingsKind = cloneScopeSettingsKind(target.value);
        if (settingsKind !== null && target.value !== select().value) expectedSettings.push(settingsKind);
        await browserChange(target.value);
        await flush();
        break;
      }
      case "button": {
        const el = button();
        if (el === null) continue;
        expectedSettings.push(kind);
        await act(async () => el.click());
        await flush();
        break;
      }
      case "wait":
        await flush(500);
        break;
    }

    // M1
    expect(world.settings, label).toStrictEqual(expectedSettings);
    // M2
    expect(cloneScopeSettingsKind(select().value), label).toBeNull();
    if (c.kind === "step" || c.kind === "typeahead" || c.kind === "button") expect(select().value, label).toBe(scopeBefore);
    // M3
    const latest = world.typed.includes("/") ? world.latest.get(world.typed) : undefined;
    const settled = latest !== undefined && !world.pending.some((p) => p.id === latest.id);
    expect(button() !== null, label).toBe(settled && latest.code === "repository_not_found");
    // M4
    expect(world.checks, label).toBe(expectedChecks);
  }
}

const platformArb = fc.constantFrom<Platform>("darwin", "win32", "linux");
const kindArb = fc.constantFrom<ForgeKind>("github", "gitlab");

it("Settings opens only when picked, and the sign-in button tracks the latest 404", async () => {
  await fc.assert(
    fc.asyncProperty(platformArb, kindArb, fc.array(cmd, { minLength: 1, maxLength: 14 }), async (platform, kind, commands) => {
      await replay(platform, kind, commands);
    }),
    { numRuns: Number(process.env["MBT_RUNS"] ?? 40) }
  );
});

// Shrunk counterexamples, pinned.

it("typing a letter on the closed select does not open Settings (macOS typeahead)", async () => {
  await replay("darwin", "github", [{ kind: "step", key: "a" }]);
});

it("arrowing past the last scope does not open Settings (Windows)", async () => {
  await replay("win32", "gitlab", [{ kind: "step", key: "ArrowDown" }]);
});

it("a menu commit after an arrow step still opens Settings (Linux)", async () => {
  await replay("linux", "github", [{ kind: "step", key: "ArrowDown" }, { kind: "menu", index: 2 }]);
});

it("typing a host's name with a space does not open Settings (typeahead continues)", async () => {
  await replay("darwin", "github", [{ kind: "typeahead", text: "add gitl" }]);
});

it("a VoiceOver pick after a key that matched nothing still opens Settings", async () => {
  await replay("darwin", "github", [{ kind: "step", key: "x" }, { kind: "assistive", index: 2 }]);
  expect(world.settings).toStrictEqual(["gitlab"]);
});

it("a 404 for what is typed offers that forge's sign-in, and the button opens it", async () => {
  await replay("darwin", "gitlab", [
    { kind: "type", text: "paper/kite" },
    { kind: "answer", which: "latest", code: "repository_not_found" },
    { kind: "button" }
  ]);
  expect(world.settings).toStrictEqual(["gitlab"]);
});

it("a late 404 for an earlier name offers nothing", async () => {
  await replay("linux", "github", [
    { kind: "type", text: "paper/kite" },
    { kind: "type", text: "glide/kite" },
    { kind: "answer", which: "oldest", code: "repository_not_found" },
    { kind: "button" }
  ]);
  expect(button()).toBeNull();
  expect(world.settings).toStrictEqual([]);
});
