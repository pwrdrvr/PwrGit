import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createHoverCardBridge,
  type BridgedHoverCard,
  type HoverCardTimers
} from "./hoverCardBridge";
import { pointerAimsAtRect } from "./pointerAim";

const GRACE = 300;
const DELAY = 600;
const REST = 150;
const CARD_RECT = { left: 500, right: 772, top: 200, bottom: 500 };

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; run: () => void }>();
  const timers: HoverCardTimers = {
    set: (run, ms) => {
      const id = nextId++;
      pending.set(id, { at: now + ms, run });
      return id;
    },
    clear: (id) => {
      pending.delete(id);
    },
    now: () => now
  };
  const advance = (ms: number): void => {
    const until = now + ms;
    for (;;) {
      const due = [...pending.entries()]
        .filter(([, timer]) => timer.at <= until)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (due === undefined) break;
      pending.delete(due[0]);
      now = due[1].at;
      due[1].run();
    }
    now = until;
  };
  return { timers, now: () => now, advance };
}

/**
 * Stateful model test for a single shared card across many triggers (as
 * `useProjectCard` shares one card across all index names and repo rows).
 *
 * Rules:
 * - Cold enter waits full `DELAY` (600ms) — no post-close warm window.
 * - Re-entering the active trigger cancels grace and returns 0.
 * - Entering another trigger while a card is open waits `DELAY` if the pointer
 *   aims at the visible card, else `REST` (150ms).
 * - Leaving a trigger starts a `GRACE` timer; moves aiming at the card renew
 *   it; reaching the card cancels it.
 */
type Op =
  | { kind: "enter"; trigger: number }
  | { kind: "leave"; trigger: number }
  | { kind: "enterCard" }
  | { kind: "leaveCard" }
  | { kind: "move"; aimed: boolean }
  | { kind: "advance"; ms: number };

const triggerArb = fc.nat(2);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  triggerArb.map((trigger) => ({ kind: "enter" as const, trigger })),
  triggerArb.map((trigger) => ({ kind: "leave" as const, trigger })),
  fc.constant({ kind: "enterCard" as const }),
  fc.constant({ kind: "leaveCard" as const }),
  fc.boolean().map((aimed) => ({ kind: "move" as const, aimed })),
  fc.integer({ min: 1, max: 700 }).map((ms) => ({ kind: "advance" as const, ms }))
);

function pointerTrail(aimed: boolean): Array<{ x: number; y: number }> {
  return aimed
    ? [
        { x: 100, y: 300 },
        { x: 120, y: 300 },
        { x: 140, y: 300 }
      ]
    : [
        { x: 100, y: 300 },
        { x: 100, y: 320 },
        { x: 100, y: 340 }
      ];
}

describe("pointerAimsAtRect", () => {
  it("recognizes moves heading toward the rect and rejects moves parallel or away", () => {
    expect(pointerAimsAtRect({ x: 100, y: 300 }, { x: 120, y: 300 }, CARD_RECT)).toBe(true);
    expect(pointerAimsAtRect({ x: 100, y: 300 }, { x: 120, y: 298 }, CARD_RECT)).toBe(true);
    expect(pointerAimsAtRect({ x: 100, y: 300 }, { x: 100, y: 340 }, CARD_RECT)).toBe(false);
    expect(pointerAimsAtRect({ x: 100, y: 300 }, { x: 80, y: 300 }, CARD_RECT)).toBe(false);
    // Starting inside the rect never counts as aiming at it.
    expect(pointerAimsAtRect({ x: 600, y: 300 }, { x: 620, y: 300 }, CARD_RECT)).toBe(false);
  });
});

