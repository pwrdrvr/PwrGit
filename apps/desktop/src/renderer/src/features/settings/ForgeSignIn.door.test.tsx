// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FORGE_PRODUCTS,
  forgeCapabilities,
  ok,
  type ForgeHostRow,
  type ForgeSignInEvent
} from "@pwrgit/shared";

/**
 * The door's lifecycle against main, with the bridge scripted:
 *
 * - an attempt outlives its door, and a remounted door resumes it (Setup shows
 *   one forge's panel at a time; switching chips used to kill the CLI);
 * - a Cancel pressed before `forge:signInStart` answers still stops the
 *   attempt once the reply names it;
 * - a host whose credential is an environment token gets no door.
 */

const bridge = vi.hoisted(() => ({
  calls: [] as { name: string; req: unknown }[],
  current: null as ForgeSignInEvent | null,
  startReply: null as null | ((value: unknown) => void),
  handlers: [] as ((event: ForgeSignInEvent) => void)[]
}));
vi.mock("../../lib/pwrgit", () => ({
  dispatch: async (name: string, req: unknown) => {
    bridge.calls.push({ name, req });
    if (name === "forge:signInCurrent") return ok({ event: bridge.current });
    if (name === "forge:signInStart") {
      return new Promise((resolve) => {
        bridge.startReply = resolve;
      });
    }
    return ok(null);
  },
  subscribe: (_channel: string, handler: (event: ForgeSignInEvent) => void) => {
    bridge.handlers.push(handler);
    return () => {
      bridge.handlers = bridge.handlers.filter((entry) => entry !== handler);
    };
  }
}));

import { ForgeSignInDoor } from "./ForgeSignIn";
import { ForgeProductSection } from "./ForgeProductSection";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  bridge.calls = [];
  bridge.current = null;
  bridge.startReply = null;
  bridge.handlers = [];
  (window as unknown as { pwrgit: { platform: string } }).pwrgit = { platform: "darwin" };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const button = (name: string): HTMLButtonElement => {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent?.trim().startsWith(name) === true
  );
  if (found === undefined) throw new Error(`no button "${name}"`);
  return found;
};
const cancels = (): unknown[] =>
  bridge.calls.filter((call) => call.name === "forge:signInCancel").map((call) => call.req);

describe("ForgeSignInDoor lifecycle", () => {
  it("resumes the sign-in still running on its host after a remount", async () => {
    bridge.current = {
      attemptId: "attempt-7",
      kind: "gitlab",
      host: "gitlab.com",
      phase: "code",
      code: "WDJBMJHT",
      url: "https://gitlab.com/oauth/device"
    };
    await act(async () => root.render(<ForgeSignInDoor kind="gitlab" host="gitlab.com" />));
    expect(container.querySelector(".forge-door__code")?.textContent).toBe("WDJBMJHT");
    // The code is what the focused copy button describes.
    const copy = button("Copy code and open gitlab.com");
    expect(document.getElementById(copy.getAttribute("aria-describedby") ?? "")?.textContent).toBe("WDJBMJHT");
  });

  it("does not cancel its attempt when it unmounts mid-flow", async () => {
    await act(async () => root.render(<ForgeSignInDoor kind="gitlab" host="gitlab.com" />));
    await act(async () => button("Sign in with browser").click());
    await act(async () => {
      for (const handler of bridge.handlers) {
        handler({ attemptId: "attempt-1", kind: "gitlab", host: "gitlab.com", phase: "starting" });
      }
      bridge.startReply?.(ok({ attemptId: "attempt-1" }));
    });
    await act(async () => {
      for (const handler of bridge.handlers) {
        handler({ attemptId: "attempt-1", kind: "gitlab", host: "gitlab.com", phase: "code", code: "WDJBMJHT" });
      }
    });
    await act(async () => root.render(<div />));
    expect(cancels()).toEqual([]);
  });

  it("stops an attempt cancelled before the start reply named it", async () => {
    await act(async () => root.render(<ForgeSignInDoor kind="github" host="github.com" />));
    await act(async () => button("Sign in with browser").click());
    // "Starting gh…" shows a Cancel button; pressed before any reply or event.
    await act(async () => button("Cancel").click());
    expect(cancels()).toEqual([]);
    await act(async () => bridge.startReply?.(ok({ attemptId: "attempt-2" })));
    expect(cancels()).toEqual([{ attemptId: "attempt-2" }]);
  });
});

