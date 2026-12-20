import { createRoot, type Root } from "react-dom/client";
import "../../../src/renderer/src/styles/app.css";
import { TitleBarBrand } from "../../../src/renderer/src/features/chrome/Brand";
import { SidebarToolbar } from "../../../src/renderer/src/features/sidebar/SidebarToolbar";

// All contrived: invented counts and times, no repositories named.
const bridge = {
  profileId: "demo",
  platform: "darwin",
  dispatch: async () => ({ ok: true, value: null }),
  on: () => () => undefined
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.dataset["platform"] = "darwin";

/** macOS draws these over the page; a harness window has none, so they are
 *  painted at their Electron position (x 16, y 13, 14px, 6px apart; see
 *  features/chrome/AGENTS.md) above everything, the way the OS stacks them. */
function Stoplights() {
  return (
    <div aria-hidden="true" style={{ position: "fixed", left: 16, top: 13, display: "flex", gap: 6, zIndex: 2147483647 }}>
      {["#ff5f57", "#febc2e", "#28c840"].map((fill) => (
        <span key={fill} style={{ width: 14, height: 14, borderRadius: "50%", background: fill, boxShadow: "inset 0 0 0 0.5px rgba(0,0,0,0.25)" }} />
      ))}
    </div>
  );
}

/** The window's title strip (the real `.titlebar` styles and brand), a
 *  stand-in profile row where the sidebar's ProfileChip sits, and the real
 *  toolbar under it. */
function Window() {
  return (
    <>
      <div className="titlebar" data-window-strip="">
        <div className="titlebar__gutter" />
        <TitleBarBrand />
      </div>
      <Stoplights />
      <div className="pane pane--sidebar" style={{ width: 420, paddingTop: 16 }}>
        <div style={{ height: 40, margin: "0 12px 12px", borderRadius: 10, border: "1px solid var(--border-subtle)", display: "flex", alignItems: "center", padding: "0 12px", font: '500 13px "Geist Sans"', color: "var(--text-secondary)" }}>
          Demo profile
        </div>
        <SidebarToolbar
          hasProfile
          rootCount={1}
          repoCount={42}
          recentCount={30}
          syncVerb="pull"
          syncScope="recent"
          fetchInterval={15}
          lastAutoRun="Last automatic pull at 7:05 AM: 5 repositories held back."
          tagCheckAfterSync
          syncForksOnBulkPull
          onAddFolder={() => undefined}
          onClone={() => undefined}
          onFork={() => undefined}
          onSync={() => undefined}
          onMaintenance={() => undefined}
        />
      </div>
    </>
  );
}

let root: Root | null = null;
const harness = {
  ready: (async () => {
    await Promise.all(
      ['400 13px "Geist Sans"', '500 13px "Geist Sans"', '600 13px "Geist Sans"', '700 17px "Geist Sans"'].map((font) => document.fonts.load(font))
    );
    await document.fonts.ready;
  })(),
  mount(theme: "light" | "dark"): void {
    root?.unmount();
    if (theme === "light") document.documentElement.dataset["theme"] = "light";
    else delete document.documentElement.dataset["theme"];
    root = createRoot(document.getElementById("root")!);
    root.render(<Window />);
  }
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
