import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  extractGitSubcommand,
  formatGitLaunchCircuitLogPayload,
  GitLaunchCircuitBreaker,
  isGitLaunchCircuitOpenError,
  sanitizeGitArgsForLog,
  type GitLaunchCircuitLogDetails
} from "./git-launch-circuit-breaker";

describe("GitLaunchCircuitBreaker — rolling-window reference-model MBT oracle", () => {
  it("matches an independent sliding-window reference model across randomized launch and time sequences", () => {
    type Action =
      | { kind: "admit"; dt: number; cwd: string; cmd: string }
      | { kind: "throwIfOpen"; dt: number; cwd: string; cmd: string }
      | { kind: "status"; dt: number };

    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      fc.record({
        kind: fc.constant("admit" as const),
        dt: fc.integer({ min: 0, max: 350 }),
        cwd: fc.constantFrom("/repo/a", "/repo/b", "/repo/c"),
        cmd: fc.constantFrom("status", "rev-parse", "config", "for-each-ref")
      }),
      fc.record({
        kind: fc.constant("throwIfOpen" as const),
        dt: fc.integer({ min: 0, max: 350 }),
        cwd: fc.constantFrom("/repo/a", "/repo/b"),
        cmd: fc.constantFrom("status", "log")
      }),
      fc.record({
        kind: fc.constant("status" as const),
        dt: fc.integer({ min: 0, max: 600 })
      })
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 12 }),
        fc.integer({ min: 50, max: 500 }),
        fc.integer({ min: 100, max: 800 }),
        fc.array(actionArb, { minLength: 10, maxLength: 60 }),
        (maxLaunches, windowMs, cooldownMs, actions) => {
          let now = 10_000;
          const logs: GitLaunchCircuitLogDetails[] = [];
          const breaker = new GitLaunchCircuitBreaker({
            maxLaunches,
            windowMs,
            cooldownMs,
            logIntervalMs: 1_000,
            now: () => now,
            onLog: (details) => logs.push(details)
          });

          // Simple, obviously-correct reference model:
          let refTimes: number[] = [];
          let refOpenUntil = 0;
          let refOpenWindowLaunches = 0;
          let refTotalTrips = 0;
          let refSuppressed = 0;

          const refMaybeClose = () => {
            if (refOpenUntil > 0 && now >= refOpenUntil) {
              refOpenUntil = 0;
              refOpenWindowLaunches = 0;
              refSuppressed = 0;
              refTimes = [];
            }
          };

          for (const action of actions) {
            now += action.dt;
            if (action.kind === "status") {
              refMaybeClose();
              const refOpen = refOpenUntil > now;
              if (!refOpen) refTimes = refTimes.filter((t) => t > now - windowMs);
              const snap = breaker.status();
              expect(snap.open).toBe(refOpen);
              expect(snap.windowLaunches).toBe(refOpen ? refOpenWindowLaunches : refTimes.length);
              expect(snap.totalTrips).toBe(refTotalTrips);
              expect(snap.suppressedSinceOpen).toBe(refSuppressed);
              expect(snap.retryAfterMs).toBe(refOpen ? Math.max(1, Math.ceil(refOpenUntil - now)) : 0);
            } else if (action.kind === "throwIfOpen") {
              refMaybeClose();
              const refOpen = refOpenUntil > now;
              let threw = false;
              try {
                breaker.throwIfOpen({ cwd: action.cwd, args: [action.cmd], purpose: "exec-git" });
              } catch (cause) {
                threw = true;
                expect(isGitLaunchCircuitOpenError(cause)).toBe(true);
              }
              if (refOpen) refSuppressed++;
              expect(threw).toBe(refOpen);
            } else {
              refMaybeClose();
              let expectedReject = false;
              if (refOpenUntil > now) {
                expectedReject = true;
                refSuppressed++;
              } else {
                refTimes = refTimes.filter((t) => t > now - windowMs);
                if (refTimes.length >= maxLaunches) {
                  expectedReject = true;
                  refTotalTrips++;
                  refOpenUntil = now + cooldownMs;
                  refOpenWindowLaunches = refTimes.length;
                  refSuppressed = 1;
                } else {
                  refTimes.push(now);
                }
              }
              let actualReject = false;
              try {
                breaker.admit({ cwd: action.cwd, args: [action.cmd], purpose: "exec-git" });
              } catch (cause) {
                actualReject = true;
                expect(isGitLaunchCircuitOpenError(cause)).toBe(true);
              }
              expect(actualReject).toBe(expectedReject);
            }

            // Every emitted log payload must stay well under logger field compaction limits (<= 16 keys).
            for (const entry of logs) {
              const payload = formatGitLaunchCircuitLogPayload(entry);
              expect(Object.keys(payload).length).toBeLessThanOrEqual(16);
            }
          }
        }
      ),
      { numRuns: 60 }
    );
  });

  it("property: sanitizeGitArgsForLog never leaks URL credentials, tokens, sensitive -c values, or commit bodies", () => {
    const secretArb = fc
      .stringMatching(/^[A-Za-z0-9]{10,24}$/)
      .filter((s) => !s.includes("redacted"));

    fc.assert(
      fc.property(
        secretArb,
        fc.constantFrom("http.extraheader", "credential.helper", "custom.password", "api.token"),
        fc.constantFrom("-m", "--message", "-F", "--file", "--notes"),
        fc.array(fc.string({ maxLength: 30 }), { minLength: 0, maxLength: 20 }),
        (secret, sensitiveKey, msgFlag, extraArgs) => {
          const args = [
            "-c",
            `${sensitiveKey}=Bearer ${secret}`,
            "push",
            `https://alice:${secret}@github.com/org/repo.git?token=${secret}`,
            `ghp_${secret}`,
            msgFlag,
            `commit body containing ${secret}\nsecond line`,
            ...extraArgs
          ];
          const sanitized = sanitizeGitArgsForLog(args);
          const joined = sanitized.join(" ");
          expect(joined).not.toContain(secret);
          // Bounded length: <= 12 args + optional "...(+N more)" suffix.
          expect(sanitized.length).toBeLessThanOrEqual(13);
          // Single-line: no raw control characters survive.
          for (const item of sanitized) {
            expect(item).not.toMatch(/[\r\n\0]/);
            expect(item.length).toBeLessThanOrEqual(120);
          }
        }
      ),
      { numRuns: 100 }
    );
  });

  it("property: extractGitSubcommand ignores leading global options", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("status", "rev-parse", "for-each-ref", "config", "fetch", "worktree"),
        fc.array(
          fc.oneof(
            fc.constant(["-C", "/tmp/repo"]),
            fc.constant(["-c", "core.autocrlf=false"]),
            fc.constant(["--git-dir", "/tmp/repo/.git"]),
            fc.constant(["--no-pager"])
          ),
          { maxLength: 4 }
        ),
        (subcommand, prefixes) => {
          const argv = [...prefixes.flat(), subcommand, "--porcelain"];
          expect(extractGitSubcommand(argv)).toBe(subcommand);
        }
      ),
      { numRuns: 100 }
    );
  });
});
