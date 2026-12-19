// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { err, FORGE_KINDS, forgeLabel, ok, type ForgeKind } from "@pwrgit/shared";

const dispatchMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: () => () => undefined
}));
import { CloneRepoDialog } from "./CloneRepoDialog";
import { cloneScopeSettingsKind, cloneScopeSettingsValue } from "./clone-dialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * The Clone dialog's "Search in" select always has somewhere to go.
 *
 * It was disabled with one signed-in instance or none while still drawn as
 * live, and nothing in the dialog said where another forge is added. A 404
 * for an exact `owner/name`, which is also what a private repository answers
 * to an account that cannot see it, named only `gh auth status`.
 *
 * Promises, for any mix of instances (none, one, several; signed in, signed
 * out or switched off):
 *  S1. The select is enabled while nothing is being cloned.
 *  S2. It ends with one Settings → Forges entry per product, in Settings'
 *      order, and no entry's value is ever read as a scope.
 *  S3. Picking an entry opens Settings → Forges on that product's card and
 *      leaves the select showing the scope it had.
 *  S4. A check answering `repository_not_found` offers that product's
 *      sign-in in Settings, and no other failure does.
 *
 * Every host and account is contrived. `MBT_RUNS` widens it.
 */

type Host = { kind: ForgeKind; host: string; enabled: boolean; loggedIn: boolean };
const POOL: readonly Omit<Host, "enabled" | "loggedIn">[] = [
  { kind: "github", host: "github.com" },
  { kind: "github", host: "github.northwind-labs.net" },
  { kind: "gitlab", host: "gitlab.com" },
  { kind: "gitlab", host: "gitlab.northwind-labs.net" }
];

const statuses = (hosts: readonly Host[]) =>
  FORGE_KINDS.filter((kind) => hosts.some((row) => row.kind === kind)).map((kind) => {
    const rows = hosts.filter((row) => row.kind === kind);
    return {
      kind,
      cli: kind === "github" ? "gh" : kind === "gitlab" ? "glab" : "cafe",
      installed: true,
      loggedIn: rows.some((row) => row.loggedIn && row.enabled),
      hosts: rows.map(({ host, enabled, loggedIn }) => ({ host, enabled, loggedIn }))
    };
  });

let container: HTMLDivElement | undefined;
let root: Root | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  (window as unknown as { pwrgit: { platform: string } }).pwrgit = { platform: "darwin" };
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
const scopeSelect = () => container!.querySelector<HTMLSelectElement>("[data-clone-scope]")!;
const action = () => container!.querySelector<HTMLButtonElement>(".clone-empty__action");
const settingsOpens = () =>
  dispatchMock.mock.calls.filter(([channel]) => channel === "settings:open").map(([, request]) => request);

async function setValue(element: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> {
  const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

async function open(
  hosts: readonly Host[],
  check: (request: Record<string, unknown>) => unknown = () => new Promise(() => undefined)
): Promise<void> {
  await unmount();
  vi.resetAllMocks();
  dispatchMock.mockImplementation((channel: string, request: Record<string, unknown>) => {
    switch (channel) {
      case "repo:cloneCatalog": return Promise.resolve(ok({ owners: [], forges: statuses(hosts) }));
      case "forge:hosts":
        return Promise.resolve(ok({ overrides: Object.fromEntries(hosts.map((row) => [row.host, row.kind])) }));
      case "repo:cloneDestinations":
        return Promise.resolve(ok([{ path: "/src/code", root: "/src", relativePath: "code", repoCount: 1 }]));
      case "repo:checkCloneSource": return Promise.resolve(check(request));
      case "repo:searchCloneSources": return new Promise(() => undefined);
      case "repo:forkPreflight": return new Promise(() => undefined);
      default: return Promise.resolve(ok([]));
    }
  });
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
}

const hostsArb: fc.Arbitrary<Host[]> = fc
  .subarray([...POOL])
  .chain((rows) =>
    fc.tuple(...rows.map((row) =>
      fc.record({ enabled: fc.boolean(), loggedIn: fc.boolean() }).map((state) => ({ ...row, ...state }))
    ))
  )
  .map((rows) => [...rows]);

it("never reads a Settings entry as a scope, and every product has one", () => {
  fc.assert(
    fc.property(fc.string(), (value) => {
      const kind = cloneScopeSettingsKind(value);
      const entry = FORGE_KINDS.find((candidate) => cloneScopeSettingsValue(candidate) === value);
      expect(kind).toBe(entry ?? null);
    }),
    { numRuns: Number(process.env["MBT_RUNS"] ?? 200) }
  );
  for (const kind of FORGE_KINDS) expect(cloneScopeSettingsKind(cloneScopeSettingsValue(kind))).toBe(kind);
  for (const { host } of POOL) expect(cloneScopeSettingsKind(host)).toBeNull();
});

it("keeps the Search in select open to Settings → Forges whatever is signed in", async () => {
  await fc.assert(
    fc.asyncProperty(hostsArb, fc.nat(FORGE_KINDS.length - 1), async (hosts, pick) => {
      await open(hosts);
      const select = scopeSelect();
      const label = JSON.stringify(hosts);

      // S1
      expect(select.disabled, label).toBe(false);

      // S2: the last group, one entry per product, in Settings' order.
      const group = select.querySelector("optgroup:last-of-type");
      expect(group?.getAttribute("label"), label).toBe("Settings → Forges");
      expect(select.lastElementChild, label).toBe(group);
      const entries = [...group!.querySelectorAll("option")];
      expect(entries.map((option) => cloneScopeSettingsKind(option.value)), label).toStrictEqual([...FORGE_KINDS]);
      expect(entries.map((option) => option.textContent), label)
        .toStrictEqual(FORGE_KINDS.map((kind) => `Add ${forgeLabel(kind)} host…`));
      for (const option of select.querySelectorAll("option")) {
        if (option.parentElement !== group) expect(cloneScopeSettingsKind(option.value), label).toBeNull();
      }

      // S3
      const before = select.value;
      const kind = FORGE_KINDS[pick]!;
      await setValue(select, entries[pick]!.value);
      await flush();
      expect(settingsOpens(), label).toStrictEqual([{ page: "forges", sub: kind }]);
      expect(scopeSelect().value, label).toBe(before);
    }),
    { numRuns: Number(process.env["MBT_RUNS"] ?? 25) }
  );
});

it("offers the forge's sign-in only when the check answers repository_not_found", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("github" as const, "gitlab" as const),
      fc.constantFrom("repository_not_found", "lookup_failed", "forge_login_required"),
      async (kind, code) => {
        const host = kind === "github" ? "github.com" : "gitlab.com";
        await open([{ kind, host, enabled: true, loggedIn: true }], () =>
          err({ kind: "remote", code, message: `${forgeLabel(kind)} said ${code}.` })
        );
        await setValue(container!.querySelector<HTMLInputElement>("#clone-source")!, "paper/kite");
        await flush(400);
        const label = `${kind} ${code}`;
        expect(dispatchMock.mock.calls.some(([channel]) => channel === "repo:checkCloneSource"), label).toBe(true);

        // S4
        const button = action();
        if (code !== "repository_not_found") {
          expect(button, label).toBeNull();
          return;
        }
        expect(container!.querySelector(".clone-empty--slot")?.textContent, label).toContain(`said ${code}`);
        expect(button?.textContent, label).toBe("Check sign-in in Settings → Forges");
        await act(async () => button!.click());
        expect(settingsOpens(), label).toStrictEqual([{ page: "forges", sub: kind }]);
      }
    ),
    { numRuns: Number(process.env["MBT_RUNS"] ?? 12) }
  );
});
