import { renderToStaticMarkup } from "react-dom/server";
import fc from "fast-check";
import { expect, it } from "vitest";
import type { ContributionProgress } from "@pwrgit/shared";
import { ContributionNotice } from "./ContributionNotice";

const progress = fc.option(
  fc.record<ContributionProgress>({
    stage: fc.constantFrom("discovering", "authored", "repositories", "timelines", "lines", "commits"),
    completed: fc.nat(500),
    total: fc.option(fc.nat(500), { nil: null })
  }),
  { nil: null }
);

it("shows at most one message whatever is wrong, and Backfill exactly when there is a gap", () => {
  fc.assert(
    fc.property(
      fc.record({
        error: fc.option(fc.constant("E."), { nil: undefined }),
        collecting: fc.boolean(),
        progress,
        resetsAt: fc.option(fc.constant("3:40 PM"), { nil: null }),
        problem: fc.option(fc.constant("P."), { nil: undefined }),
        disconnected: fc.boolean(),
        gap: fc.option(fc.constant("Sep 1 – Sep 9"), { nil: null }),
        canBackfill: fc.boolean()
      }),
      (state) => {
        const html = renderToStaticMarkup(<ContributionNotice {...state} onBackfill={() => {}} />);
        const count = (text: string | RegExp) => html.split(text).length - 1;
        expect(count("activity-banner ") + count('activity-banner"')).toBeLessThanOrEqual(1);
        expect(count("<strong>")).toBeLessThanOrEqual(1);
        expect(count(">Backfill<")).toBe(state.gap === null ? 0 : 1);
        // A failure is never hidden behind a quieter message.
        if (state.error) expect(html).toContain("Couldn’t load accounts.");
        // Nothing to say, nothing on screen.
        const quiet =
          !state.error &&
          !state.collecting &&
          !["lines", "commits"].includes(state.progress?.stage ?? "") &&
          !state.resetsAt &&
          !state.problem &&
          !state.disconnected &&
          state.gap === null;
        expect(html === "").toBe(quiet);
      }
    )
  );
});
