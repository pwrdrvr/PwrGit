// @vitest-environment jsdom

import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { ok, type EventPayload, type Req } from "@pwrgit/shared";
import { ForgeHostDirectory, parseGhHosts } from "../../../../main/forge/cli-hosts";
import { ForgeHosts, ForgeHostsView } from "../../../../main/forge/hosts";
import { ForgeStatusService } from "../../../../main/forge/status";
import { ForgesSettings } from "./ForgesSettings";

const GHE = "github.northwind.test";
const SAAS = "github.com";

type ReturnToPane = "focus" | "reopen" | "recheck";

/** The CLI owns credentials independently of both application caches. SaaS
 *  stays signed in, so the product chip cannot stand in for the Enterprise row. */
async function withForges(
  run: (fixture: {
    setLogin: (login: string | null) => void;
    enter: (route: ReturnToPane, focusEvents?: number) => Promise<void>;
    row: () => string;
    scans: () => number;
    credentialReads: () => number;
    pane: () => string;
    delayStatusPushes: () => void;
    pauseNextScan: () => () => Promise<void>;
    saveShortName: (name: string) => Promise<void>;
  }) => Promise<void>,
  { initialLogin = null, enumerates = true, additionalHosts = 0 }: {
    initialLogin?: string | null;
    enumerates?: boolean;
    additionalHosts?: number;
  } = {}
): Promise<void> {
  let login = initialLogin;
  let scans = 0;
  let credentialReads = 0;
  let holdPushes = false;
  let shortName: string | undefined;
  let scanGate: Promise<void> | undefined;
  const directory = new ForgeHostDirectory({
    discover: async () => {
      scans += 1;
      const account = (host: string, name: string) => [{ host, login: name, active: true }];
      const found = parseGhHosts(JSON.stringify({ hosts: {
        [SAAS]: account(SAAS, "octo-dev"),
        ...(enumerates && login !== null ? { [GHE]: account(GHE, login) } : {})
      } }));
      const gate = scanGate;
      scanGate = undefined;
      await gate;
      return found;
    }
  });
  const hosts = new ForgeHosts({
    readSettings: () => ({ hosts: {
      [GHE]: { kind: "github", ...(shortName === undefined ? {} : { label: shortName }) },
      ...Object.fromEntries(Array.from({ length: additionalHosts }, (_, index) => [
        `code-${index}.northwind.test`, { kind: "github", enabled: index % 2 === 0 }
      ]))
    } }),
    discovered: () => directory.current(),
    env: {}
  });
  const status = new ForgeStatusService({
    hosts: () => hosts.statusTargets(),
    probes: [{
      kind: "github",
      cli: "gh",
      installed: async () => true,
      loggedIn: async (host) => {
        credentialReads += 1;
        return host === SAAS || (host === GHE && login !== null);
      }
    }]
  });
  const view = new ForgeHostsView(hosts, async () => {
    await directory.refresh({ force: true });
    await status.list({ force: true });
  });
  // Prime both caches as main does, before the pane has asked for anything.
  await directory.refresh();
  await status.list();
  const bridge = window.pwrgit;
  window.pwrgit = {
    ...bridge,
    platform: "darwin",
    dispatch: async (channel, req) => {
      if (channel === "forge:status") return ok({ forges: await status.list() });
      if (channel === "forge:hosts") {
        if ((req as Req<"forge:hosts">).refresh === true) await view.refresh();
        return ok({ hosts: view.rows(), overrides: view.overrides() });
      }
      if (channel === "settings:update") {
        shortName = (req as Req<"settings:update">).patch.forgeHosts?.[GHE]?.label;
        return ok({});
      }
      throw new Error(`Unexpected command ${channel}`);
    },
    on: (channel, listener) => {
      // Sign-in doors listen for their own attempts; none starts here.
      if (channel === "forge:signInChanged") return () => {};
      if (channel !== "forge:statusChanged") throw new Error(`Unexpected event ${channel}`);
      return status.onChange((forges) => {
        if (!holdPushes) listener({ forges } satisfies EventPayload<"forge:statusChanged">);
      });
    }
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const shortNameInput = () => container.querySelector<HTMLInputElement>(`[aria-label="Short name for ${GHE}"]`)!;
  const mount = () => root.render(<StrictMode><ForgesSettings saving={false} /></StrictMode>);
  try {
    await act(async () => mount());
    await run({
      setLogin: (next) => { login = next; },
      enter: async (route, focusEvents = 1) => {
        if (route === "reopen") {
          await act(async () => root.render(null));
          await act(async () => mount());
        } else if (route === "recheck") {
          const button = [...container.querySelectorAll("button")].find(
            (candidate) => candidate.textContent === "Re-check"
          );
          expect(button).toBeDefined();
          await act(async () => button?.click());
        } else {
          await act(async () => {
            for (let index = 0; index < focusEvents; index += 1) {
              window.dispatchEvent(new Event("focus"));
            }
          });
        }
      },
      row: () => {
        const field = shortNameInput().closest(".settings-field");
        expect(field).not.toBeNull();
        return field?.textContent ?? "";
      },
      scans: () => scans,
      credentialReads: () => credentialReads,
      pane: () => container.textContent,
      delayStatusPushes: () => { holdPushes = true; },
      pauseNextScan: () => {
        let resume!: () => void;
        scanGate = new Promise<void>((resolve) => { resume = resolve; });
        return async () => { await act(async () => resume()); };
      },
      saveShortName: async (name) => {
        const input = shortNameInput();
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, name);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await act(async () => {
          input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        });
        expect(shortName).toBe(name);
      }
    });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    window.pwrgit = bridge;
  }
}

