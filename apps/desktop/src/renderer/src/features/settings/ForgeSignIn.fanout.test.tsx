// @vitest-environment jsdom
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FORGE_PRODUCTS,
  forgeCapabilities,
  type ForgeHostRow,
  type ForgeSignInEvent,
  type ForgeStatus
} from "@pwrgit/shared";

/**
 * Scaling: `forge:signInChanged` reaches every door in every window, so an
 * event burst must cost one fold per door and NO renders for a door it does
 * not belong to. Doors grow with signed-out hosts (`gh` can report dozens of
 * Enterprise instances), and a device flow emits a handful of events per
 * attempt, so a per-event re-render of the card would be O(events × rows).
 *
 * Work counted here: subscriptions (one per door), and React commits of the
 * product card while a burst of other attempts' events arrives. Expected: the
 * subscriptions grow linearly with the doors, and the commits stay at 0 at
 * every size.
 */

const handlers = vi.hoisted(() => ({ list: [] as ((event: ForgeSignInEvent) => void)[] }));
vi.mock("../../lib/pwrgit", () => ({
  dispatch: vi.fn(async () => ({ ok: true, value: null })),
  subscribe: (channel: string, handler: (event: ForgeSignInEvent) => void) => {
    if (channel !== "forge:signInChanged") return () => {};
    handlers.list.push(handler);
    return () => {
      handlers.list = handlers.list.filter((entry) => entry !== handler);
    };
  }
}));

import { ForgeProductSection } from "./ForgeProductSection";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  handlers.list = [];
  (window as unknown as { pwrgit: { platform: string } }).pwrgit = { platform: "darwin" };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

/** `n` Enterprise hosts gh reports, every one signed out (token expired). */
function world(n: number): { rows: ForgeHostRow[]; status: ForgeStatus } {
  const hosts = Array.from({ length: n }, (_, index) => `ghe-${index}.acme.test`);
  return {
    rows: hosts.map((host) => ({
      host,
      kind: "github",
      cli: "gh",
      origin: "cli",
      kindSource: "auto",
      enabled: true,
      enabledSource: "auto"
    })),
    status: {
      kind: "github",
      cli: FORGE_PRODUCTS.github.cli,
      installed: true,
      loggedIn: false,
      capabilities: forgeCapabilities("github"),
      hosts: hosts.map((host) => ({ host, enabled: true, loggedIn: false })),
      assumedHost: { host: "github.com", enabled: true, loggedIn: false }
    }
  };
}

async function measure(n: number): Promise<{ subscriptions: number; commits: number }> {
  const { rows, status } = world(n);
  let commits = 0;
  await act(async () => {
    root.render(
      <Profiler id="card" onRender={() => (commits += 1)}>
        <ForgeProductSection
          kind="github"
          hosts={rows}
          status={status}
          blocked={false}
          loading={false}
          copied={undefined}
          names={new Map()}
          rowError={undefined}
          onWrite={() => {}}
          onCopy={() => {}}
          listed={rows.map((row) => row.host)}
          onAdd={async () => null}
          onSignedIn={() => {}}
        />
      </Profiler>
    );
  });
  const subscriptions = handlers.list.length;
  commits = 0;
  // Another window's attempts: on hosts this card lists (whose doors are
  // idle) and on hosts it does not, through every phase.
  const phases: ForgeSignInEvent["phase"][] = ["starting", "code", "verifying", "failed", "done", "cancelled"];
  await act(async () => {
    for (let index = 0; index < 60; index += 1) {
      const host = index % 2 === 0 ? `ghe-${index % n}.acme.test` : "gitlab.com";
      const event: ForgeSignInEvent = {
        attemptId: `elsewhere-${index}`,
        kind: "github",
        host,
        phase: phases[index % phases.length]!,
        code: "ABCD-0001"
      };
      for (const handler of [...handlers.list]) handler(event);
    }
  });
  return { subscriptions, commits };
}

describe("sign-in event fan-out", () => {
  it("costs one subscription per door and no renders for doors an event is not for", async () => {
    const sizes = [4, 16, 64];
    const results = [];
    for (const n of sizes) results.push(await measure(n));
    // n row doors + the hosted service's door.
    expect(results.map((result) => result.subscriptions)).toEqual(sizes.map((n) => n + 1));
    expect(results.map((result) => result.commits)).toEqual([0, 0, 0]);
  });
});
