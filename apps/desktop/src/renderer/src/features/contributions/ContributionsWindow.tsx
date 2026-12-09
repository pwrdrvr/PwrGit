import { useEffect, useState } from "react";
import { AuxiliaryTitleBar } from "../chrome/AuxiliaryTitleBar";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { ContributionScreen } from "./ContributionScreen";

export function ContributionsWindow({ profileId }: { profileId: string }) {
  const [profile, setProfile] = useState<string>();
  useEffect(() => {
    let active = true;
    void dispatch("profile:list", undefined)
      .then((result) => {
        if (active && result.ok)
          setProfile(
            result.value.profiles.find((item) => item.id === profileId)?.name
          );
      })
      .catch(() => undefined);
    const unsubscribe = subscribe("profile:changed", (result) => {
      setProfile(result.profiles.find((item) => item.id === profileId)?.name);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [profileId]);
  return (
    <div className="app">
      <AuxiliaryTitleBar
        section="Activity"
        title="Contributions"
        detail={profile}
      />
      <ContributionScreen profileId={profileId} />
    </div>
  );
}
