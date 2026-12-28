import { useState } from "react";
import { createRoot } from "react-dom/client";
import { BusyLabel } from "../../../src/renderer/src/lib/BusyLabel";
import { CloseButton } from "../../../src/renderer/src/lib/CloseButton";
import "../../../src/renderer/src/styles/fonts.css";
import "../../../src/renderer/src/styles/tokens.css";
import "../../../src/renderer/src/styles/app.css";

/** Every busy label in a real button class, beside a neighbour it must not move. */
const LABELS: [className: string, idle: string, working: string][] = [
  ["refs-row-action", "Fetch", "Fetching…"],
  ["modal__create", "Create", "Creating…"],
  ["modal__cancel", "Cancel", "Cancelling…"],
  ["settings-button", "Re-check", "Checking…"],
  ["settings-button settings-button--quiet", "Check for Update", "Checking…"],
  ["modal__create", "Review push", "Fetching and comparing…"]
];

function Parts() {
  const [busy, setBusy] = useState(false);
  return (
    <div className="app" style={{ display: "block", padding: 24, height: "auto" }}>
      <button id="toggle" onClick={() => setBusy((on) => !on)}>
        Toggle
      </button>
      {LABELS.map(([className, idle, working]) => (
        <div key={idle} className="row" style={{ display: "flex", gap: 8, marginTop: 12 }}>
          <button type="button" className={className}>
            <BusyLabel busy={busy} idle={idle} working={working} />
          </button>
          <span className="neighbour">next</span>
        </div>
      ))}
      <div role="dialog" style={{ display: "flex", marginTop: 12 }}>
        <CloseButton onClose={() => undefined} />
      </div>
    </div>
  );
}

void Promise.all([...document.fonts].map((face) => face.load())).then(() => {
  createRoot(document.getElementById("root")!).render(<Parts />);
});
