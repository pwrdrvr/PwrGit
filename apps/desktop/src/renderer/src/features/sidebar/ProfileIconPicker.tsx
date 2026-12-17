import { useEffect, useState } from "react";
import {
  chooseProfileIcon,
  emailIconDomain,
  profileMonogram,
  type ProfileAvatar
} from "@pwrgit/shared";
import { useDomainIcons } from "../../lib/useDomainIcons";
import { hoverTooltip, useViewportTooltip } from "../../lib/useViewportTooltip";

/** Typing an email asks its domain only once the typing stops. */
const EMAIL_SETTLE_MS = 600;

/**
 * The profile editor's Icon field: the monogram and every icon the commit
 * email's domain offers. Nothing chosen is automatic — the domain's best
 * icon — and the tile it resolves to shows as chosen.
 */
export function ProfileIconPicker({
  email,
  name,
  avatar,
  disabled,
  onChange
}: {
  email: string;
  name: string;
  avatar: ProfileAvatar | undefined;
  disabled: boolean;
  onChange: (avatar: ProfileAvatar | undefined) => void;
}) {
  const tip = useViewportTooltip();
  const [settledEmail, setSettledEmail] = useState(email);
  useEffect(() => {
    const timer = setTimeout(() => setSettledEmail(email), EMAIL_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [email]);
  const domain = emailIconDomain(settledEmail);
  const { set, refresh } = useDomainIcons(settledEmail);
  const shown = chooseProfileIcon(avatar, set);
  const icons = set?.icons ?? [];

  const status =
    domain === null
      ? "Add a commit email to use its domain’s icon."
      : set === null || set.state === "checking"
        ? `Looking up ${domain}…`
        : set.state === "unreachable" && icons.length === 0
          ? `Couldn’t reach ${domain}. PwrGit will try again later.`
          : icons.length === 0
            ? `${domain} has no icon to use.`
            : avatar === undefined
              ? `Automatic: ${domain}’s icon.`
              : null;

  return (
    <div className="field">
      <span className="field__label">
        Icon <span className="field__hint">· from your commit email’s domain</span>
      </span>
      <div className="profile-icon-picker">
        <div className="profile-icon-picker__tiles" role="radiogroup" aria-label="Profile icon">
          <button
            type="button"
            role="radio"
            aria-checked={shown === null}
            aria-label="Monogram"
            className={`profile-icon-picker__tile${shown === null ? " is-chosen" : ""}`}
            disabled={disabled}
            onClick={() => onChange({ kind: "monogram" })}
            {...hoverTooltip(tip, "Monogram")}
          >
            <span className="mono-tile" aria-hidden="true">
              {profileMonogram(name)}
            </span>
          </button>
          {icons.map((icon, index) => {
            const chosen = shown?.id === icon.id;
            const label = index === 0 ? `${icon.label} (best)` : icon.label;
            return (
              <button
                key={icon.id}
                type="button"
                role="radio"
                aria-checked={chosen}
                aria-label={`${domain ?? "Domain"} icon: ${label}`}
                className={`profile-icon-picker__tile${chosen ? " is-chosen" : ""}`}
                disabled={disabled}
                onClick={() => onChange({ kind: "domain-icon", iconId: icon.id })}
                {...hoverTooltip(tip, label)}
              >
                <span className="mono-tile profile-avatar--icon" aria-hidden="true">
                  <img src={icon.src} alt="" draggable={false} />
                </span>
              </button>
            );
          })}
        </div>
        <div className="profile-icon-picker__meta">
          {status !== null && <span className="profile-icon-picker__status">{status}</span>}
          {avatar !== undefined && (
            <button
              type="button"
              className="profile-icon-picker__link"
              disabled={disabled}
              onClick={() => onChange(undefined)}
            >
              Use automatic
            </button>
          )}
          {domain !== null && set !== null && set.state !== "checking" && (
            <button
              type="button"
              className="profile-icon-picker__link"
              disabled={disabled}
              onClick={refresh}
              {...hoverTooltip(tip, `Ask ${domain} for its icons again`)}
            >
              Look again
            </button>
          )}
        </div>
      </div>
      {tip.tooltipNode}
    </div>
  );
}
