import type { AppSettingsSnapshot } from "@pwrgit/shared";
import {
  SettingsField,
  SettingsPanelHead,
  SettingsSectionStack,
  SettingsSection
} from "./SettingsLayout";
import { SettingsSwitch } from "./SettingsSwitch";

/** Experimental features pane (PwrAgnt's ExperimentalSettings pattern). */
export function ExperimentalSettings(props: {
  saving: boolean;
  snapshot: AppSettingsSnapshot;
  onLineageAllBranchesChange: (enabled: boolean) => void;
}) {
  const lineageAllBranches = props.snapshot.experimental.lineageAllBranches;

  return (
    <SettingsSectionStack aria-label="Experimental settings" paneId="experimental">
      <SettingsPanelHead
        title="Experimental"
        help="These can change or be removed."
      />

      <SettingsSection title="Lineage graph">
        <div className="settings-fields">
          <SettingsField
            label="Show all branches"
            sub="New graph views start with every branch, not only the active ones."
            control={
              <SettingsSwitch
                checked={lineageAllBranches}
                disabled={props.saving}
                label="Show all branches"
                onChange={props.onLineageAllBranchesChange}
              />
            }
          />
        </div>
      </SettingsSection>
    </SettingsSectionStack>
  );
}
