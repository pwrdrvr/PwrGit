import { useEffect, useState, type ReactElement } from "react";
import { SteadyLabel } from "./BusyLabel";

type Outcome = "copied" | "failed" | null;

/**
 * A copy button that answers in its own label ("Copied"), at its own width, so
 * nothing beside or below it moves. `copy` rejects when the clipboard refuses.
 */
export function CopyButton(props: {
  label: string;
  /** The full name, when several buttons share one label. */
  ariaLabel?: string;
  className: string;
  disabled?: boolean;
  copy: () => Promise<void>;
}): ReactElement {
  const [outcome, setOutcome] = useState<Outcome>(null);
  useEffect(() => {
    if (outcome === null) return;
    const timer = window.setTimeout(() => setOutcome(null), 2000);
    return () => window.clearTimeout(timer);
  }, [outcome]);
  // The button holds room for every answer, so the refusal is one short word.
  const answer = outcome === "copied" ? "Copied" : outcome === "failed" ? "Failed" : "";
  return (
    <>
      <button
        {...(props.ariaLabel === undefined ? {} : { "aria-label": props.ariaLabel })}
        className={props.className}
        disabled={props.disabled}
        type="button"
        onClick={() => {
          void props.copy().then(
            () => setOutcome("copied"),
            () => setOutcome("failed")
          );
        }}
      >
        <SteadyLabel text={answer || props.label} options={[props.label, "Copied", "Failed"]} />
      </button>
      <span className="a11y-sr-only" role="status">
        {outcome === "failed" ? "Couldn’t copy" : answer}
      </span>
    </>
  );
}
