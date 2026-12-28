import type {
  AppSettingsSnapshot,
  HotCpuStartDelayMs
} from "@pwrgit/shared";
import { HEAP_MONITOR_TUNING, HOT_CPU_TUNING } from "@pwrgit/shared";
import { revealPathLabel } from "../../lib/platform";
import { dispatch } from "../../lib/pwrgit";
import {
  SettingsField,
  SettingsPanelHead,
  SettingsSectionStack,
  SettingsSection,
  SettingsSegmented
} from "./SettingsLayout";
import { HotCpuRulesField, type HotCpuRulesEdit } from "./HotCpuRulesField";
import { SettingsSwitch } from "./SettingsSwitch";
import { DeveloperToolsSection } from "./DeveloperToolsSection";
import { ResourceUsageSection } from "./ResourceUsageSection";
import {
  hoverTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";

const START_DELAY_OPTIONS: Array<{
  value: HotCpuStartDelayMs;
  label: string;
}> = [
  { value: 0, label: "None" },
  { value: 5_000, label: "5 s" },
  { value: 10_000, label: "10 s" }
];

const HEAP_SNAPSHOT_LIMIT_OPTIONS: Array<{
  value: number;
  label: string;
  meta: string;
}> = [
  { value: 1, label: "1", meta: "start" },
  { value: 2, label: "2", meta: "start, end" },
  { value: 3, label: "3", meta: "start, middle, end" }
];

/**
 * Troubleshooting pane — PwrAgnt's pane of the same name: Developer Mode and
 * process ids first, then the diagnostics port (heap monitor, hot CPU
 * profiler, startup profiler). The page id stays `diagnostics` so deep links
 * that already name it keep working. Sessions land in `diagnosticsOutputRoot`;
 * heap monitor and hot-CPU changes apply live, the startup profiler applies on
 * the next launch.
 */
export function DiagnosticsSettings(props: {
  saving: boolean;
  snapshot: AppSettingsSnapshot;
  onDeveloperModeChange: (enabled: boolean) => void;
  onResourceUsageEnabledChange: (enabled: boolean) => void;
  onHeapMonitorEnabledChange: (enabled: boolean) => void;
  onHotCpuEnabledChange: (enabled: boolean) => void;
  onHotCpuStartDelayChange: (delayMs: HotCpuStartDelayMs) => void;
  onHotCpuRulesEdit: (edit: HotCpuRulesEdit) => Promise<void>;
  onHotCpuCaptureChromiumTraceChange: (enabled: boolean) => void;
  onHotCpuCaptureHeapSnapshotChange: (enabled: boolean) => void;
  onHotCpuHeapSnapshotLimitChange: (limit: number) => void;
  onStartupCpuEnabledChange: (enabled: boolean) => void;
}) {
  const tip = useViewportTooltip();
  const diag = props.snapshot.diagnostics;
  const env = props.snapshot.diagnosticsEnv;
  // Env vars (PWRGIT_*) can force a monitor on regardless of the switch —
  // chips say so instead of showing a misleading "Off".
  const heapOn = diag.heapMonitorEnabled || env.heapMonitorForcedOn;
  const hotCpuOn = diag.hotCpuProfilingEnabled || env.hotCpuProfilingForcedOn;
  const startupOn =
    diag.startupCpuProfilingEnabled || env.startupCpuProfilingForcedOn;
  const bothCapturePathsOn = heapOn && hotCpuOn;

  const heapDeltaMb = HEAP_MONITOR_TUNING.deltaThresholdBytes / (1024 * 1024);
  const override = env.hotCpuRuleOverride;
  const hotDurationSeconds = (override?.profileDurationMs ?? HOT_CPU_TUNING.profileDurationMs) / 1_000;

  return (
    <SettingsSectionStack aria-label="Troubleshooting settings" paneId="diagnostics">
      <SettingsPanelHead
        title="Troubleshooting"
        help={
          <>
            Captures are saved to{" "}
            <button
              className="settings-pathlink"
              type="button"
              {...hoverTooltip(tip, revealPathLabel())}
              onClick={() => {
                void dispatch("shell:revealPath", {
                  path: props.snapshot.diagnosticsOutputRoot
                });
              }}
            >
              {props.snapshot.diagnosticsOutputRoot}
            </button>
          </>
        }
      />

      <DeveloperToolsSection
        saving={props.saving}
        developerMode={props.snapshot.general.developerMode}
        onDeveloperModeChange={props.onDeveloperModeChange}
      />

      <ResourceUsageSection
        enabled={diag.resourceUsageEnabled}
        expiresAt={diag.resourceUsageExpiresAt}
        saving={props.saving}
        onChange={props.onResourceUsageEnabledChange}
      />

      <SettingsSection
        title="Heap monitor"
        {...(env.heapMonitorForcedOn ? { chip: "On (env)", chipKind: "warn" as const } : {})}
      >
        <div className="settings-fields">
          <SettingsField
            label="Capture heap growth"
            sub={`Saves a heap snapshot when memory jumps ${heapDeltaMb} MB. Up to ${HEAP_MONITOR_TUNING.maxSnapshots} per session.`}
            help={
              env.heapMonitorForcedOn
                ? "On for this session because PWRGIT_HEAP_DIAGNOSTICS is set."
                : "Taking a snapshot pauses the app briefly."
            }
            control={
              <SettingsSwitch
                checked={diag.heapMonitorEnabled}
                disabled={props.saving}
                label="Capture heap growth"
                onChange={props.onHeapMonitorEnabledChange}
              />
            }
          />
        </div>
      </SettingsSection>

      <SettingsSection
        title="Hot CPU profiling"
        {...(env.hotCpuProfilingForcedOn ? { chip: "On (env)", chipKind: "warn" as const } : {})}
      >
        {bothCapturePathsOn ? (
          <p className="settings-callout settings-callout--warn" role="status">
            While heap growth capture is on, only the main process is profiled.
          </p>
        ) : null}
        <div className="settings-fields">
          <SettingsField
            label="Capture high CPU"
            sub={`Saves a CPU profile when a rule below matches, plus the next ${hotDurationSeconds} s.`}
            help={
              env.hotCpuProfilingForcedOn
                ? "On for this session because PWRGIT_HOT_CPU_PROFILING is set."
                : undefined
            }
            control={
              <SettingsSwitch
                checked={diag.hotCpuProfilingEnabled}
                disabled={props.saving}
                label="Capture high CPU"
                onChange={props.onHotCpuEnabledChange}
              />
            }
          />
          <SettingsField
            label="Start delay"
            control={
              <SettingsSegmented
                aria-label="Profiling start delay"
                disabled={props.saving}
                options={START_DELAY_OPTIONS}
                value={diag.hotCpuProfilingStartDelayMs}
                onChange={props.onHotCpuStartDelayChange}
              />
            }
          />
          <HotCpuRulesField
            rules={diag.hotCpuProfilingRules}
            override={override}
            onEdit={props.onHotCpuRulesEdit}
          />
          <SettingsField
            label="Chromium performance trace"
            sub="Adds layout and paint timing to each window’s capture. Slows the app while on."
            control={
              <SettingsSwitch
                checked={diag.hotCpuProfilingCaptureChromiumTrace}
                disabled={props.saving}
                label="Chromium performance trace"
                onChange={props.onHotCpuCaptureChromiumTraceChange}
              />
            }
          />
          <SettingsField
            label="Heap snapshots during profiles"
            sub="Turns off once the snapshot limit is reached."
            control={
              <SettingsSwitch
                checked={diag.hotCpuProfilingCaptureHeapSnapshot}
                disabled={props.saving || !diag.hotCpuProfilingEnabled}
                label="Heap snapshots during profiles"
                onChange={props.onHotCpuCaptureHeapSnapshotChange}
              />
            }
          />
          <SettingsField
            label="Snapshot limit"
            control={
              <SettingsSegmented
                aria-label="Heap snapshot limit"
                disabled={
                  props.saving ||
                  !diag.hotCpuProfilingEnabled ||
                  !diag.hotCpuProfilingCaptureHeapSnapshot
                }
                options={HEAP_SNAPSHOT_LIMIT_OPTIONS}
                value={diag.hotCpuProfilingHeapSnapshotLimit}
                onChange={props.onHotCpuHeapSnapshotLimitChange}
              />
            }
          />
        </div>
      </SettingsSection>

      <SettingsSection
        title="Startup CPU profiling"
        {...(startupOn
          ? { chip: env.startupCpuProfilingForcedOn ? "Every launch (env)" : "Next launch", chipKind: "warn" as const }
          : {})}
      >
        <div className="settings-fields">
          <SettingsField
            label="Profile next launch"
            help={
              env.startupCpuProfilingForcedOn
                ? "Every launch is profiled because PWRGIT_STARTUP_CPU_PROFILING is set."
                : diag.startupCpuProfilingEnabled
                  ? "Quit and reopen PwrGit to capture."
                  : "Captures one launch, then turns off."
            }
            control={
              <SettingsSwitch
                checked={diag.startupCpuProfilingEnabled}
                disabled={props.saving}
                label="Profile next launch"
                onChange={props.onStartupCpuEnabledChange}
              />
            }
          />
        </div>
      </SettingsSection>
      {tip.tooltipNode}
    </SettingsSectionStack>
  );
}
