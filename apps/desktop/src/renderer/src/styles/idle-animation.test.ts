import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * An idle window draws nothing.
 *
 * Even a composited CSS animation can keep Chromium submitting frames. The
 * HEAD ring's endless `head-pulse` kept a one-repository window at a steady
 * ~7% renderer + GPU CPU for as long as HEAD was in view. The offscreen
 * Electron window reported about 60 output frames/s with the pulse, 0 after
 * it finished. The hidden graph harness checks compositor layer assignment.
 *
 * So an `infinite` animation may only run on something that exists or
 * matches while work is in flight: a spinner, a busy state, an indeterminate
 * bar. Each one is listed here with what gates it. A new `infinite` must join
 * the list with its gate, or be made finite.
 */

const here = dirname(fileURLToPath(import.meta.url));
const strip = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, "");
/** Every stylesheet under the renderer's `src`, not just app.css: feature
 *  folders carry their own (`features/contributions/contributions.css`). */
const rendererSrc = resolve(here, "..");
const css = readdirSync(rendererSrc, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".css"))
  .map((file) => strip(readFileSync(join(rendererSrc, file), "utf8")))
  .join("\n");

/** Every rule as [selectors, body], `@media` contents included. */
const rules = [...css.matchAll(/([^@{};\s][^{};]*)\{([^{}]*)\}/g)].map((m) => ({
  selectors: m[1]!.split(",").map((s) => s.trim().replace(/\s+/g, " ")),
  body: m[2]!
}));

/** Selector -> what mounts or matches it only while work is running. */
const IN_FLIGHT_ONLY: Record<string, string> = {
  ".clone-destination-progress__dot": "CloneRepoDialog, while destinationsLoading",
  ".clone-progress__track.is-indeterminate > span": "clone/fork progress with no percent yet",
  ".bulk-sync__spinner": "bulk sync / clones panel while running",
  ".bulk-sync__bar:not(.sidebar-toolbar__progress):not(.bulk-sync-toast__bar):not(.sync-run-card__bar) > .is-in-flight:not(.is-empty):not(.is-halted)::before": "expanded bulk sync dialog bar, repositories in flight",
  ".prune__spinner": "prune / reclaim panels while working",
  ".refs-tag-source__spin": "TagSourceStrip while checking",
  ".ssh-trust__spin": "SshHostTrustCard, mounted only while the host key is being checked",
  ".removal-toast__spinner": "App, while removalProgress !== null",
  ".pr-chip--checks-running .pr-chip__dot": "PR chip while checks run",
  '[aria-busy="true"] > .refresh-glyph': "refresh controls while busy",
  ".wt-btn__spinner": "sync/pull/push buttons while in flight",
  ".app-toast__track--indeterminate > span": "update toast, indeterminate download",
  ".cr-view__src.is-busy .cr-view__src-dot": "change-request source while loading",
  ".forge-door__spinner": "ForgeSignInDoor while a sign-in runs: starting, verifying, or a CLI waiting on the browser"
};

const endless = rules.filter(({ body }) =>
  /(?:^|;)\s*animation(?:-iteration-count)?\s*:[^;]*\binfinite\b/.test(body)
);

describe("idle animations", () => {
  it("runs `infinite` animations only on in-flight state", () => {
    const unlisted = endless
      .flatMap((rule) => rule.selectors)
      .filter((selector) => !(selector in IN_FLIGHT_ONLY));
    expect(unlisted).toEqual([]);
  });

  it("lists no selector the stylesheet no longer animates forever", () => {
    const live = new Set(endless.flatMap((rule) => rule.selectors));
    expect(Object.keys(IN_FLIGHT_ONLY).filter((s) => !live.has(s))).toEqual([]);
  });

  it("settles HEAD's ring at the opacity its pulse ends on", () => {
    const body = rules
      .filter((rule) => rule.selectors.includes(".graph-lanes .head-ring"))
      .map((rule) => rule.body)
      .join(";");
    // A few pulses to find HEAD, not a count that runs for minutes.
    const count = /animation\s*:\s*head-pulse\b[^;]*\s(\d+)\s*;/.exec(body)?.[1];
    expect(count).toBeDefined();
    expect(Number(count)).toBeLessThanOrEqual(5);
    // Without a resting value the ring would jump to opacity 1 when the
    // pulse stops; the keyframes start and end at 0.9.
    expect(body).toMatch(/(?:^|;)\s*opacity\s*:\s*0\.9\s*;/);
  });
});
