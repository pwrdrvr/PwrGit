import { useRef, useState } from "react";
import { canonicalForgeHostname, forgeProduct, type ForgeKind } from "@pwrgit/shared";

/**
 * Adds one of a product's hosts by hand, inline in that product's card.
 *
 * The product is settled by which card the field is in, leaving one thing to
 * type. It was a modal once; a modal for one text field only hid the list the
 * new host lands in.
 */
export function AddForgeHostField(props: {
  kind: ForgeKind;
  /** Hostnames already on the list — every product's, not just this one's, so a
   *  duplicate is refused in front of the user instead of rewriting an existing
   *  host's product. */
  listed: readonly string[];
  /** The list has not loaded yet: the duplicate check cannot run, and an add
   *  that lands on an existing host rewrites its product. */
  unavailable: boolean;
  onAdd: (host: string) => Promise<string | null>;
}) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; seq: number } | undefined>();
  const submitting = useRef(false);
  const { field, placeholder } = forgeProduct(props.kind).addHost;
  const errorId = `add-forge-host-${props.kind}-error`;

  /** Re-keyed on every rejection, even an identical one: React bails out of a
   *  state update to the same string, so resubmitting an unchanged bad value
   *  left the `role="alert"` node untouched and a screen reader silent. */
  const reject = (text: string): void => {
    setError((current) => ({ text, seq: (current?.seq ?? 0) + 1 }));
  };

  const submit = async (): Promise<void> => {
    // A ref, not `busy`: Enter key-repeat delivers two keydowns before React
    // has re-rendered with the new state, and both used to submit.
    if (submitting.current || busy || props.unavailable) return;
    // Mirrors the Add button's own unavailable condition.
    if (value.trim() === "") return;
    // Canonicalized HERE, with the function the write path uses. Main silently
    // drops a key it cannot canonicalize, so a pasted URL would otherwise
    // dispatch, succeed, and add no row.
    const host = canonicalForgeHostname(value);
    if (host === null) {
      // Deliberately not a list of causes: the shared regex also rejects
      // underscores, a trailing dot and non-ASCII labels.
      reject("That is not a hostname. Enter one like github.example.com.");
      return;
    }
    if (props.listed.includes(host)) {
      reject(`${host} is already on the list.`);
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError(undefined);
    const submitted = value;
    try {
      const message = await props.onAdd(host);
      // Cleared only if it still holds what was sent: the field stays
      // editable while the write is in flight, and a second hostname typed in
      // that gap must not be wiped by the first one's success.
      if (message === null) setValue((current) => (current === submitted ? "" : current));
      else reject(message);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="settings-add-host">
      <div className="settings-field__actions">
        <input
          aria-label={field}
          aria-invalid={error !== undefined}
          {...(error === undefined ? {} : { "aria-describedby": errorId })}
          autoComplete="off"
          className="settings-input settings-input--host"
          placeholder={placeholder}
          spellCheck={false}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setError(undefined);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void submit();
            }
          }}
        />
        {/* In-flight is aria-disabled, never disabled: Chromium blurs a
            disabled element. An empty field or an unloaded list is a
            genuinely unavailable action, so that half keeps `disabled`. */}
        <button
          aria-disabled={busy}
          aria-label={`Add ${field}`}
          className="settings-button"
          type="button"
          disabled={props.unavailable || value.trim() === ""}
          onClick={() => void submit()}
        >
          {busy ? "Adding…" : "Add"}
        </button>
      </div>
      {error !== undefined && (
        <span className="settings-field__error" id={errorId} key={error.seq} role="alert">
          {error.text}
        </span>
      )}
    </div>
  );
}
