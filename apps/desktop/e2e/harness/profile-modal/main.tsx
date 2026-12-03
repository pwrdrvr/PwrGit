import { createRoot, type Root } from "react-dom/client";
import { GENERAL_DEFAULTS, ok, type AppSettingsSnapshot, type ForgeHostRow, type Profile } from "@pwrgit/shared";
import "../../../src/renderer/src/styles/app.css";
import { ProfileModal } from "../../../src/renderer/src/features/sidebar/ProfileModal";

// The profile dialog against a fake bridge. Every name, address and folder is
// contrived.

const discoveredHosts: ForgeHostRow[] = [
  {
    host: "github.com",
    kind: "github",
    kindSource: "auto",
    enabled: true,
    enabledSource: "auto",
    origin: "cli",
    cli: "gh",
    account: "o-dev"
  },
  {
    host: "github.northwind-labs.net",
    kind: "github",
    kindSource: "auto",
    enabled: true,
    enabledSource: "auto",
    origin: "cli",
    cli: "gh",
    account: "o-dev"
  },
  {
    host: "gitlab.northwind-labs.net",
    kind: "gitlab",
    kindSource: "auto",
    enabled: true,
    enabledSource: "auto",
    origin: "cli",
    cli: "glab",
    account: "o-dev"
  }
];

const profile = {
  id: "northwind",
  name: "Northwind",
  email: "o-dev@northwind-labs.net",
  authorName: "Olive Dev",
  mono: "N",
  roots: ["/Users/o-dev/Northwind"],
  onboardingCompleted: true,
  showInMenu: true
} as Profile;

const bridge = {
  profileId: "northwind",
  platform: "darwin",
  appearance: { theme: "dark", resolvedTheme: "dark" },
  getAppMenuModel: async () => [],
  popupAppMenu: () => undefined,
  runWindowControl: async () => undefined,
  readWindowFrameState: async () => null,
  onWindowFrameState: () => () => undefined,
  dispatch: async (name: string) => {
    if (name === "settings:read") return ok({ general: GENERAL_DEFAULTS } as AppSettingsSnapshot);
    if (name === "forge:hosts") return ok({ hosts: discoveredHosts, overrides: {} });
    return ok(null);
  },
  on: () => () => undefined
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.dataset["platform"] = "darwin";

let root: Root | null = null;
const harness = {
  ready: (async () => {
    await Promise.all(
      ['500 10.5px "Geist Sans"', '600 10.5px "Geist Sans"', '700 14px "Geist Sans"', '500 13px "Geist Mono"'].map(
        (font) => document.fonts.load(font)
      )
    );
    await document.fonts.ready;
  })(),
  mount(theme: "light" | "dark" = "dark"): void {
    root?.unmount();
    if (theme === "light") document.documentElement.dataset["theme"] = "light";
    else delete document.documentElement.dataset["theme"];
    root = createRoot(document.getElementById("root")!);
    const done = async () => null;
    root.render(
      <ProfileModal
        mode="edit"
        profile={profile}
        profiles={[profile]}
        onCreate={done}
        onUpdate={done}
        onSetRoots={done}
        pickDirectories={async () => []}
        onClose={() => undefined}
      />
    );
  },
  /** The top and bottom of every input in each side-by-side row. */
  rows(): { top: number; bottom: number; label: string }[][] {
    return [...document.querySelectorAll(".field-row")].map((row) =>
      [...row.querySelectorAll<HTMLElement>(".field")].map((field) => {
        const input = field.querySelector("input")!.getBoundingClientRect();
        return {
          top: Math.round(input.top * 10) / 10,
          bottom: Math.round(input.bottom * 10) / 10,
          label: field.querySelector(".field__label")?.textContent ?? ""
        };
      })
    );
  }
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
