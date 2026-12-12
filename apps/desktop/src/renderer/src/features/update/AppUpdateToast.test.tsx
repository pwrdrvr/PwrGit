// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ok, type AppUpdateStatus, type EventChannel } from "@pwrgit/shared";

const dispatchMock = vi.hoisted(() => vi.fn());
const subscribeMock = vi.hoisted(() => vi.fn());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: subscribeMock
}));

import { AppUpdateToast } from "./AppUpdateToast";
import { dismissToast, subscribeToasts, type Toast } from "../../lib/toast";

type Handler = (payload: unknown) => void;

let handlers: Map<EventChannel, Handler[]>;
let container: HTMLDivElement;
let root: Root;
let toasts: Toast[];
let unsubscribeToasts: () => void;

function emit(channel: EventChannel, payload: unknown): Promise<void> {
  return act(async () => {
    for (const handler of handlers.get(channel) ?? []) handler(payload);
  });
}

/** What is drawn, without the copies the card stacks invisibly to hold its
 *  height (every status line, every label a button slot can hold). */
function visibleText(node: Element = container): string {
  const copy = node.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll("[aria-hidden='true']")) hidden.remove();
  return copy.textContent ?? "";
}

function button(label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (candidate) =>
      candidate.getAttribute("aria-hidden") !== "true" &&
      visibleText(candidate) === label
  );
}

/** The Restart offer for `version`: the version rides in the tag, so the
 *  status line is one every phase of the card can reserve. */
function expectOffer(version: string): void {
  expect(visibleText()).toContain("Update ready");
  expect(visibleText()).toContain("Downloaded. Restart PwrGit to install it.");
  expect(container.querySelector(".app-update__tag")?.textContent).toBe(`v${version}`);
}

function progressBar(): HTMLElement | null {
  return container.querySelector("[role='progressbar']");
}

async function mount(initial: AppUpdateStatus): Promise<void> {
  dispatchMock.mockImplementation((name: string) =>
    Promise.resolve(
      name === "app:readUpdateStatus" ? ok(initial) : ok({ status: "restarting" })
    )
  );
  await act(async () => {
    root.render(<AppUpdateToast />);
  });
}

