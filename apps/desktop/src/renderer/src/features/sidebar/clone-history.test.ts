import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  HISTORY_PRESETS,
  MAX_HISTORY_DAYS,
  MAX_HISTORY_DEPTH,
  validateHistoryLimit,
  type CloneProtocol,
  type ForgeHost
} from "@pwrgit/shared";
import { cloneHistoryChoice, INITIAL_CLONE_HISTORY, type CloneHistoryPick } from "./clone-history";

const protocols: CloneProtocol[] = ["ssh", "https", "cli"];
const hosts: ForgeHost[] = ["github", "gitlab", "gitcafe", "other"];
const picks: CloneHistoryPick[] = [...HISTORY_PRESETS.map((preset) => preset.id), "custom"];

describe("cloneHistoryChoice", () => {
  // Rule: a limit is sent only when the row is on, the choice is valid and the
  // source can honour it — and then it is one main accepts. In every other
  // on-state Clone is blocked with a reason: the request never silently
  // becomes a full clone. Off is always a full clone that blocks nothing.
  it("sends a valid limit, or blocks with a reason, and never both or neither while on", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.constantFrom(...picks),
        fc.oneof(fc.integer({ min: -5, max: MAX_HISTORY_DEPTH + 5 }).map(String), fc.string()),
        fc.constantFrom("days", "commits") as fc.Arbitrary<"days" | "commits">,
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom(...protocols),
        fc.constantFrom(...hosts),
        (on, pick, customText, customUnit, forking, local, protocol, host) => {
          const choice = cloneHistoryChoice({ on, pick, customText, customUnit }, { forking, local, protocol, host });
          if (!on) {
            expect(choice.history).toBeUndefined();
            expect(choice.blocksSubmit).toBe(false);
            expect(choice.error).toBeNull();
            return;
          }
          expect(choice.toggleDisabled).toBe(false);
          expect(choice.history === undefined).toBe(choice.blocksSubmit);
          expect(choice.blocksSubmit).toBe(choice.error !== null);
          if (choice.history !== undefined) expect(validateHistoryLimit(choice.history)).toEqual(choice.history);
          if (forking || (!local && protocol === "cli" && host === "gitcafe")) expect(choice.history).toBeUndefined();
          if (choice.history !== undefined && pick === "custom") {
            const amount = choice.history.kind === "days" ? choice.history.days : choice.history.commits;
            expect(choice.history.kind).toBe(customUnit);
            expect(amount).toBe(Number(customText.trim()));
            expect(amount).toBeLessThanOrEqual(customUnit === "days" ? MAX_HISTORY_DAYS : MAX_HISTORY_DEPTH);
          }
        }
      )
    );
  });

  const ssh = { forking: false, local: false, protocol: "ssh", host: "github" } as const;

  it("starts off, and turning it on selects one year", () => {
    expect(cloneHistoryChoice(INITIAL_CLONE_HISTORY, ssh).history).toBeUndefined();
    const on = cloneHistoryChoice({ ...INITIAL_CLONE_HISTORY, on: true }, ssh);
    expect(on.history).toEqual({ kind: "days", days: 365 });
    expect(on.detail).toContain("Commits older than a year aren’t downloaded.");
  });

  it("says what each kind keeps", () => {
    expect(cloneHistoryChoice({ ...INITIAL_CLONE_HISTORY, on: true, pick: "90d" }, ssh).detail).toContain(
      "Commits older than 90 days aren’t downloaded."
    );
    expect(cloneHistoryChoice({ ...INITIAL_CLONE_HISTORY, on: true, pick: "1000c" }, ssh).detail).toContain(
      "Each branch and tag keeps the latest 1,000 commits"
    );
  });

  it("asks for an amount when Custom is picked, and checks it against its unit", () => {
    const custom = { ...INITIAL_CLONE_HISTORY, on: true, pick: "custom" as const };
    expect(cloneHistoryChoice(custom, ssh).error).toBe("Enter a number of commits.");
    expect(cloneHistoryChoice({ ...custom, customText: "2500" }, ssh).history).toEqual({ kind: "commits", commits: 2500 });
    expect(cloneHistoryChoice({ ...custom, customText: "45", customUnit: "days" }, ssh).history).toEqual({ kind: "days", days: 45 });
    expect(cloneHistoryChoice({ ...custom, customText: "20000", customUnit: "days" }, ssh).error).toContain("1 to 10,000");
    expect(cloneHistoryChoice({ ...custom, customText: "1", customUnit: "days" }, ssh).detail).toContain(
      "Commits older than a day aren’t downloaded."
    );
  });

  it("names the GitCafe CLI as the reason, and lets SSH and other CLIs through", () => {
    const on = { ...INITIAL_CLONE_HISTORY, on: true };
    expect(cloneHistoryChoice(on, { ...ssh, protocol: "cli", host: "gitcafe" }).error).toBe("Needs SSH or HTTPS.");
    expect(cloneHistoryChoice(on, { ...ssh, host: "gitcafe" }).history).toBeDefined();
    expect(cloneHistoryChoice(on, { ...ssh, protocol: "cli", host: "gitlab" }).history).toBeDefined();
  });
});