describe("HoverCardBridge", () => {
  it("keeps an open card across any sequence of crossed triggers while aiming at it", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            gap: fc.integer({ min: 4, max: 60 }),
            width: fc.integer({ min: 8, max: 50 })
          }),
          { minLength: 1, maxLength: 4 }
        ),
        fc.integer({ min: 4, max: 12 }),
        fc.integer({ min: 8, max: 16 }),
        (crossed, pxPerFrame, frameMs) => {
          fc.pre(
            crossed.every(({ width }) => (Math.ceil(width / pxPerFrame) + 1) * frameMs < DELAY)
          );
          fc.pre(
            crossed.reduce((sum, { gap, width }) => sum + gap + width + 2 * pxPerFrame, 100) <
              CARD_RECT.left
          );
          const clock = fakeClock();
          const bridge = createHoverCardBridge(GRACE, clock.timers, REST);
          const triggers = [{} as Element, ...crossed.map(() => ({}) as Element)];
          let active: Element | null = triggers[0]!;
          let pendingTimer: number | undefined;
          const card: BridgedHoverCard = {
            hide: () => {
              active = null;
              bridge.hidden(card);
            },
            getRect: () => (active === null ? undefined : CARD_RECT),
            showsFor: (candidate) => active === candidate
          };
          bridge.shown(card);
          let x = 100;
          const y = 300;
          bridge.pointerMoved({ x: x - 2, y }, clock.now());
          bridge.pointerMoved({ x: x - 1, y }, clock.now());
          bridge.leaveTrigger(card);

          const step = (until: number) => {
            while (x < until) {
              x += pxPerFrame;
              clock.advance(frameMs);
              bridge.pointerMoved({ x, y }, clock.now());
            }
          };

          crossed.forEach((seg, idx) => {
            const el = triggers[idx + 1]!;
            step(x + seg.gap);
            const wait = bridge.enterTrigger(card, el, DELAY);
            expect(wait).toBe(DELAY);
            pendingTimer = clock.timers.set(() => {
              active = el;
              bridge.shown(card);
              bridge.keep(card);
            }, wait);
            step(x + seg.width);
            if (pendingTimer !== undefined) {
              clock.timers.clear(pendingTimer);
              pendingTimer = undefined;
            }
            bridge.leaveTrigger(card);
          });

          step(CARD_RECT.left);
          expect(active).toBe(triggers[0]);
          bridge.enterCard(card);
          clock.advance(5_000);
          expect(active).toBe(triggers[0]);
        }
      )
    );
  });

  it("matches the reference state machine across arbitrary pointer sequences", () => {
    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 50 }), (ops) => {
        const clock = fakeClock();
        const bridge = createHoverCardBridge(GRACE, clock.timers, REST);
        const triggers = [0, 1, 2].map(() => ({}) as Element);
        let active: number | undefined;
        let pendingId: number | undefined;

        const card: BridgedHoverCard = {
          hide: () => {
            active = undefined;
            bridge.hidden(card);
          },
          getRect: () => (active === undefined ? undefined : CARD_RECT),
          showsFor: (candidate) =>
            active !== undefined && triggers[active] === candidate
        };

        // Reference model mirroring the promised rules.
        let modelNow = 0;
        let modelSeq = 0;
        let modelActive: number | undefined;
        let modelGrace: { at: number; seq: number } | undefined;
        let modelPending: { trigger: number; at: number; seq: number } | undefined;
        let modelAimedAt: { aimed: boolean; at: number } | undefined;

        const modelIsAiming = (): boolean =>
          modelAimedAt !== undefined &&
          modelAimedAt.aimed &&
          modelNow - modelAimedAt.at <= 100;

        const clearPending = () => {
          if (pendingId !== undefined) {
            clock.timers.clear(pendingId);
            pendingId = undefined;
          }
          modelPending = undefined;
        };

        for (const op of ops) {
          switch (op.kind) {
            case "enter": {
              clearPending();
              const wait = bridge.enterTrigger(card, triggers[op.trigger], DELAY);
              if (wait > 0) {
                pendingId = clock.timers.set(() => {
                  pendingId = undefined;
                  active = op.trigger;
                  bridge.shown(card);
                  bridge.keep(card);
                }, wait);
              }
              if (modelActive !== undefined) {
                modelGrace = undefined;
                if (modelActive !== op.trigger) {
                  const expectedWait = modelIsAiming() ? DELAY : REST;
                  expect(wait).toBe(expectedWait);
                  modelPending = {
                    trigger: op.trigger,
                    at: modelNow + expectedWait,
                    seq: modelSeq++
                  };
                } else {
                  expect(wait).toBe(0);
                }
              } else {
                expect(wait).toBe(DELAY);
                modelPending = {
                  trigger: op.trigger,
                  at: modelNow + DELAY,
                  seq: modelSeq++
                };
              }
              break;
            }
            case "leave": {
              clearPending();
              if (active !== undefined) bridge.leaveTrigger(card);
              if (modelActive !== undefined) {
                modelGrace = { at: modelNow + GRACE, seq: modelSeq++ };
              }
              break;
            }
            case "enterCard": {
              bridge.enterCard(card);
              if (modelActive !== undefined) modelGrace = undefined;
              break;
            }
            case "leaveCard": {
              bridge.leaveCard(card);
              if (modelActive !== undefined) {
                modelGrace = { at: modelNow + GRACE, seq: modelSeq++ };
              }
              break;
            }
            case "move": {
              for (const pt of pointerTrail(op.aimed)) {
                bridge.pointerMoved(pt, clock.now());
              }
              modelAimedAt = { aimed: op.aimed, at: modelNow };
              if (op.aimed && modelActive !== undefined && modelGrace !== undefined) {
                modelGrace = { at: modelNow + GRACE, seq: modelSeq++ };
              }
              break;
            }
            case "advance": {
              clock.advance(op.ms);
              const until = modelNow + op.ms;
              for (;;) {
                const candidates: Array<{
                  kind: "grace" | "pending";
                  at: number;
                  seq: number;
                }> = [];
                if (modelGrace !== undefined && modelGrace.at <= until) {
                  candidates.push({ kind: "grace", ...modelGrace });
                }
                if (modelPending !== undefined && modelPending.at <= until) {
                  candidates.push({ kind: "pending", ...modelPending });
                }
                candidates.sort((a, b) => a.at - b.at || a.seq - b.seq);
                const next = candidates[0];
                if (next === undefined) break;
                modelNow = next.at;
                if (next.kind === "grace") {
                  modelGrace = undefined;
                  modelActive = undefined;
                } else {
                  const target = modelPending!.trigger;
                  modelPending = undefined;
                  modelGrace = undefined;
                  modelActive = target;
                }
              }
              modelNow = until;
              break;
            }
          }
          expect(active).toBe(modelActive);
        }
      })
    );
  });

  it("never carries warmth across a closed card", () => {
    const clock = fakeClock();
    const bridge = createHoverCardBridge(GRACE, clock.timers, REST);
    const a = {} as Element;
    const b = {} as Element;
    let active: Element | null = a;
    const card: BridgedHoverCard = {
      hide: () => {
        active = null;
        bridge.hidden(card);
      },
      showsFor: (el) => active === el
    };
    bridge.shown(card);
    card.hide();
    // Immediately after closing, entering another trigger still pays full DELAY.
    expect(bridge.enterTrigger(card, b, DELAY)).toBe(DELAY);
  });

  it("treats backward clock jumps as stale instead of falsely aiming", () => {
    let now = 500;
    const timers: HoverCardTimers = {
      set: () => 1,
      clear: () => undefined,
      now: () => now
    };
    const bridge = createHoverCardBridge(GRACE, timers, REST);
    const a = {} as Element;
    const b = {} as Element;
    const card: BridgedHoverCard = {
      hide: () => undefined,
      getRect: () => CARD_RECT,
      showsFor: (el) => el === a
    };
    bridge.shown(card);
    bridge.pointerMoved({ x: 100, y: 300 }, 500);
    bridge.pointerMoved({ x: 120, y: 300 }, 510);
    // Clock jumps backward below the latest sample timestamp.
    now = 450;
    expect(bridge.enterTrigger(card, b, DELAY)).toBe(REST);
  });

  it("prunes stale pre-pause samples and deduplicates paired identical points", () => {
    const clock = fakeClock();
    const bridge = createHoverCardBridge(GRACE, clock.timers, REST);
    const a = {} as Element;
    const b = {} as Element;
    const card: BridgedHoverCard = {
      hide: () => undefined,
      getRect: () => CARD_RECT,
      showsFor: (el) => el === a
    };
    bridge.shown(card);

    // Pre-pause sample, then a >100ms reading pause.
    bridge.pointerMoved({ x: 80, y: 300 }, clock.now());
    clock.advance(400);

    // Only two fresh moves toward the card (plus paired mouseover/mousemove
    // duplicates at the same point) must still register as aiming.
    bridge.pointerMoved({ x: 100, y: 300 }, clock.now());
    clock.advance(16);
    bridge.pointerMoved({ x: 120, y: 300 }, clock.now());
    bridge.pointerMoved({ x: 120, y: 300 }, clock.now());
    bridge.pointerMoved({ x: 120, y: 300 }, clock.now());
    expect(bridge.enterTrigger(card, b, DELAY)).toBe(DELAY);
  });
});
