import { BrowserWindow, Menu, type MenuItemConstructorOptions } from "electron";
import { PWRGIT_LINKS, type Profile } from "@pwrgit/shared";

/**
 * The application menu, laid out to the PwrSuite menu standard shared with
 * PwrAgent and PwrSnap (Claude Design project "PwrSuite", artboard "Menu
 * Standard - Suite Review"):
 *
 *   [PwrGit] · File · Edit · View · Profiles · Window · Help
 *
 * macOS keeps About, Check for Updates… and Settings… in the app menu.
 * Elsewhere Settings… sits in File, and Check for Updates… and About close
 * out Help, About last. Help is grouped learn → get help → project → legal
 * in every app, so the same item is in the same place whichever one is open.
 */
export type AppMenuOptions = {
  profiles: Profile[];
  /** The profile that gets the checkmark: the focused window's. */
  currentProfileId: string | null;
  /** Profiles with a window open, for the Window menu off macOS. */
  openProfileIds: string[];
  onOpenProfile: (profileId: string) => void;
  onNewProfile: () => void;
  onManageProfiles: (opener: BrowserWindow | null) => void;
  onAbout: (opener: BrowserWindow | null) => void;
  onCheckForUpdates: () => void;
  onOpenSettings: (opener: BrowserWindow | null) => void;
  onOpenContributions: (opener: BrowserWindow | null) => void;
  onOpenLogs: (opener: BrowserWindow | null) => void;
  onOpenChangelog: (opener: BrowserWindow | null) => void;
  onOpenLicense: (opener: BrowserWindow | null) => void;
  onOpenThirdPartyNotices: (opener: BrowserWindow | null) => void;
  onCopyDiagnostics: (opener: BrowserWindow | null) => void;
  onOpenExternalLink: (label: string, url: string) => void;
  onReplayOnboarding: () => void;
  /** Settings → Troubleshooting → Developer Mode: expose Force Reload and Toggle
   *  Developer Tools in the View menu. Reload Window is always there. */
  developerMode: boolean;
};

/** Rebuild whenever profiles change or window focus moves the checkmark. */
export function rebuildAppMenu(opts: AppMenuOptions): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(buildAppMenuTemplate(opts, process.platform))
  );
}

/**
 * Menu labels for every profile, email-disambiguated when two share a name —
 * otherwise the menu (and the matching window titles) list indistinguishable
 * twins. Computed over all profiles, hidden ones included, so a label does
 * not change when a twin is hidden from the menu.
 */
function profileLabels(profiles: Profile[]): Map<string, string> {
  const nameCounts = new Map<string, number>();
  for (const p of profiles) {
    nameCounts.set(p.name, (nameCounts.get(p.name) ?? 0) + 1);
  }
  return new Map(
    profiles.map((p) => [
      p.id,
      (nameCounts.get(p.name) ?? 0) > 1 && p.email !== ""
        ? `${p.name} (${p.email})`
        : p.name
    ])
  );
}

/** Inspector evaluation can invoke a menu click inside a synchronous SQLite
 * call (including better-sqlite3's internal JS row builder). Dispatch from
 * a fresh task so an action's database reads cannot re-enter that connection.
 * A promise/microtask can still run before the native call has unwound. */
function dispatchMenuAction(action: (opener: BrowserWindow | null) => void): () => void {
  return () => {
    // Preserve the gesture's sender before focus can move (or disappear)
    // between the native menu dispatch and the action's fresh task.
    const opener = BrowserWindow.getFocusedWindow();
    setImmediate(() => action(opener));
  };
}

