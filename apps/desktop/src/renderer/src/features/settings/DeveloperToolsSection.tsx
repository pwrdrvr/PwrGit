import { useEffect, useState } from "react";
import type { AppProcessIds } from "@pwrgit/shared";
import { CopyButton } from "../../lib/CopyButton";
import { copyText } from "../../lib/copyText";
import { dispatchOrThrow } from "../../lib/pwrgit";
import {
  currentPlatform,
  isMacPlatform,
  shortcutLabel
} from "../../lib/platform";
import { SettingsField, SettingsSection } from "./SettingsLayout";
import { SettingsSwitch } from "./SettingsSwitch";

function readProcessIds(): Promise<AppProcessIds> {
  return dispatchOrThrow("app:readProcessIds", undefined);
}

/**
 * Troubleshooting → Chrome DevTools (PwrAgnt's card of the same name).
 *
 * Process IDs are read when the card mounts and again on Copy: renderers come
 * and go as windows open, so the copy is re-read rather than trusting what the
 * card showed a minute ago.
 */
export function DeveloperToolsSection(props: {
  saving: boolean;
  developerMode: boolean;
  onDeveloperModeChange: (enabled: boolean) => void;
  /** Explicit only in deterministic platform component tests. */
  platform?: string;
}) {
  const [processIds, setProcessIds] = useState<AppProcessIds | null>(null);
  const [readFailed, setReadFailed] = useState(false);

  const platform = props.platform ?? currentPlatform();
  const developerShortcuts = [
    shortcutLabel({ key: "R" }, platform),
    shortcutLabel({ key: "R", shift: true }, platform),
    shortcutLabel(
      isMacPlatform(platform)
        ? { key: "I", alt: true }
        : { key: "I", shift: true },
      platform
    )
  ].join(", ");

  useEffect(() => {
    let canceled = false;
    readProcessIds()
      .then((value) => {
        // A Copy click may already have stored a newer read; keep that one.
        if (!canceled) setProcessIds((current) => current ?? value);
      })
      .catch(() => {
        if (!canceled) setReadFailed(true);
      });
    return () => {
      canceled = true;
    };
  }, []);

  const copyProcessIds = async (): Promise<void> => {
    // Prefer a fresh read; if main can't answer, the line on screen is still
    // worth copying.
    let text = processIds?.diagnosticsText;
    try {
      const fresh = await readProcessIds();
      setProcessIds(fresh);
      setReadFailed(false);
      text = fresh.diagnosticsText;
    } catch (cause) {
      if (text === undefined) throw cause;
    }
    await copyText(text);
  };

  const line = processIds?.line ?? "";

  return (
    <SettingsSection title="Developer tools">
      <div className="settings-fields">
        <SettingsField
          label="Developer mode"
          sub={`Adds Reload, Force Reload and Developer Tools to the View menu (${developerShortcuts}).`}
          control={
            <SettingsSwitch
              checked={props.developerMode}
              disabled={props.saving}
              label="Developer mode"
              onChange={props.onDeveloperModeChange}
            />
          }
        />
        <SettingsField
          label="Process IDs"
          control={
            <div className="about-resource-actions">
              {line !== "" ? (
                <code className="settings-field__value">{line}</code>
              ) : (
                <span className="settings-field__value settings-field__value--absent">
                  {processIds === null && !readFailed
                    ? "Loading…"
                    : "Unavailable"}
                </span>
              )}
              <CopyButton
                className="settings-button"
                copy={copyProcessIds}
                label="Copy process IDs"
              />
            </div>
          }
        />
      </div>
    </SettingsSection>
  );
}