describe("env-token hosts", () => {
  it("offer no sign-in door: the CLI's credential would be ignored", async () => {
    const row: ForgeHostRow = {
      host: "gitlab.com",
      kind: "gitlab",
      cli: "glab",
      origin: "cli",
      kindSource: "auto",
      enabled: true,
      enabledSource: "auto",
      tokenEnv: "GITLAB_TOKEN"
    };
    await act(async () =>
      root.render(
        <ForgeProductSection
          kind="gitlab"
          hosts={[row]}
          status={{
            kind: "gitlab",
            cli: FORGE_PRODUCTS.gitlab.cli,
            installed: true,
            loggedIn: false,
            capabilities: forgeCapabilities("gitlab"),
            hosts: [{ host: "gitlab.com", enabled: true, loggedIn: false }]
          }}
          blocked={false}
          loading={false}
          copied={undefined}
          names={new Map()}
          rowError={undefined}
          onWrite={() => {}}
          onCopy={() => {}}
          listed={["gitlab.com"]}
          onAdd={async () => null}
          onSignedIn={() => {}}
        />
      )
    );
    const field = [...container.querySelectorAll(".settings-field")].find((entry) =>
      entry.textContent?.includes("gitlab.com")
    );
    expect(field).toBeDefined();
    expect(field?.textContent).not.toContain("Sign in with browser");
  });
});

describe("another account on a signed-in host", () => {
  const status = (kind: "github" | "gitlab", host: string) => ({
    kind,
    cli: FORGE_PRODUCTS[kind].cli,
    installed: true,
    loggedIn: true,
    capabilities: forgeCapabilities(kind),
    hosts: [{ host, enabled: true, loggedIn: true }]
  });
  const signedInRow = (kind: "github" | "gitlab", host: string, extra: Partial<ForgeHostRow> = {}): ForgeHostRow => ({
    host,
    kind,
    cli: FORGE_PRODUCTS[kind].cli,
    origin: "cli",
    kindSource: "auto",
    enabled: true,
    enabledSource: "auto",
    account: "octo-dev",
    ...extra
  });
  const mount = async (kind: "github" | "gitlab", row: ForgeHostRow) =>
    act(async () =>
      root.render(
        <ForgeProductSection
          kind={kind}
          hosts={[row]}
          status={status(kind, row.host)}
          blocked={false}
          loading={false}
          copied={undefined}
          names={new Map()}
          rowError={undefined}
          onWrite={() => {}}
          onCopy={() => {}}
          listed={[row.host]}
          onAdd={async () => null}
          onSignedIn={() => {}}
        />
      )
    );

  it("starts gh's login in add-account mode, with the browser caveat said first", async () => {
    await mount("github", signedInRow("github", "github.com"));
    await act(async () => button("Sign in another account").click());
    expect(container.textContent).toContain("Approve it in a browser signed in to github.com as the other account.");
    await act(async () => button("Sign in with browser").click());
    expect(bridge.calls.find((call) => call.name === "forge:signInStart")?.req).toEqual({
      kind: "github",
      host: "github.com",
      mode: "addAccount"
    });
  });

  /** Opens the add-account door on `row`, starts it, and lands `account`. */
  const addAs = async (row: ForgeHostRow, account: string) => {
    await mount("github", row);
    await act(async () => button("Sign in another account").click());
    await act(async () => button("Sign in with browser").click());
    await act(async () => bridge.startReply?.(ok({ attemptId: "a1" })));
    const done: ForgeSignInEvent = {
      attemptId: "a1",
      kind: "github",
      host: row.host,
      phase: "done",
      account,
      mode: "addAccount"
    };
    await act(async () => {
      for (const handler of [...bridge.handlers]) handler(done);
    });
  };

  it("keeps the way back to the previous account until the reader dismisses it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await addAs(signedInRow("github", "github.com"), "octo-bot");
      expect(container.textContent).toContain("gh made it the active account, so PwrGit now reads github.com as octo-bot.");
      // The plain success line goes after 8s; this one carries an action.
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(button("Keep reading as octo-dev")).toBeDefined();
      await act(async () => button("Dismiss").click());
      expect(container.textContent).not.toContain("Keep reading as");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not call a re-approval of the same account an added one", async () => {
    await addAs(signedInRow("github", "github.com"), "octo-dev");
    const line = container.querySelector(".forge-door__added");
    expect(line?.textContent).toContain("github.com is still signed in as octo-dev");
    expect(line?.textContent).toContain("private window");
    expect(line?.textContent).not.toContain("Signed in octo-dev");
    expect(line?.classList.contains("forge-door__added--same")).toBe(true);
    expect(container.textContent).not.toContain("Keep reading as");
  });

  it("says a GitLab second sign-in replaces the account, and never offers one over an env token", async () => {
    await mount("gitlab", signedInRow("gitlab", "gitlab.com", { account: "o.dev" }));
    await act(async () => button("Sign in as someone else").click());
    expect(container.textContent).toContain("Replaces o.dev on gitlab.com: glab keeps one account per host.");
    await mount("gitlab", signedInRow("gitlab", "gitlab.com", { account: "o.dev", tokenEnv: "GITLAB_TOKEN" }));
    expect(container.textContent).not.toContain("Sign in as someone else");
  });
});
