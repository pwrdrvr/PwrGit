// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ok, type Profile } from "@pwrgit/shared";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({ dispatch: vi.fn(), subscribe: vi.fn(() => () => undefined) }));

vi.mock("../../lib/pwrgit", () => ({ dispatch: mocks.dispatch, subscribe: mocks.subscribe }));

import { ProfileModal } from "./ProfileModal";
import { resetDomainIconsForTests } from "../../lib/useDomainIcons";

const ACME: Profile = {
  id: "acme",
  name: "Acme",
  email: "dev@acme.example",
  mono: "A",
  roots: [],
  onboardingCompleted: true,
  showInMenu: true
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  resetDomainIconsForTests();
  mocks.dispatch.mockResolvedValue(ok(null));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("ProfileModal — folders and Git identity", () => {
  const WORK: Profile = { ...ACME, id: "work", name: "Work", roots: ["/home/rowan/Work"] };

  async function renderWith(options: {
    picked?: string[];
    folderSync?: boolean;
    onSetRoots?: (profileId: string, roots: string[]) => Promise<string | null>;
  }): Promise<void> {
    mocks.dispatch.mockImplementation(async (name: string) =>
      name === "settings:read"
        ? ok({ general: { gitIdentityByFolder: options.folderSync ?? false } })
        : ok(null)
    );
    await act(async () => {
      root.render(
        <ProfileModal
          mode="edit"
          profile={ACME}
          profiles={[ACME, WORK]}
          onCreate={async () => null}
          onUpdate={async () => null}
          onSetRoots={options.onSetRoots ?? (async () => null)}
          pickDirectories={async () => options.picked ?? []}
          onClose={() => {}}
        />
      );
    });
  }

  function save(): HTMLButtonElement {
    return container.querySelector<HTMLButtonElement>(".modal__create")!;
  }

  it("refuses a folder inside another profile's as it is added", async () => {
    await renderWith({ picked: ["/home/rowan/Work/oss"] });
    const add = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add folders"));
    await act(async () => add!.click());
    expect(container.querySelector(".rootlist__item.is-overlap")?.textContent).toContain("/home/rowan/Work/oss");
    expect(container.querySelector(".rootlist__error")?.textContent).toContain(
      "/home/rowan/Work/oss is inside /home/rowan/Work, a folder of “Work”."
    );
    expect(save().disabled).toBe(true);
  });

  it("shows main's refusal of the folders instead of closing", async () => {
    const onSetRoots = vi.fn(async () => "Nope: that folder belongs to Work.");
    await renderWith({ picked: ["/home/rowan/Other"], onSetRoots });
    const add = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Add folders"));
    await act(async () => add!.click());
    await act(async () => save().click());
    expect(onSetRoots).toHaveBeenCalledWith("acme", ["/home/rowan/Other"]);
    expect(container.querySelector(".modal__error")?.textContent).toBe("Nope: that folder belongs to Work.");
  });

  it("says Git outside PwrGit follows the profile while folder sync is on", async () => {
    await renderWith({ folderSync: false });
    expect(container.querySelector(".profile-modal__git-note")).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await renderWith({ folderSync: true });
    expect(container.querySelector(".profile-modal__git-note")?.textContent).toContain(
      "Git outside PwrGit follows this profile."
    );
  });

  it("lets a profile select specific discovered GitHub and GitLab forge hosts and clear back to all", async () => {
    const onUpdate = vi.fn(async () => null);
    mocks.dispatch.mockImplementation(async (name: string) => {
      if (name === "settings:read") {
        return ok({ general: { gitIdentityByFolder: false } });
      }
      if (name === "forge:hosts") {
        return ok({
          hosts: [
            { host: "github.com", kind: "github", kindSource: "auto", enabled: true, enabledSource: "auto", origin: "cli", cli: "gh" },
            { host: "github.northwind-labs.net", kind: "github", kindSource: "auto", enabled: true, enabledSource: "auto", origin: "cli", cli: "gh" },
            { host: "gitlab.northwind-labs.net", kind: "gitlab", kindSource: "auto", enabled: true, enabledSource: "auto", origin: "cli", cli: "glab" }
          ],
          overrides: {
            "github.northwind-labs.net": "github",
            "gitlab.northwind-labs.net": "gitlab"
          }
        });
      }
      return ok(null);
    });
    await act(async () => {
      root.render(
        <ProfileModal
          mode="edit"
          profile={ACME}
          profiles={[ACME, WORK]}
          onCreate={async () => null}
          onUpdate={onUpdate}
          onSetRoots={async () => null}
          pickDirectories={async () => []}
          onClose={() => {}}
        />
      );
    });

    const selectedBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Selected only")
    )!;
    await act(async () => selectedBtn.click());

    // Switching from "All enabled" pre-checks all globally enabled discovered hosts.
    const boxes = [...container.querySelectorAll<HTMLInputElement>(".profile-forgelist input[type='checkbox']")];
    expect(boxes.map((b) => b.checked)).toEqual([true, true, true]);

    // Uncheck github.com so only the private GitHub & GitLab instances stay.
    await act(async () => boxes[0]!.click());
    await act(async () => save().click());
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "acme",
        forgeHosts: ["github.northwind-labs.net", "gitlab.northwind-labs.net"]
      })
    );

    // Switching back to "All enabled" clears the allowlist with null.
    onUpdate.mockClear();
    const allBtn = [...container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("All enabled")
    )!;
    await act(async () => allBtn.click());
    await act(async () => save().click());
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "acme",
        forgeHosts: null
      })
    );
  });
});

