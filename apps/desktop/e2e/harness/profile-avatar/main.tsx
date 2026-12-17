import { createRoot, type Root } from "react-dom/client";
import {
  GENERAL_DEFAULTS,
  ok,
  type AppSettingsSnapshot,
  type DomainIconSet,
  type Profile
} from "@pwrgit/shared";
import "../../../src/renderer/src/styles/app.css";
import { ProfileChip } from "../../../src/renderer/src/features/sidebar/ProfileChip";
import { ProfileModal } from "../../../src/renderer/src/features/sidebar/ProfileModal";
import { resetDomainIconsForTests } from "../../../src/renderer/src/lib/useDomainIcons";

// A profile's avatar tile against a fake bridge: the email domain's icons
// (contrived "Northwind" marks drawn here, no real brand), the chip, its menu
// and the editor's picker. `mount(..., { monogram: true })` draws what the app
// drew before domain icons, for a before/after pair.

const svg = (body: string): string =>
  `data:image/svg+xml;base64,${btoa(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${body}</svg>`)}`;

const NORTHWIND: DomainIconSet = {
  domain: "northwind-labs.net",
  state: "ready",
  checkedAt: 1,
  icons: [
    {
      id: "a1a1a1a1a1a1a1a1a1a1a1a1",
      label: "icon · SVG",
      src: svg(
        '<path d="M32 4 L52 52 L32 42 L12 52 Z" fill="#1f6feb"/><path d="M32 4 L32 42 L12 52 Z" fill="#58a6ff"/>'
      )
    },
    {
      id: "b2b2b2b2b2b2b2b2b2b2b2b2",
      label: "apple-touch-icon · 180px",
      width: 180,
      src: svg(
        '<rect width="64" height="64" rx="12" fill="#0d2a5c"/><path d="M32 12 L46 48 L32 40 L18 48 Z" fill="#ffffff"/>'
      )
    },
    {
      id: "c3c3c3c3c3c3c3c3c3c3c3c3",
      label: "favicon.ico · 32px",
      width: 32,
      src: svg('<circle cx="32" cy="32" r="28" fill="#1f6feb"/><text x="32" y="43" font-size="30" text-anchor="middle" fill="#fff" font-family="sans-serif">N</text>')
    }
  ]
};

const GMAIL_LIKE: DomainIconSet = {
  domain: "mailbox.example.org",
  state: "ready",
  checkedAt: 1,
  icons: [
    {
      id: "d4d4d4d4d4d4d4d4d4d4d4d4",
      label: "mail icon · 96px",
      width: 96,
      src: svg('<rect x="6" y="14" width="52" height="38" rx="5" fill="#e8a33d"/><path d="M8 18 L32 36 L56 18" stroke="#7a3e00" stroke-width="5" fill="none"/>')
    }
  ]
};

const work: Profile = {
  id: "northwind",
  name: "Northwind",
  email: "o-dev@northwind-labs.net",
  mono: "N",
  roots: ["/Users/o-dev/Northwind"],
  onboardingCompleted: true,
  showInMenu: true
};
const personal: Profile = {
  id: "personal",
  name: "Personal",
  email: "olive@mailbox.example.org",
  mono: "P",
  roots: [],
  onboardingCompleted: true,
  showInMenu: true
};
const side: Profile = {
  id: "side",
  name: "Side project",
  email: "olive@side.example.dev",
  mono: "S",
  roots: [],
  onboardingCompleted: true,
  showInMenu: true
};

const SETS = new Map([NORTHWIND, GMAIL_LIKE].map((set) => [set.domain, set]));

const bridge = {
  profileId: "northwind",
  platform: "darwin",
  appearance: { theme: "dark", resolvedTheme: "dark" },
  getAppMenuModel: async () => [],
  popupAppMenu: () => undefined,
  runWindowControl: async () => undefined,
  readWindowFrameState: async () => null,
  onWindowFrameState: () => () => undefined,
  dispatch: async (name: string, req: { domain?: string }) => {
    if (name === "profile:domainIcons") {
      const domain = req.domain ?? "";
      return ok(SETS.get(domain) ?? { domain, state: "none", icons: [] });
    }
    if (name === "settings:read") return ok({ general: GENERAL_DEFAULTS } as AppSettingsSnapshot);
    if (name === "forge:hosts") return ok({ hosts: [], overrides: {} });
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
      ['400 13px "Geist Sans"', '600 13px "Geist Sans"', '800 14px "Geist Sans"', '400 11px "Geist Mono"'].map((font) =>
        document.fonts.load(font)
      )
    );
    await document.fonts.ready;
  })(),
  mount(
    view: "chip" | "modal",
    { theme = "dark", monogram = false }: { theme?: "light" | "dark"; monogram?: boolean } = {}
  ): void {
    root?.unmount();
    resetDomainIconsForTests();
    if (theme === "light") document.documentElement.dataset["theme"] = "light";
    else delete document.documentElement.dataset["theme"];
    const pick = (p: Profile): Profile => (monogram ? { ...p, avatar: { kind: "monogram" } } : p);
    root = createRoot(document.getElementById("root")!);
    const done = async () => null;
    root.render(
      view === "chip" ? (
        <div className="harness-sidebar" style={{ width: 320, padding: 12, background: "var(--bg-sidebar)" }}>
          <ProfileChip
            profiles={[work, personal, side].map(pick)}
            activeProfile={pick(work)}
            onSwitch={() => undefined}
            onNewProfile={() => undefined}
            onManageProfile={() => undefined}
            onOpenGitIdentity={() => undefined}
          />
        </div>
      ) : (
        <ProfileModal
          mode="edit"
          profile={pick(work)}
          profiles={[work]}
          onCreate={done}
          onUpdate={done}
          onSetRoots={done}
          pickDirectories={async () => []}
          onClose={() => undefined}
        />
      )
    );
  }
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
