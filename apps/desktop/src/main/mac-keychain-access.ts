import type { AppSettings } from "./settings/settings-service";

const KEYCHAIN_PROBE_TEXT = "PwrGit macOS keychain access check";

type SettingsStore = {
  get: () => AppSettings;
  update: (patch: Partial<AppSettings>) => AppSettings;
};

export type KeychainMessageBoxOptions = {
  type: "info" | "warning";
  title: string;
  message: string;
  detail: string;
  buttons: string[];
  defaultId: number;
  cancelId: number;
  noLink: boolean;
};

type MacKeychainAccessOptions = {
  platform: NodeJS.Platform;
  packaged: boolean;
  settings: SettingsStore;
  showMessageBox: (
    options: KeychainMessageBoxOptions
  ) => Promise<{ response: number }>;
  encryptString: (plainText: string) => Buffer;
  onAccessDenied?: () => void;
};

const INTRO_DIALOG: KeychainMessageBoxOptions = {
  type: "info",
  title: "PwrGit",
  message: "macOS will ask PwrGit for Keychain access",
  detail:
    "PwrGit encrypts its local data, including cookies, with its own “PwrGit Safe Storage” key. The request covers only that key, not your passwords or other keychain items.\n\n" +
    "Enter your Mac login password and choose Always Allow, or macOS asks at every launch.",
  buttons: ["Continue", "Quit PwrGit"],
  defaultId: 0,
  cancelId: 1,
  noLink: true
};

const DENIED_DIALOG: KeychainMessageBoxOptions = {
  type: "warning",
  title: "PwrGit",
  message: "PwrGit can’t read its Safe Storage key",
  detail:
    "PwrGit can’t open its encrypted data without that key. No other keychain item was requested.\n\n" +
    "Choose Try Again, enter your Mac login password, then choose Always Allow.",
  buttons: ["Try Again", "Quit PwrGit"],
  defaultId: 0,
  cancelId: 1,
  noLink: true
};

/**
 * Explain Electron's macOS Safe Storage prompt before Chromium can trigger it,
 * then prove that the app can still read the same key. Returning false means
 * startup must stop before creating a BrowserWindow.
 */
export async function ensureMacKeychainAccess(
  options: MacKeychainAccessOptions
): Promise<boolean> {
  if (options.platform !== "darwin" || !options.packaged) return true;

  if (options.settings.get().macKeychainAccessExplained !== true) {
    const { response } = await options.showMessageBox(INTRO_DIALOG);
    if (response !== INTRO_DIALOG.defaultId) return false;
  }

  for (;;) {
    try {
      // A throw here is the only reliable signal Electron exposes when the
      // user denies access. The ciphertext is intentionally not persisted;
      // requesting it simply proves that Safe Storage can read its app key.
      options.encryptString(KEYCHAIN_PROBE_TEXT);
      options.settings.update({ macKeychainAccessExplained: true });
      return true;
    } catch {
      // A denial must cause the full explanation to return on the next launch,
      // even if the user quits instead of retrying now.
      options.settings.update({ macKeychainAccessExplained: false });
      options.onAccessDenied?.();
      const { response } = await options.showMessageBox(DENIED_DIALOG);
      if (response !== DENIED_DIALOG.defaultId) return false;
    }
  }
}
