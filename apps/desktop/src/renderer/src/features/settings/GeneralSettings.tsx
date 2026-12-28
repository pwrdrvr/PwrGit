import type {
  AppearanceTheme,
  AppSettingsSnapshot,
  SidebarDensity,
  SidebarTextSize
} from "@pwrgit/shared";
import {
  SettingsField,
  SettingsPanelHead,
  SettingsSectionStack,
  SettingsSection,
  SettingsSegmented
} from "./SettingsLayout";
import { SettingsSwitch } from "./SettingsSwitch";

/** The notch ladder, labelled. Values match `tokens.css`. */
const TEXT_SIZES: Array<{ value: SidebarTextSize; label: string; meta: string }> =
  [
    { value: "xs", label: "XS", meta: "11px" },
    { value: "sm", label: "S", meta: "12px" },
    { value: "md", label: "M", meta: "13px" },
    { value: "lg", label: "L", meta: "14px" },
    { value: "xl", label: "XL", meta: "15px" }
  ];

const DENSITIES: Array<{ value: SidebarDensity; label: string }> = [
  { value: "comfortable", label: "Comfortable" },
  { value: "compact", label: "Compact" }
];

const THEMES: Array<{ value: AppearanceTheme; label: string }> = [
  { value: "system", label: "System" },
  { value: "dark", label: "Dark" },
  { value: "light", label: "Light" }
];

/** General pane (PwrAgnt's GeneralSettings pattern, PwrGit-sized). */
export function GeneralSettings(props: {
  saving: boolean;
  snapshot: AppSettingsSnapshot;
  onThemeChange: (theme: AppearanceTheme) => void;
  onSearchAllProfilesChange: (enabled: boolean) => void;
  onSidebarTextSizeChange: (size: SidebarTextSize) => void;
  onSidebarDensityChange: (density: SidebarDensity) => void;
}) {
  const searchAllProfiles = props.snapshot.general.searchAllProfiles;
  const theme = props.snapshot.general.theme;
  const textSize = props.snapshot.general.sidebarTextSize;
  const density = props.snapshot.general.sidebarDensity;

  return (
    <SettingsSectionStack aria-label="General settings" paneId="general">
      <SettingsPanelHead title="General" />

      <SettingsSection title="Appearance">
        <div className="settings-fields">
          <SettingsField
            label="Theme"
            sub="Profiles can choose their own."
            control={
              <SettingsSegmented
                aria-label="Color theme"
                disabled={props.saving}
                options={THEMES}
                value={theme}
                onChange={props.onThemeChange}
              />
            }
          />
          <SettingsField
            label="Sidebar text size"
            control={
              <SettingsSegmented
                aria-label="Sidebar text size"
                disabled={props.saving}
                options={TEXT_SIZES}
                value={textSize}
                onChange={props.onSidebarTextSizeChange}
              />
            }
          />
          <SettingsField
            label="Sidebar density"
            control={
              <SettingsSegmented
                aria-label="Sidebar density"
                disabled={props.saving}
                options={DENSITIES}
                value={density}
                onChange={props.onSidebarDensityChange}
              />
            }
          />
        </div>
      </SettingsSection>

      <SettingsSection title="Search">
        <div className="settings-fields">
          <SettingsField
            label="Search all profiles"
            sub="Results from another profile open in its window."
            control={
              <SettingsSwitch
                checked={searchAllProfiles}
                disabled={props.saving}
                label="Search all profiles"
                onChange={props.onSearchAllProfilesChange}
              />
            }
          />
        </div>
      </SettingsSection>
    </SettingsSectionStack>
  );
}
