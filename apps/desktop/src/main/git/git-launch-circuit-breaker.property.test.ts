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
      | { kind: "status"; dt: number };

    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      fc.record({
        kind: fc.constant("admit" as const),
        dt: fc.integer({ min: 0, max: 350 }),
        cwd: fc.constantFrom("/repo/a", "/repo/b", "/repo/c"),
        cmd: fc.constantFrom("status", "rev-parse", "config", "for-each-ref")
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
        fc.integer({ min: 100, max: 600 }),
        fc.array(actionArb, { minLength: 10, maxLength: 60 }),
        (maxLaunches, windowMs, cooldownMs, logIntervalMs, actions) => {
          let now = 10_000;
          const logs: GitLaunchCircuitLogDetails[] = [];
          const breaker = new GitLaunchCircuitBreaker({
            maxLaunches,
            windowMs,
            cooldownMs,
            logIntervalMs,
            now: () => now,
            onLog: (details) => logs.push(details)
          });

          // Simple, obviously-correct reference model (including rate-limited log events):
          let refTimes: number[] = [];
          let refOpenUntil = 0;
          let refOpenWindowLaunches = 0;
          let refTotalTrips = 0;
          let refSuppressed = 0;
          let refLastLogAt = Number.NEGATIVE_INFINITY;
          const refEvents: Array<{ event: "opened" | "still-open" | "closed"; suppressed: number }> = [];

          const refMaybeClose = () => {
            if (refOpenUntil > 0 && now >= refOpenUntil) {
              const suppressed = refSuppressed;
              refOpenUntil = 0;
              refOpenWindowLaunches = 0;
              refSuppressed = 0;
              refTimes = [];
              if (suppressed > 0) {
                refEvents.push({ event: "closed", suppressed });
              }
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
            } else {
              refMaybeClose();
              let expectedReject = false;
              if (refOpenUntil > now) {
                expectedReject = true;
                refSuppressed++;
                if (now - refLastLogAt >= logIntervalMs) {
                  refLastLogAt = now;
                  refEvents.push({ event: "still-open", suppressed: refSuppressed });
                }
              } else {
                refTimes = refTimes.filter((t) => t > now - windowMs);
                if (refTimes.length >= maxLaunches) {
                  expectedReject = true;
                  refTotalTrips++;
                  refOpenUntil = now + cooldownMs;
                  refOpenWindowLaunches = refTimes.length;
                  refSuppressed = 1;
                  refLastLogAt = now;
                  refEvents.push({ event: "opened", suppressed: 1 });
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

            expect(
              logs.map((entry) => ({ event: entry.event, suppressed: entry.suppressedSinceOpen }))
            ).toEqual(refEvents);

            // Every emitted log payload must stay well under logger field compaction limits (<= 14 keys).
            for (const entry of logs) {
              const payload = formatGitLaunchCircuitLogPayload(entry);
              expect(Object.keys(payload).length).toBeLessThanOrEqual(14);
            }
          }
        }
      ),
      { numRuns: 60 }
    );
  });

  it("property: sanitizeGitArgsForLog never leaks URL credentials, tokens, sensitive config values, or commit bodies", () => {
    const secretArb = fc
      .stringMatching(/^[A-Za-z0-9]{10,24}$/)
      .filter((s) => !s.includes("redacted"));

    fc.assert(
      fc.property(
        secretArb,
        fc.constantFrom("http.extraheader", "credential.helper", "custom.password", "api.token", "ssh.passphrase"),
        fc.constantFrom("-m", "--message", "-F", "--file", "--notes", "-am", "-sm"),
        fc.array(fc.string({ maxLength: 30 }), { minLength: 0, maxLength: 20 }),
        (secret, sensitiveKey, msgFlag, extraArgs) => {
          const args = [
            "-c",
            `${sensitiveKey}=Bearer ${secret}`,
            "push",
            `https://alice:p@${secret}@github.com/org/repo.git?private_token=${secret}&secret=${secret}`,
            `ghp_${secret}`,
            msgFlag,
            `commit body containing ${secret}\nsecond line`,
            `-F/tmp/${secret}.txt`,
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

          // Positional `git config` values for sensitive keys must also never leak.
          const configSanitized = sanitizeGitArgsForLog([
            "config",
            "--local",
            sensitiveKey,
            `X-Custom: ${secret}`
          ]);
          expect(configSanitized.join(" ")).not.toContain(secret);

          // Config keys containing URL credentials/tokens in subsections must be redacted.
          const urlKeySanitized = sanitizeGitArgsForLog([
            "-c",
            `url.https://alice:${secret}@github.com/.insteadOf=https://github.com/`,
            "-c",
            `http.https://ghp_${secret}@github.com/.sslVerify=true`,
            "fetch"
          ]);
          expect(urlKeySanitized.join(" ")).not.toContain(secret);

          // Bundled short flags with inline commit body/file (-am<body...>, -aF<file...>) must be redacted.
          const inlineBundledSanitized = sanitizeGitArgsForLog([
            "commit",
            `-amSecret body ${secret}`,
            `-aF/tmp/${secret}.txt`
          ]);
          expect(inlineBundledSanitized.join(" ")).not.toContain(secret);

          // Git 2.46+ `git config set --comment <note> <sensitive-key> <secret>` must keep positional alignment.
          const configCommentSanitized = sanitizeGitArgsForLog([
            "config",
            "set",
            "--comment",
            "added by tool",
            sensitiveKey,
            `opaque-${secret}`
          ]);
          expect(configCommentSanitized.join(" ")).not.toContain(secret);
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
