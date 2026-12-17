import { useState } from "react";
import { chooseProfileIcon, type Profile } from "@pwrgit/shared";
import { useDomainIcons } from "./useDomainIcons";

/**
 * A profile's avatar tile: its email domain's icon unless the profile chose
 * the monogram, and the monogram while the icon is unknown or fails to draw.
 * Decorative: the name beside it says whose profile it is.
 */
export function ProfileAvatar({
  profile,
  small = false,
  tileClassName
}: {
  profile: Pick<Profile, "email" | "mono" | "avatar">;
  small?: boolean;
  /** The surface's own tile class, in place of the sidebar's `mono-tile`. */
  tileClassName?: string;
}) {
  const { set } = useDomainIcons(profile.email);
  const icon = chooseProfileIcon(profile.avatar, set);
  const [broken, setBroken] = useState<string | null>(null);
  const className = tileClassName ?? `mono-tile${small ? " mono-tile--sm" : ""}`;
  if (icon !== null && broken !== icon.id) {
    return (
      <span className={`${className} profile-avatar--icon`} aria-hidden="true" data-avatar="icon">
        <img src={icon.src} alt="" draggable={false} onError={() => setBroken(icon.id)} />
      </span>
    );
  }
  return (
    <span className={className} aria-hidden="true" data-avatar="monogram">
      {profile.mono}
    </span>
  );
}
