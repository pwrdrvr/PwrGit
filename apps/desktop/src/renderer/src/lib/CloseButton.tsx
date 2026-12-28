import type { ReactElement } from "react";
import { CloseGlyph } from "./CloseGlyph";
import { hoverTooltip, useViewportTooltip } from "./useViewportTooltip";

/**
 * The one way to close a dialog, pane or popover: a round accent button at the
 * trailing end of its header. `escape` is false only where Esc does something
 * else. `label` names what closes when "Close" alone would be ambiguous.
 */
export function CloseButton(props: {
  onClose: () => void;
  label?: string;
  disabled?: boolean;
  escape?: boolean;
}): ReactElement {
  const tip = useViewportTooltip();
  const handlers = hoverTooltip(tip, props.escape === false ? "Close" : "Close (Esc)");
  return (
    <>
      <button
        type="button"
        className="close-button"
        aria-label={props.label ?? "Close"}
        disabled={props.disabled}
        onClick={props.onClose}
        {...handlers}
        // A dialog that opens focuses its first control, often this one. That is
        // not a request for the tooltip; tabbing here from inside it is.
        onFocus={(event) => {
          const surface = event.currentTarget.closest('[role="dialog"]');
          const from = event.relatedTarget;
          if (surface !== null && !(from instanceof Node && surface.contains(from))) return;
          handlers.onFocus(event);
        }}
      >
        <CloseGlyph />
      </button>
      {tip.tooltipNode}
    </>
  );
}