describe("ProfileModal — icon", () => {
  it("saves the chosen monogram, and returns a profile to automatic", async () => {
    const onUpdate = vi.fn(async () => null);
    await act(async () => {
      root.render(
        <ProfileModal
          mode="edit"
          profile={{ ...ACME, avatar: { kind: "domain-icon", iconId: "0123456789abcdef01234567" } }}
          onCreate={async () => null}
          onUpdate={onUpdate}
          onSetRoots={async () => null}
          pickDirectories={async () => []}
          onClose={() => {}}
        />
      );
    });
    const button = (text: string) =>
      [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text)!;
    const monogram = container.querySelector<HTMLButtonElement>('.profile-icon-picker__tile[aria-label="Monogram"]')!;
    await act(async () => monogram.click());
    await act(async () => button("Save").click());
    expect(onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ avatar: { kind: "monogram" } }));

    await act(async () => button("Use automatic").click());
    await act(async () => button("Save").click());
    expect(onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ avatar: null }));
  });
});

describe("ProfileModal — icon lookup", () => {
  it("never asks about a domain the user is still typing, only the email they commit", async () => {
    vi.useFakeTimers();
    try {
      await act(async () => {
        root.render(
          <ProfileModal
            mode="create"
            onCreate={async () => null}
            onUpdate={async () => null}
            onSetRoots={async () => null}
            pickDirectories={async () => []}
            onClose={() => {}}
          />
        );
      });
      const input = container.querySelector<HTMLInputElement>('input[placeholder="you@company.com"]')!;
      const type = async (value: string) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        await act(async () => {
          setter.call(input, value);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
      };
      const asked = () =>
        mocks.dispatch.mock.calls.filter(([name]) => name === "profile:domainIcons").map(([, req]) => req);

      // A long pause at "pwrdrvr.co", a real domain someone else owns.
      await type("harold@pwrdrvr.co");
      await act(async () => vi.advanceTimersByTime(5000));
      expect(asked()).toEqual([]);

      await type("harold@pwrdrvr.com");
      await act(async () => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
      expect(asked()).toEqual([{ domain: "pwrdrvr.com" }]);
    } finally {
      vi.useRealTimers();
    }
  });
});
