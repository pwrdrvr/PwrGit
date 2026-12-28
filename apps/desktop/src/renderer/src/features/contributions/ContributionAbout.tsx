import type { ReactElement } from "react";
import {
  localContributionDate,
  type ContributionLedger
} from "@pwrgit/shared";
import { lineCoverage } from "./contribution-view";

const TERMS: readonly (readonly [string, string])[] = [
  ["Merged by me", "PRs you merged, whoever wrote them."],
  ["My PRs merged", "PRs you wrote, whoever merged them."],
  ["Averages and streaks", "Complete days only. Today counts toward totals."],
  ["Typical by now", "The average at this time of day over the last 30 complete days."],
  [
    "Lines",
    "Lines added and deleted in merged PRs and direct commits. Each change counts once."
  ],
  ["Uncounted PRs", "Left out of line totals until their counts are read."],
  ["Saved history", "The last 400 days, kept on this computer."]
];

/** What each figure counts, how much is saved, and the way to clear it. */
export function ContributionAbout(props: {
  saved: readonly ContributionLedger[];
  timezone: string;
  formatDay: (day: string, year?: boolean) => string;
  canClear: boolean;
  onClear: () => void;
}): ReactElement {
  return (
    <details className="activity-section activity-about">
      <summary>About these numbers</summary>
      <dl>
        {TERMS.map(([term, meaning]) => (
          <div key={term}>
            <dt>{term}</dt>
            <dd>{meaning}</dd>
          </div>
        ))}
        {props.saved.map((ledger) => {
          const lines = lineCoverage([ledger]);
          const facts = [
            `${lines.total.toLocaleString()} PRs`,
            `${lines.counted.toLocaleString()} with line counts`,
            ...(lines.commits
              ? [
                  `${lines.commits.toLocaleString()} direct ${lines.commits === 1 ? "commit" : "commits"}`
                ]
              : []),
            ...(ledger.coveredFrom
              ? [
                  `since ${props.formatDay(localContributionDate(new Date(ledger.coveredFrom), props.timezone), true)}`
                ]
              : [])
          ];
          return (
            <div key={ledger.identity.host}>
              <dt>{ledger.identity.host}</dt>
              <dd>{facts.join(" · ")}</dd>
            </div>
          );
        })}
      </dl>
      <button
        type="button"
        className="activity-control"
        aria-disabled={!props.canClear}
        onClick={() => {
          if (props.canClear) props.onClear();
        }}
      >
        Clear saved data…
      </button>
    </details>
  );
}
