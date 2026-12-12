import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ToastHost } from "../../../src/renderer/src/features/shell/ToastHost";
import { dismissToastGroup, showInfoToast } from "../../../src/renderer/src/lib/toast";
import "../../../src/renderer/src/styles/app.css";

/**
 * The real `ToastHost` (and the `AppUpdateToast` it hosts) against a fake
 * preload bridge, with contrived data: one Help → Check for Updates walked
 * through every phase, and a standing sticky notice above it.
 */

if (new URLSearchParams(location.search).get("theme") === "dark") {
  delete document.documentElement.dataset["theme"];
}
document.documentElement.dataset["platform"] = "darwin";

const listeners = new Map<string, Set<(payload: unknown) => void>>();
const emit = (event: string, payload: unknown) => {
  for (const handler of listeners.get(event) ?? []) handler(payload);
};

Object.assign(window, {
  pwrgit: {
    profileId: "demo",
    platform: "darwin",
    on(event: string, handler: (payload: unknown) => void) {
      const handlers = listeners.get(event) ?? new Set();
      handlers.add(handler);
      listeners.set(event, handlers);
      return () => handlers.delete(handler);
    },
    async dispatch(command: string) {
      switch (command) {
        case "app:readUpdateStatus":
          return { ok: true, value: { status: "idle" } };
        case "diagnostics:readStartupCpuProfile":
          return { ok: true, value: null };
        case "app:cancelUpdateDownload":
          return { ok: true, value: { canceled: true } };
        default:
          return { ok: false, error: { kind: "fixture", code: "none", message: `No fixture for ${command}` } };
      }
    }
  }
});

const MB = 1024 * 1024;

export type Phase = { label: string; events: [channel: string, payload: unknown][] };

/** One menu check from the first tick to the Restart offer. */
export function checkPhases(version: string): Phase[] {
  const total = 118.4 * MB;
  const downloading = (percent: number | undefined, bytes: boolean): Phase => ({
    label: `downloading ${percent ?? "?"}%${bytes ? " +bytes" : ""}`,
    events: [["app:updateStatus", {
      status: "downloading", version,
      ...(percent === undefined ? {} : { percent }),
      ...(bytes ? { transferred: Math.round(total * (percent ?? 0) / 100), total, bytesPerSecond: 8.3 * MB } : {})
    }]]
  });
  return [
    { label: "checking", events: [["app:updateCheckResult", { status: "checking" }], ["app:updateStatus", { status: "checking" }]] },
    { label: "available", events: [["app:updateStatus", { status: "available", version }]] },
    downloading(undefined, false),
    downloading(0, false),
    downloading(3, true),
    downloading(47, true),
    downloading(99, true),
    downloading(100, false),
    {
      label: "downloaded",
      events: [["app:updateStatus", { status: "downloaded", version }], ["app:updateCheckResult", { status: "downloaded", version }]]
    }
  ];
}

export type Box = { x: number; y: number; width: number; height: number };
export type Measure = {
  /** The update card (the stack's last child), or null when none is drawn. */
  card: Box | null;
  /** The card's trailing button — the slot a click aimed at Cancel lands in. */
  trailing: { box: Box; label: string } | null;
  /** Every card in the stack, with how far its box-shadow reaches past it. */
  cards: { box: Box; reach: { left: number; right: number; top: number; bottom: number } }[];
  /** What the host lets paint: its padding box, cut to the viewport. */
  clip: Box;
  viewport: Box;
};

const box = (r: DOMRect): Box => ({ x: r.x, y: r.y, width: r.width, height: r.height });

function shadowReach(element: Element): Measure["cards"][number]["reach"] {
  const shadow = getComputedStyle(element).boxShadow;
  const reach = { left: 0, right: 0, top: 0, bottom: 0 };
  if (shadow === "none") return reach;
  // Strip colors (which may contain commas), then one shadow per comma.
  for (const layer of shadow.replace(/(rgba?|color|oklch|hsla?)\([^)]*\)/g, "").split(",")) {
    if (/\binset\b/.test(layer)) continue;
    const [x = 0, y = 0, blur = 0, spread = 0] = [...layer.matchAll(/(-?[\d.]+)px/g)].map((m) => Number(m[1]));
    const out = blur + spread;
    reach.left = Math.max(reach.left, out - x);
    reach.right = Math.max(reach.right, out + x);
    reach.top = Math.max(reach.top, out - y);
    reach.bottom = Math.max(reach.bottom, out + y);
  }
  return reach;
}

