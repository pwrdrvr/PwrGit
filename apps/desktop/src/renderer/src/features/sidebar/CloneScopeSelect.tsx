import { useRef } from "react";
import { FORGE_KINDS, forgeLabel, type ForgeKind } from "@pwrgit/shared";
import { isMacPlatform } from "../../lib/platform";
import { cloneScopeSettingsKind, cloneScopeSettingsValue, stepsClosedSelect } from "./clone-dialog";

/**
 * The Clone dialog's "Search in" select: where a search looks, then a
 * Settings → Forges group that opens Settings on one product's card.
 *
 * Never disabled for having one instance or none. The Settings group is always
 * somewhere to go, and a select disabled while drawn as live read as broken.
 * Drawn at one fixed width from the first frame (`.clone-search-scope`), so
 * discovery that lands while the dialog is open changes its options, never
 * the field under it.
 */
export function CloneScopeSelect(props: {
  /** The chosen instance's hostname; null searches every signed-in one. */
  value: string | null;
  disabled: boolean;
  allLabel: string;
  /** `value` names an instance that is no longer signed in. */
  unavailable: boolean;
  instances: readonly { host: ForgeKind; hostname: string }[];
  onScope: (hostname: string | null) => void;
  onSettings: (kind: ForgeKind) => void;
}) {
  const { value, instances } = props;
  /** The key being handled steps the select while closed, so the `change`
   *  it fires is not a pick. Chromium fires that `change` inside the key's own
   *  task, so the flag is cleared on the next one: a later pick that sends no
   *  key or pointer event (VoiceOver) is never swallowed by a stale flag. */
  const stepped = useRef(false);
  /** When the last printable key landed; Space continues a typeahead begun
   *  less than a second before. */
  const typedAt = useRef(-Infinity);
  return (
    <label className="clone-search-scope">
      Search in
      <select
        data-clone-scope=""
        value={value ?? ""}
        disabled={props.disabled}
        onKeyDown={(event) => {
          const typing = event.timeStamp - typedAt.current < 1000;
          if (event.key.length === 1 && (event.key !== " " || typing)) typedAt.current = event.timeStamp;
          stepped.current = stepsClosedSelect(event.key, event.altKey, isMacPlatform(), typing);
          window.setTimeout(() => {
            stepped.current = false;
          }, 0);
        }}
        onMouseDown={() => {
          stepped.current = false;
        }}
        onChange={(event) => {
          const fromStep = stepped.current;
          stepped.current = false;
          const settingsKind = cloneScopeSettingsKind(event.target.value);
          // A Settings entry opens Settings and changes nothing here: the
          // select stays controlled by the scope, so React puts the shown
          // value back. Stepped onto with the keyboard, it only goes back.
          if (settingsKind !== null) {
            if (!fromStep) props.onSettings(settingsKind);
          } else {
            props.onScope(event.target.value || null);
          }
        }}
      >
        <option value="">{props.allLabel}</option>
        {props.unavailable && value !== null && <option value={value} disabled>{value} (unavailable)</option>}
        {instances.length > 1 && instances.map(({ host: kind, hostname }) => (
          <option key={hostname} value={hostname}>{forgeLabel(kind)} · {hostname}</option>
        ))}
        <optgroup label="Settings → Forges">
          {FORGE_KINDS.map((kind) => (
            <option key={kind} value={cloneScopeSettingsValue(kind)}>Add {forgeLabel(kind)} host…</option>
          ))}
        </optgroup>
      </select>
    </label>
  );
}
