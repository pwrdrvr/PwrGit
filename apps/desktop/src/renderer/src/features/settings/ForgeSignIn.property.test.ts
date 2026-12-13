import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ForgeSignInEvent, ForgeSignInPhase } from "@pwrgit/shared";
import { foldSignInEvent, type ForgeSignInView } from "./ForgeSignIn";

/**
 * `forge:signInChanged` goes to every window, for every host's attempts, so a
 * door's fold is where "is this mine" is decided. The promises:
 *
 * - An event for another host never changes the door.
 * - Once `forge:signInStart` has answered with an id, an event from any other
 *   attempt never changes the door — a stale attempt's late `failed` must not
 *   overwrite the code a newer one is showing.
 * - A door that is not mid-browser (idle, token, failed, done) ignores events.
 * - The terminal phases leave the browser step: `done` → done, `failed` →
 *   failed, `cancelled` → idle.
 *
 * The oracle is a reference fold written from those rules, driven by event
 * streams that interleave the door's own attempt, another window's attempt on
 * the same host, and other hosts — the deliveries the app can see.
 */

const HOST = "gitlab.com";
const phases: ForgeSignInPhase[] = ["starting", "code", "verifying", "done", "failed", "cancelled"];

type Step = { kind: "event"; event: ForgeSignInEvent } | { kind: "answer"; attemptId: string };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc
      .record({
        attemptId: fc.constantFrom("mine", "other-window", "stale"),
        host: fc.constantFrom(HOST, HOST, "github.com"),
        phase: fc.constantFrom(...phases),
        code: fc.constantFrom("WDJBMJHT", "ABCD-0001")
      })
      .map(({ attemptId, host, phase, code }): Step => ({
        kind: "event",
        event: {
          attemptId,
          kind: host === HOST ? "gitlab" : "github",
          host,
          phase,
          ...(phase === "code" ? { code, url: `https://${host}/oauth/device` } : {}),
          ...(phase === "failed" ? { message: "nope" } : {})
        }
      }))
  },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "answer", attemptId: "mine" }) }
);

/** The rules, restated without the implementation's switch. */
function reference(view: ForgeSignInView, event: ForgeSignInEvent): ForgeSignInView {
  if (view.step !== "browser") return view;
  if (event.host !== HOST) return view;
  if (view.attemptId !== undefined && view.attemptId !== event.attemptId) return view;
  const attemptId = view.attemptId ?? event.attemptId;
  if (event.phase === "done") return { step: "done" };
  if (event.phase === "failed") return { step: "failed", via: "browser", message: event.message ?? "" };
  if (event.phase === "cancelled") return { step: "idle" };
  if (event.phase === "code") return { step: "browser", attemptId, phase: "code", code: event.code!, url: event.url! };
  return { ...view, attemptId, phase: event.phase === "verifying" ? "verifying" : view.phase };
}

/** What the hook does with `forge:signInStart`'s reply. */
function answer(view: ForgeSignInView, attemptId: string): ForgeSignInView {
  return view.step === "browser" && view.attemptId === undefined ? { ...view, attemptId } : view;
}

describe("foldSignInEvent", () => {
  it("only ever moves on this door's own attempt, on this host", () => {
    fc.assert(
      fc.property(fc.array(stepArb, { maxLength: 30 }), (steps) => {
        let actual: ForgeSignInView = { step: "browser", phase: "starting" };
        let expected: ForgeSignInView = actual;
        for (const step of steps) {
          const before = actual;
          if (step.kind === "answer") {
            actual = answer(actual, step.attemptId);
            expected = answer(expected, step.attemptId);
            continue;
          }
          actual = foldSignInEvent(actual, HOST, step.event);
          expected = reference(expected, step.event);
          expect(actual).toEqual(expected);
          if (step.event.host !== HOST) expect(actual).toBe(before);
          if (before.step === "browser" && before.attemptId !== undefined && step.event.attemptId !== before.attemptId) {
            expect(actual).toBe(before);
          }
          if (before.step !== "browser") expect(actual).toBe(before);
        }
      }),
      { numRuns: 300 }
    );
  });

  it("keeps a newer attempt's code when an older attempt fails late", () => {
    const showing: ForgeSignInView = { step: "browser", attemptId: "mine", phase: "code", code: "WDJBMJHT" };
    const late: ForgeSignInEvent = { attemptId: "stale", kind: "gitlab", host: HOST, phase: "failed", message: "x" };
    expect(foldSignInEvent(showing, HOST, late)).toBe(showing);
  });
});