function measure(): Measure {
  const host = document.querySelector<HTMLElement>(".toast-host")!;
  const style = getComputedStyle(host);
  const r = host.getBoundingClientRect();
  const left = Math.max(0, r.left + parseFloat(style.borderLeftWidth));
  const top = Math.max(0, r.top + parseFloat(style.borderTopWidth));
  const right = Math.min(innerWidth, r.right - parseFloat(style.borderRightWidth));
  const bottom = Math.min(innerHeight, r.bottom - parseFloat(style.borderBottomWidth));
  const children = [...host.children].filter((child) => child.getBoundingClientRect().height > 0);
  const card = children.at(-1) ?? null;
  let trailing: Measure["trailing"] = null;
  if (card !== null) {
    for (const button of card.querySelectorAll("button")) {
      const b = button.getBoundingClientRect();
      if (b.width === 0) continue;
      if (trailing === null || b.right > trailing.box.x + trailing.box.width) {
        // The visible label only: a slot button also carries its reserved
        // labels, invisibly, after it.
        trailing = { box: box(b), label: button.getAttribute("aria-label") ?? button.firstChild?.textContent ?? "" };
      }
    }
  }
  return {
    card: card === null ? null : box(card.getBoundingClientRect()),
    trailing,
    cards: children.map((child) => ({ box: box(child.getBoundingClientRect()), reach: shadowReach(child) })),
    clip: { x: left, y: top, width: right - left, height: bottom - top },
    viewport: { x: 0, y: 0, width: innerWidth, height: innerHeight }
  };
}

/** Two frames, then every finite animation (a card's enter slide) at rest:
 *  a transform mid-flight would read as a shift. The indeterminate sweep is
 *  infinite and moves only its own bar. */
const frame = async () => {
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  await Promise.all(
    document.getAnimations()
      .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
      .map((animation) => animation.finished.catch(() => undefined))
  );
};

const harness = {
  ready: (async () => {
    await Promise.all(
      ['500 12.5px "Geist Sans"', '600 13px "Geist Sans"', '700 10.5px "Geist Sans"', '500 10.5px "Geist Mono"', '600 11px "Geist Mono"', '400 11px "Geist Mono"'].map(
        (font) => document.fonts.load(font)
      )
    );
    await document.fonts.ready;
    createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <ToastHost repos={[]} onReveal={() => {}} />
      </StrictMode>
    );
    await frame();
  })(),
  checkPhases,
  async emit(events: Phase["events"]) {
    for (const [channel, payload] of events) emit(channel, payload);
    await frame();
  },
  /** A standing, grouped notice above the update card — the screenshot's CPU capture. */
  async notice(on: boolean) {
    if (!on) {
      dismissToastGroup("hot-cpu-profile");
    } else {
      showInfoToast({
        key: "hot-cpu-profile:/example/renderer-hot-0001.cpuprofile",
        title: "Renderer CPU profile captured",
        message: "Saved renderer-hot-0001.cpuprofile. Matched Spike (threshold 50% over one 2 s sample; measured 69.0% at trigger, 69.0% peak).",
        facts: [
          { label: "Source", value: "Local app on widget-studio.local" },
          { label: "Captured", value: "Dec 12, 2026, 12:36:19 AM EST" },
          { label: "Session", value: "hot-cpu-2026-12-11-2304-a56fa3" }
        ],
        sticky: true,
        dismissGroup: { key: "hot-cpu-profile", label: "CPU profile notices" },
        copyText: "renderer-hot-0001.cpuprofile"
      });
    }
    await frame();
  },
  /** `n` standing, ungrouped cards: enough of them overflow the column. */
  async crowd(n: number) {
    for (let i = 0; i < n; i++) {
      showInfoToast({
        key: `crowd:${i}`,
        title: `widget-${String(i + 1).padStart(2, "0")} needs attention`,
        message: "Its origin could not be reached. Fetch again once the network is back.",
        sticky: true
      });
    }
    await frame();
  },
  /** The host's scroll state and whether it takes the pointer itself. */
  hostPointer() {
    const host = document.querySelector<HTMLElement>(".toast-host")!;
    return {
      overflows: host.scrollHeight > host.clientHeight,
      pointerEvents: getComputedStyle(host).pointerEvents
    };
  },
  measure
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
