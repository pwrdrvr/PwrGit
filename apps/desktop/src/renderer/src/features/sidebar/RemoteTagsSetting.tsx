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
          Published: the Tags tab compares every local tag with <code>{name}</code>&rsquo;s, so its tags always show.
        </p>
      </div>
    );
  }
  let note;
  if (name === publisher) {
    note = (
      <>
        Published: its tags always show, so this setting does nothing.
        {mode === "skip" && (
          <>
            {" "}
            Its <code>tagOpt --no-tags</code> still stops a fetch bringing them.
          </>
        )}{" "}
        Pick Show to clear it.
      </>
    );
  } else if (mode === "skip") {
    note = (
      <>
        A fetch of <code>{name}</code> brings no tags (<code>tagOpt --no-tags</code>), in PwrGit or a terminal. Its tags
        already here are hidden.
        {setting?.tagOptSetByPwrGit === false && " The setting was already in this clone’s config, and PwrGit leaves it there."}
      </>
    );
  } else if (mode === "hide") {
    note = (
      <>
        {setting?.auto === true && <>Hidden because you moved on from <code>{name}</code>. </>}
        Its tags stay in the repository but leave the sidebar, the lineage and the Tags tab&rsquo;s All. A fetch of{" "}
        <code>{name}</code> still brings new ones.
      </>
    );
  } else if (remote.tagOpt === "no-tags") {
    note = (
      <>
        <code>tagOpt --no-tags</code> is set for <code>{name}</code> in this clone&rsquo;s config, so a fetch brings no
        tags.
      </>
    );
  } else {
    note = (
      <>
        Every tag a fetch of <code>{name}</code> brings shows, as Git has it.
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
        <p className="refs-remote-card__tags-note">{note}</p>
      </div>
    </div>
  );
}
