import { useCallback, useEffect, useRef, useState } from "react";
import type { AppSettingsPatch, AppSettingsSnapshot, PwrGitError, Result } from "@pwrgit/shared";
import { dispatch, subscribe } from "../../lib/pwrgit";

type SettingsChange = AppSettingsPatch | ((snapshot: AppSettingsSnapshot) => AppSettingsPatch | undefined);

export type AppSettingsState = {
  snapshot: AppSettingsSnapshot | null;
  loading: boolean;
  saving: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  update: (change: SettingsChange) => Promise<void>;
};

/** Load the app settings snapshot, stay in sync with `settings:changed`
 *  (writes from any window), expose a patch writer. */
export function useAppSettings(): AppSettingsState {
  const [snapshot, setSnapshot] = useState<AppSettingsSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef<AppSettingsSnapshot | null>(null);
  const writes = useRef(Promise.resolve());
  // Counts the snapshots taken, so an answer can tell that something newer
  // landed while it was on its way. Main broadcasts every write before it
  // answers it, so what landed already holds the answer's own change.
  const taken = useRef(0);
  const acceptSnapshot = useCallback((next: AppSettingsSnapshot): void => {
    taken.current += 1;
    latest.current = next;
    setSnapshot(next);
  }, []);

  /** Send one request and take its snapshot, unless a newer one is here. */
  const request = useCallback(
    async (send: () => Promise<Result<AppSettingsSnapshot, PwrGitError>>): Promise<void> => {
      const before = taken.current;
      try {
        const result = await send();
        if (!result.ok) setError(result.error.message);
        else if (taken.current === before) acceptSnapshot(result.value);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [acceptSnapshot]
  );

  const refresh = useCallback(async (): Promise<void> => {
    setError(null);
    await request(() => dispatch("settings:read", undefined));
    setLoading(false);
  }, [request]);

  useEffect(() => {
    void refresh();
    return subscribe("settings:changed", acceptSnapshot);
  }, [acceptSnapshot, refresh]);

  const update = useCallback((change: SettingsChange): Promise<void> => {
    setSaving(true);
    // Cleared by the reader's next change, not by the next write to start: a
    // write already waiting would wipe a failure before anyone could read it.
    setError(null);
    // A rule edit replaces the entire rules object. Resolve each edit after
    // the preceding IPC write so turning on a rule keeps a threshold saved on blur.
    const done: Promise<void> = writes.current.then(async () => {
      const current = latest.current;
      const patch = typeof change === "function" ? current && change(current) : change;
      if (patch) await request(() => dispatch("settings:update", { patch }));
    }).catch((cause: unknown) => {
      setError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => {
      if (writes.current === done) setSaving(false);
    });
    writes.current = done;
    return done;
  }, [request]);

  return { snapshot, loading, saving, error, refresh, update };
}
