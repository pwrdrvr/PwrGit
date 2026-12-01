import { useRef } from "react";
import { HISTORY_PRESETS } from "@pwrgit/shared";
import type {
  CloneHistoryChoice,
  CloneHistoryPick,
  CloneHistoryState,
  CustomHistoryUnit
} from "./clone-history";

/**
 * "Recent history only": a checkbox, and once it is on, one row of choices —
 * three by age, three by commits, and Custom, which becomes a small amount
 * and unit in its own place only when picked (it almost never is). Drawn at
 * open and never forge-dependent. Design: Shallow Clones - UX Review, turn 1.
 */
export function CloneHistoryRow({
  state,
  choice,
  busy,
  onChange
}: {
  state: CloneHistoryState;
  choice: CloneHistoryChoice;
  busy: boolean;
  onChange: (next: CloneHistoryState) => void;
}) {
  const customRef = useRef<HTMLInputElement>(null);
  const pick = (next: CloneHistoryPick): void => {
    onChange({ ...state, pick: next });
    if (next === "custom") window.requestAnimationFrame(() => customRef.current?.focus());
  };
  const choiceButton = (id: CloneHistoryPick, label: string) => (
    <button
      key={id}
      type="button"
      className={`clone-history__choice${state.pick === id ? " is-on" : ""}`}
      aria-pressed={state.pick === id}
      disabled={busy}
      onClick={() => pick(id)}
    >
      {label}
    </button>
  );
  return (
    <div
      className={`clone-history${state.on ? " is-on" : ""}${choice.toggleDisabled ? " is-disabled" : ""}`}
    >
      <input
        id="clone-history-toggle"
        type="checkbox"
        checked={state.on}
        disabled={busy || choice.toggleDisabled}
        aria-describedby="clone-history-detail"
        onChange={(event) => onChange({ ...state, on: event.target.checked })}
      />
      <span>
        <label htmlFor="clone-history-toggle">
          <strong>Recent history only</strong>
        </label>
        {state.on && choice.unavailable === null && (
          <span className="clone-history__choices" role="group" aria-label="How much history">
            {HISTORY_PRESETS.map((preset, index) => (
              <span key={preset.id} className="clone-history__slot">
                {index === 3 && <span className="clone-history__sep" aria-hidden="true" />}
                {choiceButton(preset.id, preset.label)}
              </span>
            ))}
            <span className="clone-history__sep" aria-hidden="true" />
            {state.pick === "custom" ? (
              <span className="clone-history__custom">
                <input
                  ref={customRef}
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  aria-label="Custom amount"
                  aria-invalid={choice.error !== null}
                  value={state.customText}
                  disabled={busy}
                  onChange={(event) => onChange({ ...state, customText: event.target.value })}
                />
                <select
                  aria-label="Custom unit"
                  value={state.customUnit}
                  disabled={busy}
                  onChange={(event) =>
                    onChange({ ...state, customUnit: event.target.value as CustomHistoryUnit })
                  }
                >
                  <option value="commits">commits</option>
                  <option value="days">days</option>
                </select>
              </span>
            ) : (
              choiceButton("custom", "Custom…")
            )}
          </span>
        )}
        <small
          id="clone-history-detail"
          className={choice.error === null ? undefined : "clone-history__error"}
        >
          {choice.detail}
        </small>
      </span>
    </div>
  );
}
