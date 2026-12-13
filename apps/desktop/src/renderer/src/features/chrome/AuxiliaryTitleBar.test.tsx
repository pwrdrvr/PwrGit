import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AuxiliaryTitleBar } from "./AuxiliaryTitleBar";
import { AgentConsentWindow } from "../settings/AgentConsentWindow";

const HERE = dirname(fileURLToPath(import.meta.url));
const RENDERER_SRC = resolve(HERE, "../..");

describe("AuxiliaryTitleBar platform chrome", () => {
  it("paints Linux caption buttons after the spacer", () => {
    const markup = renderToStaticMarkup(
      <AuxiliaryTitleBar section="Settings" title="Troubleshooting" platform="linux" />
    );
    expect(markup).toContain('aria-label="Minimize"');
    expect(markup).toContain('aria-label="Maximize"');
    expect(markup).toContain('aria-label="Close"');
    expect(markup.indexOf('class="titlebar__controls"')).toBeGreaterThan(
      markup.indexOf('class="titlebar__spacer"')
    );
  });

  it("omits Maximize when maximizable is false on Linux", () => {
    const markup = renderToStaticMarkup(
      <AuxiliaryTitleBar
        section="Settings"
        title="Fixed Dialog"
        maximizable={false}
        platform="linux"
      />
    );
    expect(markup).toContain('aria-label="Minimize"');
    expect(markup).not.toContain('aria-label="Maximize"');
    expect(markup).not.toContain('aria-label="Restore"');
    expect(markup).toContain('aria-label="Close"');
  });

  it.each(["darwin", "win32"] as const)(
    "leaves %s window buttons to the OS",
    (platform) => {
      const markup = renderToStaticMarkup(
        <AuxiliaryTitleBar section="Settings" title="General" platform={platform} />
      );
      expect(markup).not.toContain('aria-label="Minimize"');
      expect(markup).not.toContain('aria-label="Maximize"');
      expect(markup).not.toContain('aria-label="Close"');
    }
  );
});

describe("auxiliary window chrome contract", () => {
  const AUXILIARY_WINDOWS = [
    "features/settings/SettingsWindow.tsx",
    "features/logs/LogsWindow.tsx",
    "features/documents/AppDocumentWindow.tsx",
    "features/contributions/ContributionsWindow.tsx",
    "features/settings/AgentConsentWindow.tsx"
  ];

  it.each(AUXILIARY_WINDOWS)(
    "%s renders AuxiliaryTitleBar so Linux frameless windows always have drag and caption controls",
    (relPath) => {
      const source = readFileSync(resolve(RENDERER_SRC, relPath), "utf8");
      expect(source).toContain("<AuxiliaryTitleBar");
    }
  );

  it("AgentConsentWindow renders AuxiliaryTitleBar with Linux caption buttons even while loading", () => {
    const markup = renderToStaticMarkup(<AgentConsentWindow />);
    expect(markup).toContain("auxiliary-titlebar");
    expect(markup).toContain('aria-label="Close"');
  });
});