beforeEach(() => {
  handlers = new Map();
  subscribeMock.mockImplementation((channel: EventChannel, handler: Handler) => {
    handlers.set(channel, [...(handlers.get(channel) ?? []), handler]);
    return () => {
      handlers.set(
        channel,
        (handlers.get(channel) ?? []).filter((entry) => entry !== handler)
      );
    };
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  // The toast store is module state shared by every test in this file, and
  // subscribing hands over whatever it already holds — clear that first.
  toasts = [];
  unsubscribeToasts = subscribeToasts((next) => {
    toasts = next;
  });
  for (const toast of [...toasts]) dismissToast(toast.id);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  unsubscribeToasts();
  vi.clearAllMocks();
});

describe("AppUpdateToast", () => {
  it("stays out of the way until an update is downloaded", async () => {
    await mount({ status: "idle" });
    expect(visibleText()).toBe("");

    await emit("app:updateStatus", { status: "downloading", version: "0.9.0" });
    expect(visibleText()).toBe("");

    await emit("app:updateStatus", { status: "downloaded", version: "0.9.0" });
    expectOffer("0.9.0");
  });

  it("shows a downloaded update that landed before the window mounted", async () => {
    await mount({ status: "downloaded", version: "0.9.0" });
    expectOffer("0.9.0");
  });

  it("restarts through the install command and reports its refusal", async () => {
    await mount({ status: "downloaded", version: "0.9.0" });
    dispatchMock.mockResolvedValue(
      ok({ status: "error", message: "Dev preview (v420.0.0): no." })
    );

    await act(async () => button("Restart")?.click());

    expect(dispatchMock).toHaveBeenLastCalledWith(
      "app:installUpdate",
      undefined
    );
    expect(visibleText()).toContain("Dev preview (v420.0.0): no.");
    expect(button("Restart")?.disabled).toBe(false);
  });

  it("keeps a dismissal until a newer version is offered", async () => {
    await mount({ status: "downloaded", version: "0.9.0" });

    await act(async () => button("Dismiss")?.click());
    expect(visibleText()).toBe("");

    await emit("app:updateStatus", { status: "downloaded", version: "0.9.0" });
    expect(visibleText()).toBe("");

    await emit("app:updateStatus", { status: "downloaded", version: "1.0.0" });
    expectOffer("1.0.0");
  });

  it("brings a dismissed update back when the user asks the menu again", async () => {
    await mount({ status: "downloaded", version: "0.9.0" });
    await act(async () => button("Dismiss")?.click());
    expect(visibleText()).toBe("");

    await emit("app:updateCheckResult", { status: "checking" });
    await emit("app:updateCheckResult", {
      status: "downloaded",
      version: "0.9.0"
    });

    expectOffer("0.9.0");
    // The sticky toast carries the outcome, so the transient notice must go
    // rather than claim a check is still running next to the answer.
    expect(toasts).toHaveLength(0);
  });

  it("brings the offer back without the restart failure that preceded it", async () => {
    await mount({ status: "downloaded", version: "0.9.0" });
    dispatchMock.mockResolvedValue(
      ok({ status: "error", message: "Restart refused." })
    );
    await act(async () => button("Restart")?.click());
    expect(visibleText()).toContain("Restart refused.");

    await act(async () => button("Dismiss")?.click());
    await emit("app:updateCheckResult", {
      status: "downloaded",
      version: "0.9.0"
    });

    expectOffer("0.9.0");
    expect(visibleText()).not.toContain("Restart refused.");
  });

  it("reports a menu check live, then hands the outcome to the toast stack", async () => {
    await mount({ status: "idle" });

    await emit("app:updateCheckResult", { status: "checking" });
    // The live card, NOT a countdown toast: the check has no fixed duration,
    // so nothing may drain toward a dismissal while it is still working.
    expect(visibleText()).toContain("Checking for updates");
    expect(toasts).toHaveLength(0);
    expect(progressBar()?.getAttribute("aria-valuenow")).toBe(null);

    await emit("app:updateCheckResult", {
      status: "no-update",
      version: "0.8.0"
    });

    expect(visibleText()).toBe("");
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.title).toBe("PwrGit is up to date");
    expect(toasts[0]?.message).toBe("You’re running v0.8.0.");
    // Nothing is broken, so the toast doesn't offer Logs / Copy.
    expect(toasts[0]?.showLogsAction).toBe(false);
  });

  it("follows the download with a meter and a way out", async () => {
    await mount({ status: "idle" });
    await emit("app:updateCheckResult", { status: "checking" });

    await emit("app:updateStatus", { status: "available", version: "1.0.0" });
    expect(visibleText()).toContain("Starting the download…");
    expect(visibleText()).toContain("v1.0.0");

    await emit("app:updateStatus", {
      status: "downloading",
      version: "1.0.0",
      percent: 42,
      transferred: 50_000_000,
      total: 118_000_000,
      bytesPerSecond: 3_300_000
    });

    // The bar carries the percent; the line carries the bytes once there are
    // any, and the version stays in the tag.
    expect(visibleText()).toContain("47.7 MB of 112.5 MB · 3.1 MB/s");
    expect(visibleText()).toContain("v1.0.0");
    expect(progressBar()?.getAttribute("aria-valuenow")).toBe("42");
    // Still not a countdown toast, and still nothing in the stack to expire.
    expect(toasts).toHaveLength(0);

    await act(async () => button("Cancel")?.click());
    expect(dispatchMock).toHaveBeenLastCalledWith(
      "app:cancelUpdateDownload",
      undefined
    );
    expect(button("Canceling…")?.getAttribute("aria-disabled")).toBe("true");

    await emit("app:updateCheckResult", {
      status: "canceled",
      version: "1.0.0"
    });

    expect(visibleText()).toBe("");
    expect(toasts[0]?.title).toBe("Download canceled");
    // A cancel is not a failure: no danger eyebrow, no Logs button.
    expect(toasts[0]?.tone).toBe("info");
    expect(toasts[0]?.showLogsAction).toBe(false);
  });

  it("keeps keyboard focus on the way out when the download lands", async () => {
    // The trailing slot is Cancel while downloading and Dismiss once ready.
    // A keypress meant for Cancel as the download finishes must dismiss, not
    // restart into the update the user was trying to stop.
    await mount({ status: "idle" });
    await emit("app:updateCheckResult", { status: "checking" });
    await emit("app:updateStatus", { status: "downloading", version: "1.0.0", percent: 99 });
    button("Cancel")?.focus();
    expect(document.activeElement).toBe(button("Cancel"));

    await emit("app:updateStatus", { status: "downloaded", version: "1.0.0" });

    expect(document.activeElement?.getAttribute("aria-label")).toBe("Dismiss update notification");
  });

  it("stays silent while a background check downloads", async () => {
    await mount({ status: "idle" });

    // No `app:updateCheckResult` — nobody asked, so nothing may appear until
    // there is something to act on.
    await emit("app:updateStatus", { status: "checking" });
    await emit("app:updateStatus", {
      status: "downloading",
      version: "1.0.0",
      percent: 30
    });

    expect(visibleText()).toBe("");
    expect(toasts).toHaveLength(0);
  });

  it("picks the live card up mid-download when a check joins one", async () => {
    // Help -> Check for Updates while a background download is already
    // running joins it in main, so the `checking` tick arrives after the
    // status has moved on. Rewinding the card to "Checking for updates" there
    // would report a step that is already finished.
    await mount({ status: "downloading", version: "1.0.0", percent: 70 });

    await emit("app:updateCheckResult", { status: "checking" });

    expect(visibleText()).toContain("70% downloaded");
    expect(visibleText()).not.toContain("Asking GitHub");
  });

  it("drops the live card the moment the download is ready to install", async () => {
    await mount({ status: "idle" });
    await emit("app:updateCheckResult", { status: "checking" });
    await emit("app:updateStatus", {
      status: "downloading",
      version: "1.0.0",
      percent: 99
    });
    expect(visibleText()).toContain("Downloading update");

    await emit("app:updateStatus", { status: "downloaded", version: "1.0.0" });

    expect(visibleText()).not.toContain("Downloading update");
    expectOffer("1.0.0");
  });

  it("reports an unavailable updater without dressing it as a failure", async () => {
    await mount({ status: "idle" });

    await emit("app:updateCheckResult", {
      status: "skipped",
      reason: "Linux builds are updated by installing a newer package."
    });

    expect(toasts[0]?.title).toBe("Updates unavailable");
    expect(toasts[0]?.message).toBe(
      "Linux builds are updated by installing a newer package."
    );
    expect(toasts[0]?.showLogsAction).toBe(false);
  });

  it("names the version a menu check started downloading", async () => {
    await mount({ status: "idle" });

    await emit("app:updateCheckResult", {
      status: "available",
      version: "1.0.0"
    });

    expect(toasts[0]?.title).toBe("Update available");
    expect(toasts[0]?.message).toContain("v1.0.0");
  });

  it("reports a failed menu check as an error toast", async () => {
    await mount({ status: "idle" });

    await emit("app:updateCheckResult", { status: "checking" });
    await emit("app:updateCheckResult", {
      status: "error",
      message: "GitHub releases request failed with 404"
    });

    expect(visibleText()).toBe("");
    expect(toasts[0]?.title).toBe("Update check failed");
    expect(toasts[0]?.showLogsAction).toBe(true);
  });

  it("links the version it asks you to restart into", async () => {
    // "Restart to update to v0.9.0" was a dead end: the CHANGELOG bundled in
    // the running build cannot describe the build being offered.
    await mount({ status: "downloaded", version: "0.9.0" });

    await act(async () => button("Release notes")?.click());

    expect(dispatchMock).toHaveBeenLastCalledWith("shell:openExternal", {
      url: "https://github.com/pwrdrvr/PwrGit/releases/tag/v0.9.0"
    });
  });

  it("links the version while it is still downloading", async () => {
    // This card stands for minutes, which is exactly when reading what is
    // coming is worth doing.
    await mount({ status: "idle" });
    await emit("app:updateCheckResult", { status: "checking" });
    // `checking` names no version, so there is nothing to link to yet — and a
    // control that only sometimes exists has to be pinned in both states.
    expect(button("Release notes")).toBeUndefined();

    await emit("app:updateStatus", {
      status: "downloading",
      version: "1.0.0",
      percent: 42
    });
    await act(async () => button("Release notes")?.click());

    expect(dispatchMock).toHaveBeenLastCalledWith("shell:openExternal", {
      url: "https://github.com/pwrdrvr/PwrGit/releases/tag/v1.0.0"
    });
  });

  it("hands the settled outcome's version to the toast stack", async () => {
    // "You're running v0.8.0" is the only place that version appears, so the
    // card that says it carries the way to read what is in it.
    await mount({ status: "idle" });
    await emit("app:updateCheckResult", { status: "checking" });
    await emit("app:updateCheckResult", {
      status: "no-update",
      version: "0.8.0"
    });

    expect(toasts[0]?.notesUrl).toBe(
      "https://github.com/pwrdrvr/PwrGit/releases/tag/v0.8.0"
    );
  });

  it("leaves an outcome that names no version without a link", async () => {
    await mount({ status: "idle" });
    await emit("app:updateCheckResult", { status: "checking" });
    await emit("app:updateCheckResult", {
      status: "skipped",
      reason: "Linux builds are updated by installing a newer package."
    });

    expect(toasts[0]?.notesUrl).toBeUndefined();
  });

  it("offers no link for a version that is not shaped like a tag", async () => {
    // The composer screens on shape, so this is where the control disappears.
    // It cannot screen out a well-formed version that was never tagged — the
    // dev fake's `420.0.0` keeps its link and lands on GitHub's 404.
    await mount({ status: "downloaded", version: "main-dirty" });

    expectOffer("main-dirty");
    expect(button("Release notes")).toBeUndefined();
  });
});

it("keeps Linux fallback instructions visible and copies only the runnable command", async () => {
  await mount({ status: "idle" });
  const command = 'curl -fL -o "PwrGit-linux-x64.deb" "https://example.test/PwrGit.deb" && sudo apt install "./PwrGit-linux-x64.deb"';
  await emit("app:updateCheckResult", { status: "error", message: "Download failed", manualUpdate: {
    description: "Close PwrGit and run this command in a terminal.", command
  } });
  expect(toasts).toHaveLength(1);
  expect(toasts[0]).toMatchObject({ sticky: true, copyLabel: "Copy update command", copyText: command, detail: command });
  expect(toasts[0]?.message).toContain("Close PwrGit");
});

it("renders a failed installation's manual command next to the retry offer", async () => {
  await mount({ status: "downloaded", version: "1.2.3" });
  dispatchMock.mockResolvedValueOnce(ok({ status: "error", message: "Not authorized", manualUpdate: {
    description: "Close PwrGit and install manually.", command: "sudo apt install ./fixture.deb"
  } }));
  await act(async () => { button("Restart")?.click(); });
  expect(visibleText()).toContain("Not authorized");
  expect(visibleText()).toContain("sudo apt install ./fixture.deb");
  expect(button("Restart")?.disabled).toBe(false);
  const clipboard = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: clipboard } });
  await act(async () => { button("Copy update command")?.click(); });
  expect(clipboard).toHaveBeenCalledWith("sudo apt install ./fixture.deb");
});
