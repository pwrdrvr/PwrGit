// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ok, type DomainIconSet, type Profile, type ProfileAvatar } from "@pwrgit/shared";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  handlers: new Map<string, (payload: unknown) => void>(),
  subscribe: vi.fn()
}));
vi.mock("../../lib/pwrgit", () => ({ dispatch: mocks.dispatch, subscribe: mocks.subscribe }));
import { resetDomainIconsForTests } from "../../lib/useDomainIcons";
import { ProfileAvatar as AvatarTile } from "../../lib/ProfileAvatar";
import { ProfileIconPicker } from "./ProfileIconPicker";
import { ProfileChip } from "./ProfileChip";

const SVG_ID = "aaaaaaaaaaaaaaaaaaaaaaaa";
const PNG_ID = "bbbbbbbbbbbbbbbbbbbbbbbb";
const READY: DomainIconSet = {
  domain: "pwrdrvr.com",
  state: "ready",
  icons: [
    { id: SVG_ID, src: "data:image/svg+xml;base64,PHN2Zy8+", label: "icon · SVG" },
    { id: PNG_ID, src: "data:image/png;base64,iVBOR", label: "apple-touch-icon · 180px", width: 180 }
  ]
};

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  resetDomainIconsForTests();
  mocks.handlers.clear();
  mocks.subscribe.mockImplementation((channel: string, handler: (payload: unknown) => void) => {
    mocks.handlers.set(channel, handler);
    return () => mocks.handlers.delete(channel);
  });
  mocks.dispatch.mockImplementation(async (name: string) =>
    name === "profile:domainIcons" ? ok({ domain: "pwrdrvr.com", state: "checking", icons: [] }) : ok(null)
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

async function lookupFinishes(set: DomainIconSet): Promise<void> {
  await act(async () => mocks.handlers.get("profile:domainIconsChanged")?.(set));
}

function Harness({ initial, onSave }: { initial?: ProfileAvatar; onSave: (a: ProfileAvatar | undefined) => void }) {
  const [avatar, setAvatar] = useState<ProfileAvatar | undefined>(initial);
  onSave(avatar);
  return <ProfileIconPicker email="harold@pwrdrvr.com" name="PwrDrvr" avatar={avatar} disabled={false} onChange={setAvatar} />;
}

const tiles = () => [...container.querySelectorAll<HTMLButtonElement>("[role=radio]")];
const chosen = () => tiles().filter((tile) => tile.getAttribute("aria-checked") === "true").map((tile) => tile.getAttribute("aria-label"));

describe("ProfileIconPicker", () => {
  it("defaults to the domain's best icon, and lets the user pick another or the monogram", async () => {
    const seen: Array<ProfileAvatar | undefined> = [];
    await act(async () => root.render(<Harness onSave={(a) => seen.push(a)} />));
    expect(container.textContent).toContain("Looking up pwrdrvr.com…");
    expect(chosen()).toEqual(["Monogram"]);

    await lookupFinishes(READY);
    expect(tiles()).toHaveLength(3);
    expect(chosen()).toEqual(["pwrdrvr.com icon: icon · SVG (best)"]);
    expect(container.textContent).toContain("Automatic: pwrdrvr.com’s icon.");

    await act(async () => tiles()[2]!.click());
    expect(seen.at(-1)).toEqual({ kind: "domain-icon", iconId: PNG_ID });
    expect(chosen()).toEqual(["pwrdrvr.com icon: apple-touch-icon · 180px"]);

    await act(async () => tiles()[0]!.click());
    expect(seen.at(-1)).toEqual({ kind: "monogram" });
    expect(tiles()[0]!.textContent).toBe("P");

    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Use automatic")!.click());
    expect(seen.at(-1)).toBeUndefined();
  });

  it("asks main once per domain, only after typing stops, and again on Look again", async () => {
    function Typing() {
      const [email, setEmail] = useState("harold@pwr");
      return (
        <>
          <input onChange={(e) => setEmail(e.target.value)} value={email} />
          <button type="button" id="type" onClick={() => setEmail("harold@pwrdrvr.com")} />
          <ProfileIconPicker email={email} name="P" avatar={undefined} disabled={false} onChange={() => undefined} />
          <AvatarTile profile={{ email, mono: "P" }} />
        </>
      );
    }
    await act(async () => root.render(<Typing />));
    await act(async () => container.querySelector<HTMLButtonElement>("#type")!.click());
    await act(async () => vi.advanceTimersByTime(300));
    // "pwrdrvr.com" is complete, but the picker waits for typing to stop.
    expect(mocks.dispatch.mock.calls.filter(([name]) => name === "profile:domainIcons")).toHaveLength(1);
    await act(async () => vi.advanceTimersByTime(600));
    const asks = () => mocks.dispatch.mock.calls.filter(([name]) => name === "profile:domainIcons");
    // The live tile and the picker share one ask.
    expect(asks()).toEqual([["profile:domainIcons", { domain: "pwrdrvr.com" }]]);

    await lookupFinishes(READY);
    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Look again")!.click());
    expect(asks().at(-1)).toEqual(["profile:domainIcons", { domain: "pwrdrvr.com", refresh: true }]);
  });
});

describe("ProfileChip avatar", () => {
  const WORK: Profile = {
    id: "work",
    name: "PwrDrvr",
    email: "harold@pwrdrvr.com",
    mono: "P",
    roots: [],
    onboardingCompleted: true,
    showInMenu: true
  };

  function renderChip(profile: Profile) {
    return act(async () =>
      root.render(
        <ProfileChip
          profiles={[profile]}
          activeProfile={profile}
          onSwitch={() => undefined}
          onNewProfile={() => undefined}
          onManageProfile={() => undefined}
          onOpenGitIdentity={() => undefined}
        />
      )
    );
  }

  it("draws the monogram until the domain's icon is known, then the icon", async () => {
    await renderChip(WORK);
    const tile = () => container.querySelector(".profile-chip [data-avatar]")!;
    expect(tile().getAttribute("data-avatar")).toBe("monogram");
    await lookupFinishes(READY);
    expect(tile().getAttribute("data-avatar")).toBe("icon");
    expect(tile().querySelector("img")?.getAttribute("src")).toBe(READY.icons[0]!.src);
  });

  it("keeps the monogram for a profile that chose it, and falls back to it when the icon fails to draw", async () => {
    await renderChip({ ...WORK, avatar: { kind: "monogram" } });
    await lookupFinishes(READY);
    expect(container.querySelector(".profile-chip [data-avatar]")?.getAttribute("data-avatar")).toBe("monogram");

    await renderChip({ ...WORK, avatar: { kind: "domain-icon", iconId: PNG_ID } });
    const img = container.querySelector<HTMLImageElement>(".profile-chip img")!;
    expect(img.getAttribute("src")).toBe(READY.icons[1]!.src);
    await act(async () => img.dispatchEvent(new Event("error")));
    expect(container.querySelector(".profile-chip [data-avatar]")?.getAttribute("data-avatar")).toBe("monogram");
  });
});
