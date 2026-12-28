import type { ReactElement } from "react";

/**
 * A button label that never changes the button's width. Every label it can show
 * is measured (`.steady-label::after`); only `text` is drawn or read out.
 */
export function SteadyLabel(props: { text: string; options: readonly string[] }): ReactElement {
  return (
    <span className="steady-label" data-options={props.options.join("\n")}>
      {props.text}
    </span>
  );
}

/** The common case: "Fetch" that reads "Fetching…" while it works. */
export function BusyLabel(props: {
  busy: boolean;
  idle: string;
  working: string;
}): ReactElement {
  return (
    <SteadyLabel
      text={props.busy ? props.working : props.idle}
      options={[props.idle, props.working]}
    />
  );
}
