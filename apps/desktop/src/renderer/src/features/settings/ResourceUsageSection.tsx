import { RESOURCE_USAGE_RECORDING_MS } from "@pwrgit/shared";
import { SettingsField, SettingsSection } from "./SettingsLayout";
import { SettingsSwitch } from "./SettingsSwitch";

const RECORDING_HOURS = RESOURCE_USAGE_RECORDING_MS / 3_600_000;

/** "Sat, Nov 22, 3:42 PM" in the reader's locale and zone. */
function formatStopTime(iso: string): string | null {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  return new Date(at).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}

export function ResourceUsageSection(props: {
  enabled: boolean;
  /** Main-owned stop time of the current recording; null when off. */
  expiresAt: string | null;
  saving: boolean;
  onChange: (enabled: boolean) => void;
}) {
  const stopsAt = props.enabled && props.expiresAt !== null ? formatStopTime(props.expiresAt) : null;
  return (
    <SettingsSection
      sectionId="resource-usage"
      title="Resource usage"
    >
      <div className="settings-fields">
        <SettingsField
          label={`Record resource usage for ${RECORDING_HOURS} hours`}
          sub={
            stopsAt !== null
              ? `Stops ${stopsAt}.`
              : `Stops after ${RECORDING_HOURS} hours, even if you restart.`
          }
          help="Records CPU use and Git activity counts, not paths, commands or output. Nothing is uploaded."
          control={
            <SettingsSwitch
              checked={props.enabled}
              disabled={props.saving}
              label={`Record resource usage for ${RECORDING_HOURS} hours`}
              onChange={props.onChange}
            />
          }
        />
      </div>
    </SettingsSection>
  );
}
