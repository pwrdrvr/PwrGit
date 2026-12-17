import { useEffect, useRef, useState } from "react";
import {
  canonicalForgeHostList,
  comparableRoot,
  findRootOverlaps,
  foldsPathCase,
  forgeLabel,
  rootOverlapMessage,
  type CreateProfileRequest,
  type ForgeHostRow,
  type Profile,
  type ProfileAvatar,
  type ProfileThemeOverride,
  type UpdateProfileRequest
} from "@pwrgit/shared";
import { currentPlatform } from "../../lib/platform";
import { SettingsSegmented } from "../settings/SettingsLayout";
import { PlusGlyph } from "../../lib/PlusGlyph";
import { dispatch } from "../../lib/pwrgit";
import { useModal } from "../../lib/useModal";
import {
  hoverTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import { CloseGlyph } from "../../lib/CloseGlyph";
import { ProfileIconPicker } from "./ProfileIconPicker";

type ProfileThemeChoice = "inherit" | ProfileThemeOverride;
type ProfileForgeScope = "all" | "selected";

const PROFILE_THEMES: Array<{ value: ProfileThemeChoice; label: string }> = [
  { value: "inherit", label: "App setting" },
  { value: "dark", label: "Dark" },
  { value: "light", label: "Light" }
];

const PROFILE_FORGE_SCOPES: Array<{ value: ProfileForgeScope; label: string }> = [
  { value: "all", label: "All enabled" },
  { value: "selected", label: "Selected only" }
];

/**
 * Create or edit a profile: window palette, identity fields, and the set of
 * repo folders scanned for this profile. Roots are edited locally and committed
 * on Save (a single rescan) — in create mode via the new profile, in edit mode
 * via setRoots.
 */
export function ProfileModal({
  mode,
  profile,
  profiles = [],
  onCreate,
  onUpdate,
  onSetRoots,
  pickDirectories,
  onClose
}: {
  mode: "create" | "edit";
  profile?: Profile | undefined;
  /** Every profile, so a folder another profile owns is refused as it is
   *  added rather than at Save. Main refuses it either way. */
  profiles?: readonly Profile[];
  onCreate: (req: CreateProfileRequest) => Promise<string | null>;
  onUpdate: (req: UpdateProfileRequest) => Promise<string | null>;
  onSetRoots: (profileId: string, roots: string[]) => Promise<string | null>;
  pickDirectories: () => Promise<string[]>;
  onClose: () => void;
}) {
  const tip = useViewportTooltip();
  const [name, setName] = useState(profile?.name ?? "");
  const [email, setEmail] = useState(profile?.email ?? "");
  // The icon picker looks up only a committed email (blur or Enter).
  const [committedEmail, setCommittedEmail] = useState(email);
  const [authorName, setAuthorName] = useState(profile?.authorName ?? "");
  const [org, setOrg] = useState(profile?.org ?? "");
  const [theme, setTheme] = useState<ProfileThemeChoice>(
    profile?.theme ?? "inherit"
  );
  const [forgeScope, setForgeScope] = useState<ProfileForgeScope>(
    profile?.forgeHosts === undefined ? "all" : "selected"
  );
  const [selectedForgeHosts, setSelectedForgeHosts] = useState<string[]>(() =>
    profile?.forgeHosts === undefined ? [] : canonicalForgeHostList(profile.forgeHosts)
  );
  const forgeSelectionTouched = useRef(profile?.forgeHosts !== undefined);
  const [discoveredHosts, setDiscoveredHosts] = useState<ForgeHostRow[]>([]);
  const [roots, setRoots] = useState<string[]>(profile?.roots ?? []);
  // Absent is automatic: the email domain's best icon, else the monogram.
  const [avatar, setAvatar] = useState<ProfileAvatar | undefined>(profile?.avatar);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const addFolders = async (): Promise<void> => {
    const picked = await pickDirectories();
    if (picked.length === 0) return;
    setRoots((prev) => {
      const next = [...prev];
      for (const p of picked) if (!next.includes(p)) next.push(p);
      return next;
    });
  };

  const removeRoot = (root: string): void =>
    setRoots((prev) => prev.filter((r) => r !== root));

  // A repository belongs to one profile and its folder identity to one
  // email, so a folder that equals, holds or sits in another profile's is
  // refused. Only additions: an overlap saved before this rule can still be
  // saved while it is untangled.
  const caseInsensitive = foldsPathCase(currentPlatform());
  const savedRoots = new Set((profile?.roots ?? []).map((root) => comparableRoot(root, caseInsensitive)));
  const overlaps = findRootOverlaps(
    roots.filter((root) => !savedRoots.has(comparableRoot(root, caseInsensitive))),
    profiles.filter((other) => other.id !== profile?.id),
    caseInsensitive
  );
  const overlapRoots = new Set(overlaps.map((overlap) => overlap.root));

  // Settings › Profiles › By folder: while on, saving rewrites this
  // profile's include, so the editor says so.
  const [folderSync, setFolderSync] = useState(false);
  useEffect(() => {
    let live = true;
    void dispatch("settings:read", undefined)
      .then((result) => {
        if (live && result.ok && result.value !== null) {
          setFolderSync(result.value.general.gitIdentityByFolder);
        }
      })
      .catch(() => undefined);
    void dispatch("forge:hosts", {})
      .then((result) => {
        if (live && result.ok && result.value !== null && Array.isArray(result.value.hosts)) {
          setDiscoveredHosts(result.value.hosts);
        }
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);

  // Pre-check globally enabled hosts the first time the user narrows a profile
  // from "All enabled" to "Selected only", even if they switch before
  // `forge:hosts` finishes resolving.
  useEffect(() => {
    if (forgeScope !== "selected" || forgeSelectionTouched.current || discoveredHosts.length === 0) {
      return;
    }
    forgeSelectionTouched.current = true;
    setSelectedForgeHosts(
      canonicalForgeHostList(
        discoveredHosts.filter((row) => row.enabled).map((row) => row.host)
      )
    );
  }, [forgeScope, discoveredHosts]);

  const chooseForgeScope = (next: ProfileForgeScope): void => {
    setForgeScope(next);
  };

  const toggleForgeHost = (host: string, checked: boolean): void => {
    forgeSelectionTouched.current = true;
    setSelectedForgeHosts((prev) =>
      checked
        ? canonicalForgeHostList([...prev, host])
        : prev.filter((entry) => entry !== host)
    );
  };

  const discoveredSet = new Set(discoveredHosts.map((row) => row.host));
  const orphanedForgeHosts = selectedForgeHosts.filter((host) => !discoveredSet.has(host));

  const canSave = name.trim() !== "" && email.trim() !== "" && overlaps.length === 0;

  const rootsChanged =
    roots.length !== (profile?.roots.length ?? 0) ||
    roots.some((r, i) => r !== profile?.roots[i]);

  const save = async (): Promise<void> => {
    if (!canSave) return;
    setBusy(true);
    setError(null);

    if (mode === "create") {
      const req: CreateProfileRequest = {
        name: name.trim(),
        email: email.trim(),
        roots
      };
      if (authorName.trim() !== "") req.authorName = authorName.trim();
      if (org.trim() !== "") req.org = org.trim();
      if (theme !== "inherit") req.theme = theme;
      if (forgeScope === "selected") req.forgeHosts = selectedForgeHosts;
      if (avatar !== undefined) req.avatar = avatar;
      const msg = await onCreate(req);
      setBusy(false);
      if (msg === null) onClose();
      else setError(msg);
      return;
    }

    const id = profile?.id;
    if (id === undefined) {
      setBusy(false);
      return;
    }
    const msg = await onUpdate({
      profileId: id,
      name: name.trim(),
      email: email.trim(),
      authorName: authorName.trim(),
      org: org.trim(),
      theme: theme === "inherit" ? null : theme,
      forgeHosts: forgeScope === "all" ? null : selectedForgeHosts,
      avatar: avatar ?? null
    });
    if (msg !== null) {
      setBusy(false);
      setError(msg);
      return;
    }
    const rootsError = rootsChanged ? await onSetRoots(id, roots) : null;
    setBusy(false);
    if (rootsError !== null) {
      setError(rootsError);
      return;
    }
    onClose();
  };

  const modalRef = useModal<HTMLDivElement>({ onClose });

  return (
    <div className="overlay-backdrop" onClick={onClose}>
      <div ref={modalRef}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        className="modal modal--profile" onClick={(e) => e.stopPropagation()}>
        <div className="modal__title">
          {mode === "create"
            ? "New profile"
            : `Edit ${profile?.name ?? "profile"}`}
        </div>

        <label className="field">
          <span className="field__label">
            Profile name{" "}
            <span className="field__hint">
              · a workspace label (window title, Profiles menu) — not your name
            </span>
          </span>
          <input
            className="modal__input"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Acme or Personal"
          />
        </label>

        <div className="field">
          <span className="field__label">
            Window theme{" "}
            <span className="field__hint">
              · App setting follows General → Color theme
            </span>
          </span>
          <SettingsSegmented
            aria-label="Profile color theme"
            disabled={busy}
            options={PROFILE_THEMES}
            value={theme}
            onChange={setTheme}
          />
        </div>

        <label className="field">
          <span className="field__label">
            Commit email{" "}
            <span className="field__hint">· used for commits made in PwrGit</span>
          </span>
          <input
            className="modal__input"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            onBlur={() => setCommittedEmail(email)}
            onKeyDown={(e) => {
              if (e.key === "Enter") setCommittedEmail(email);
            }}
            placeholder="you@company.com"
          />
        </label>
        <ProfileIconPicker
          email={committedEmail}
          name={name}
          avatar={avatar}
          disabled={busy}
          onChange={setAvatar}
        />
        {folderSync && (
          <p className="profile-modal__git-note">
            <strong>Git outside PwrGit follows this profile.</strong>{" "}
            {mode === "create" ? "Creating it adds" : "Saving updates"} the include PwrGit keeps in your
            global Git config, so Terminal and coding agents in these folders commit as this email too.
          </p>
        )}

        <div className="field-row">
          <label className="field">
            <span className="field__label">
              Author name{" "}
              <span className="field__opt">optional</span>
            </span>
            <input
              className="modal__input"
              value={authorName}
              onChange={(e) => setAuthorName(e.target.value)}
              // Empty uses Git's own user.name, which is what this says.
              placeholder="Git’s user.name"
            />
          </label>
          <label className="field">
            <span className="field__label">
              Default org <span className="field__opt">optional</span>
            </span>
            <input
              className="modal__input"
              value={org}
              onChange={(e) => setOrg(e.target.value)}
              placeholder="e.g. acme-inc"
            />
          </label>
        </div>

        <div className="field">
          <span className="field__label">
            Forges{" "}
            <span className="field__hint">
              · which discovered forge hosts appear in Clone and Fork
            </span>
          </span>
          <SettingsSegmented
            aria-label="Profile forge hosts"
            disabled={busy}
            options={PROFILE_FORGE_SCOPES}
            value={forgeScope}
            onChange={chooseForgeScope}
          />
          {forgeScope === "all" ? (
            <p className="profile-forgelist__note">
              Uses every enabled forge from Settings → Forges.
            </p>
          ) : discoveredHosts.length === 0 && orphanedForgeHosts.length === 0 ? (
            <div className="rootlist__empty">
              No forge hosts discovered yet. Sign in with a forge CLI or add one
              in Settings → Forges.
            </div>
          ) : (
            <>
              <div className="profile-forgelist">
                {discoveredHosts.map((row) => {
                  const checked = selectedForgeHosts.includes(row.host);
                  return (
                    <label className="profile-forgelist__item" key={row.host}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy}
                        onChange={(event) =>
                          toggleForgeHost(row.host, event.target.checked)
                        }
                      />
                      <span className="profile-forgelist__host">{row.host}</span>
                      <span className="profile-forgelist__meta">
                        {forgeLabel(row.kind)}
                        {row.enabled ? "" : " · off"}
                      </span>
                    </label>
                  );
                })}
                {orphanedForgeHosts.map((host) => (
                  <label className="profile-forgelist__item" key={host}>
                    <input
                      type="checkbox"
                      checked
                      disabled={busy}
                      onChange={(event) =>
                        toggleForgeHost(host, event.target.checked)
                      }
                    />
                    <span className="profile-forgelist__host">{host}</span>
                    <span className="profile-forgelist__meta">not found</span>
                  </label>
                ))}
              </div>
              {selectedForgeHosts.length === 0 && (
                <p className="profile-forgelist__note">
                  No forges selected — Clone will only accept pasted URLs and
                  local paths.
                </p>
              )}
            </>
          )}
        </div>

        <div className="field">
          <span className="field__label">Repo folders</span>
          <div className="rootlist">
            {roots.length === 0 && (
              <div className="rootlist__empty">
                No folders yet — add the directories that hold this profile's
                repos (each is scanned recursively).
              </div>
            )}
            {roots.map((r) => (
              <div className={`rootlist__item${overlapRoots.has(r) ? " is-overlap" : ""}`} key={r}>
                <span className="rootlist__path" {...hoverTooltip(tip, r)}>
                  {r}
                </span>
                <button
                  className="rootlist__x"
                  onClick={() => removeRoot(r)}
                  aria-label={`Remove ${r}`}
                  {...hoverTooltip(tip, "Remove folder")}
                >
                  <CloseGlyph />
                </button>
              </div>
            ))}
          </div>
          {overlaps[0] !== undefined && (
            <p className="rootlist__error" role="alert">
              {rootOverlapMessage(overlaps[0])} Choose another folder, or remove it from “
              {overlaps[0].profileName}” first.
            </p>
          )}
          <button className="rootlist__add" onClick={() => void addFolders()}>
            <PlusGlyph /> Add folders…
          </button>
        </div>

        {error !== null && <div className="modal__error">{error}</div>}

        <div className="modal__actions">
          <button className="modal__cancel" onClick={onClose}>
            Cancel
          </button>
          <button
            className="modal__create"
            disabled={busy || !canSave}
            onClick={() => void save()}
          >
            {busy ? "Saving…" : mode === "create" ? "Create profile" : "Save"}
          </button>
        </div>
      </div>
      {tip.tooltipNode}
    </div>
  );
}
