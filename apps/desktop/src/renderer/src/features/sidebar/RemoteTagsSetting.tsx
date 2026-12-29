import type { ReactNode } from "react";
import type { RemoteSummary, RemoteTagMode } from "@pwrgit/shared";

const MODES: { mode: RemoteTagMode; label: string }[] = [
  { mode: "show", label: "Show" },
  { mode: "hide", label: "Hide" },
  { mode: "skip", label: "Don’t fetch" }
];

/**
 * A remote's Tags setting on its Remotes-tab card: Show, Hide, or Don't
 * fetch (`tagOpt --no-tags`). The published remote's tags are the
 * repository's releases, so hiding them is not offered.
 * Design: design/Upstream Tags After Moving On - UX Review.dc.html, 2a.
 */
export function RemoteTagsSetting({
  remote,
  publisher,
  busy,
  onPick
}: {
  remote: RemoteSummary;
  publisher: string | undefined;
  busy: boolean;
  onPick: (mode: RemoteTagMode) => void;
}) {
  const setting = remote.tagVisibility;
  const mode = setting?.mode ?? "show";
  const name = remote.name;
  // A setting made before this remote became the publisher stays editable,
  // so it can go back to Show (main refuses anything else for it).
  if (name === publisher && mode === "show") {
    return (
      <div className="refs-remote-card__tags">
        <span className="refs-remote-card__tags-key">Tags</span>
        <p className="refs-remote-card__tags-note">
          Published, so always shown.
        </p>
      </div>
    );
  }
  let note: ReactNode = null;
  if (name === publisher) {
    note = (
      <>
        Published, so always shown.
        {mode === "skip" && (
          <>
            {" "}
            Fetches skip them (<code>tagOpt --no-tags</code>).
          </>
        )}
      </>
    );
  } else if (mode === "skip") {
    note = (
      <>
        Fetches skip them (<code>tagOpt --no-tags</code>). The ones already here are hidden.
      </>
    );
  } else if (mode === "hide") {
    note = (
      <>
        {setting?.auto === true && "Hidden because this fork moved on. "}
        Fetches still bring new ones.
      </>
    );
  } else if (remote.tagOpt === "no-tags") {
    note = (
      <>
        Fetches skip them (<code>tagOpt --no-tags</code>).
      </>
    );
  }
  return (
    <div className="refs-remote-card__tags">
      <span className="refs-remote-card__tags-key" id={`remote-tags-${name}`}>
        Tags
      </span>
      <div className="refs-remote-card__tags-body">
        <div
          className="refs-remote-card__tags-seg"
          role="radiogroup"
          aria-labelledby={`remote-tags-${name}`}
          aria-busy={busy}
        >
          {MODES.filter((option) => name !== publisher || option.mode === "show" || option.mode === mode).map((option) => (
            <label key={option.mode} className={option.mode === mode ? "is-selected" : ""}>
              <input
                type="radio"
                name={`remote-tags-${name}`}
                value={option.mode}
                checked={option.mode === mode}
                aria-disabled={busy}
                onChange={() => {
                  if (!busy && option.mode !== mode) onPick(option.mode);
                }}
              />
              {option.label}
            </label>
          ))}
        </div>
        {note !== null && <p className="refs-remote-card__tags-note">{note}</p>}
      </div>
    </div>
  );
}