async function replayLogin(
  route: ReturnToPane,
  initialLogin: string | null,
  nextLogin: string | null,
  focusEvents = 1,
  additionalHosts = 0
): Promise<void> {
  await withForges(async (fixture) => {
    const before = fixture.scans();
    const readsBefore = fixture.credentialReads();
    fixture.setLogin(nextLogin);
    await fixture.enter(route, focusEvents);
    if (nextLogin === null) {
      expect(fixture.row()).toContain(`Or run gh auth login --hostname ${GHE} in a terminal.`);
      expect(fixture.row()).not.toContain(`signed in as ${initialLogin}`);
    } else {
      expect(fixture.row()).toContain(`signed in as ${nextLogin}`);
      expect(fixture.row()).not.toContain("Not signed in");
    }
    expect(fixture.scans() - before).toBe(1);
    expect(fixture.credentialReads() - readsBefore).toBe(2 + Math.ceil(additionalHosts / 2));
  }, { initialLogin, additionalHosts });
}

it("picks up a new Enterprise login when returning from the terminal", async () => {
  await replayLogin("focus", null, "northwind-dev");
});

it("picks up a new Enterprise login when reopening the pane", async () => {
  await replayLogin("reopen", null, "northwind-dev");
});

it("refreshes the displayed account after a CLI account switch with unchanged connection status", async () => {
  await replayLogin("focus", "northwind-dev", "release-bot");
});

it("drops the old account after an Enterprise logout while SaaS stays connected", async () => {
  await replayLogin("reopen", "northwind-dev", null);
});

it("does not ask for a login when only host enumeration is unavailable", async () => {
  await withForges(async (fixture) => {
    await fixture.enter("recheck");
    expect(fixture.row()).toContain("added by you");
    expect(fixture.row()).not.toContain("Not signed in");
  }, { initialLogin: "northwind-dev", enumerates: false });
});

it("reads fresh status when the Re-check reply arrives before the status event", async () => {
  await withForges(async (fixture) => {
    fixture.delayStatusPushes();
    fixture.setLogin("northwind-dev");
    await fixture.enter("recheck");
    expect(fixture.pane()).toContain(`Reading pull requests from ${SAAS}, ${GHE}`);
  });
});

it("keeps the new account when a short-name save reads cached rows during a scan", async () => {
  await withForges(async (fixture) => {
    const resume = fixture.pauseNextScan();
    fixture.setLogin("release-bot");
    await fixture.enter("focus");
    try {
      await fixture.saveShortName("Northwind");
      expect(fixture.row()).toContain("signed in as northwind-dev");
    } finally {
      await resume();
    }
    expect(fixture.row()).toContain("signed in as release-bot");
  }, { initialLogin: "northwind-dev" });
});

it.each([false, true])("refreshes after another window return within the focus interval (scan running: %s)", async (running) => {
  vi.useFakeTimers();
  try {
    await withForges(async (fixture) => {
      const before = fixture.scans();
      const resume = running ? fixture.pauseNextScan() : undefined;
      await fixture.enter("focus");
      try {
        fixture.setLogin("release-bot");
        await fixture.enter("focus", 8);
        expect(fixture.scans() - before).toBe(1);
      } finally {
        await resume?.();
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(fixture.row()).toContain("signed in as release-bot");
      expect(fixture.scans() - before).toBe(2);
    }, { initialLogin: "northwind-dev" });
  } finally {
    vi.useRealTimers();
  }
});

it("joins Re-check to a pending background scan without duplicating host probes", async () => {
  await withForges(async (fixture) => {
    const before = fixture.scans();
    const reads = fixture.credentialReads();
    const resume = fixture.pauseNextScan();
    fixture.setLogin("release-bot");
    await fixture.enter("focus");
    try {
      await fixture.enter("recheck");
    } finally {
      await resume();
    }
    expect(fixture.row()).toContain("signed in as release-bot");
    expect(fixture.scans() - before).toBe(1);
    expect(fixture.credentialReads() - reads).toBe(2);
  }, { initialLogin: "northwind-dev" });
});

it("shows the CLI account state after a return, with one scan per action or focus burst", async () => {
  const accounts = fc.constantFrom(null, "northwind-dev", "release-bot");
  await fc.assert(fc.asyncProperty(
    fc.constantFrom<ReturnToPane>("focus", "reopen", "recheck"),
    accounts,
    accounts,
    fc.integer({ min: 1, max: 8 }),
    fc.constantFrom(0, 2, 4, 8),
    async (route, initial, next, focusEvents, additionalHosts) => {
      await replayLogin(route, initial, next, focusEvents, additionalHosts);
    }
  ), { numRuns: 40 });
});