export function buildAppMenuTemplate(
  opts: AppMenuOptions,
  platform: NodeJS.Platform
): MenuItemConstructorOptions[] {
  const isMac = platform === "darwin";
  const labels = profileLabels(opts.profiles);
  const separator: MenuItemConstructorOptions = { type: "separator" };

  const settingsItem: MenuItemConstructorOptions = {
    label: "Settings…",
    accelerator: "CmdOrCtrl+,",
    click: dispatchMenuAction(opener => opts.onOpenSettings(opener))
  };
  const aboutItem: MenuItemConstructorOptions = {
    label: "About PwrGit",
    click: dispatchMenuAction(opener => opts.onAbout(opener))
  };
  const checkForUpdatesItem: MenuItemConstructorOptions = {
    label: "Check for Updates…",
    click: dispatchMenuAction(() => opts.onCheckForUpdates())
  };
  const link = (
    label: string,
    url: string,
    reportedAs: string = label
  ): MenuItemConstructorOptions => ({
    label,
    click: dispatchMenuAction(() => opts.onOpenExternalLink(reportedAs, url))
  });

  const appMenu: MenuItemConstructorOptions = {
    role: "appMenu",
    submenu: [
      aboutItem,
      checkForUpdatesItem,
      separator,
      settingsItem,
      separator,
      { role: "services" },
      separator,
      { role: "hide" },
      { role: "hideOthers" },
      { role: "unhide" },
      separator,
      { role: "quit" }
    ]
  };

  const fileMenu: MenuItemConstructorOptions = {
    label: "File",
    submenu: isMac
      ? [{ role: "close", label: "Close Window" }]
      : [
          settingsItem,
          separator,
          { role: "close", label: "Close Window" },
          { role: "quit" }
        ]
  };

  // Reload Window stays visible without Developer Mode: it is the way back
  // when the renderer stops drawing its own controls. macOS omits
  // togglefullscreen because the system inserts its own full-screen item
  // (🌐F) and the stock one would show up twice.
  const viewMenu: MenuItemConstructorOptions = {
    label: "View",
    submenu: [
      { label: "Contributions", click: dispatchMenuAction(opts.onOpenContributions) },
      separator,
      { role: "reload", label: "Reload Window" },
      ...(opts.developerMode
        ? ([
            { role: "forceReload" },
            { role: "toggleDevTools" }
          ] as MenuItemConstructorOptions[])
        : []),
      separator,
      { role: "resetZoom" },
      { role: "zoomIn" },
      { role: "zoomOut" },
      ...(isMac
        ? []
        : ([separator, { role: "togglefullscreen" }] as MenuItemConstructorOptions[]))
    ]
  };

  // Shortcuts go to the first nine profiles the menu SHOWS, so hiding a
  // profile hands its ⌘ number to the next one instead of leaving a gap.
  const menuProfiles = opts.profiles.filter((p) => p.showInMenu);
  const profilesMenu: MenuItemConstructorOptions = {
    label: "Profiles",
    submenu: [
      ...menuProfiles.map(
        (p, i): MenuItemConstructorOptions => ({
          label: labels.get(p.id) ?? p.name,
          type: "checkbox",
          checked: p.id === opts.currentProfileId,
          ...(i < 9 ? { accelerator: `CmdOrCtrl+${i + 1}` } : {}),
          click: dispatchMenuAction(() => opts.onOpenProfile(p.id))
        })
      ),
      ...(menuProfiles.length > 0 ? [separator] : []),
      {
        label: "New Profile…",
        click: dispatchMenuAction(() => opts.onNewProfile())
      },
      {
        label: "Manage Profiles…",
        click: dispatchMenuAction(opener => opts.onManageProfiles(opener))
      }
    ]
  };

  // macOS draws its own window list; elsewhere the stock Window menu offers
  // only Minimize and Close, so the open profile windows are listed here.
  // No Close: File → Close Window already owns Ctrl+W, and a second row with
  // the same action and key is noise (the macOS Window menu has none either).
  const openWindowItems: MenuItemConstructorOptions[] = opts.openProfileIds
    .filter((id) => labels.has(id))
    .map((id) => ({
      label: labels.get(id) ?? id,
      type: "checkbox",
      checked: id === opts.currentProfileId,
      click: dispatchMenuAction(() => opts.onOpenProfile(id))
    }));
  const windowMenu: MenuItemConstructorOptions = isMac
    ? { role: "windowMenu" }
    : {
        label: "Window",
        submenu: [
          { role: "minimize" },
          separator,
          ...(openWindowItems.length > 0
            ? openWindowItems
            : [{ label: "No Open Windows", enabled: false }])
        ]
      };

  const helpMenu: MenuItemConstructorOptions = {
    role: "help",
    submenu: [
      // Learn
      link("PwrGit Documentation", PWRGIT_LINKS.documentation),
      {
        label: "Changelog",
        click: dispatchMenuAction(opener => opts.onOpenChangelog(opener))
      },
      {
        label: "Replay Onboarding…",
        click: dispatchMenuAction(() => opts.onReplayOnboarding())
      },
      separator,
      // Get help. Logs is the escape hatch when something fails without
      // visible feedback; it has no shortcut, because ⇧⌘L is taken elsewhere
      // in the suite and Logs is not a daily action.
      link("Report an Issue…", PWRGIT_LINKS.issues, "Issue Reporting"),
      link(
        "Report a Security Vulnerability…",
        PWRGIT_LINKS.security,
        "Private Security Reporting"
      ),
      {
        label: "Copy Diagnostics Info",
        click: dispatchMenuAction(opener => opts.onCopyDiagnostics(opener))
      },
      { label: "Logs", click: dispatchMenuAction(opener => opts.onOpenLogs(opener)) },
      separator,
      // Project
      link("PwrGit Website", PWRGIT_LINKS.website),
      link("View Source", PWRGIT_LINKS.source, "PwrGit Source"),
      separator,
      // Legal
      { label: "View License", click: dispatchMenuAction(opener => opts.onOpenLicense(opener)) },
      {
        label: "Third-Party Notices",
        click: dispatchMenuAction(opener => opts.onOpenThirdPartyNotices(opener))
      },
      ...(isMac ? [] : [separator, checkForUpdatesItem, aboutItem])
    ]
  };

  return [
    ...(isMac ? [appMenu] : []),
    fileMenu,
    { role: "editMenu" },
    viewMenu,
    profilesMenu,
    windowMenu,
    helpMenu
  ];
}
