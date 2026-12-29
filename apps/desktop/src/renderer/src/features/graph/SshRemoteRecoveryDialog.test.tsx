// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ok, type SshRemoteRecovery } from "@pwrgit/shared";

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn()
}));

vi.mock("../../lib/pwrgit", () => ({ dispatch: mocks.dispatch }));
vi.mock("../../lib/toast", () => ({
  showErrorToast: mocks.showErrorToast,
  showInfoToast: mocks.showInfoToast
}));

import { SshRemoteRecoveryDialog } from "./SshRemoteRecoveryDialog";

const recovery: SshRemoteRecovery = {
  remote: "origin",
  httpsUrl: "https://github.com/pwrdrvr/PwrAgent.git",
  sshUrl: "git@github.com:pwrdrvr/PwrAgent.git",
  pushUrlWillAlsoChange: true
};

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  mocks.dispatch.mockResolvedValue(ok(null));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <SshRemoteRecoveryDialog
        worktreeId="worktree-1"
        operation="pull"
        recovery={recovery}
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />
    );
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

describe("SshRemoteRecoveryDialog", () => {
  it("explains that checkout-time Git LFS authentication can use SSH", () => {
    expect(container.textContent).toContain("Git LFS during checkout");
  });

  it.each([
    ["fetch", "Fetch"],
    ["push", "Push"]
  ] as const)(
    "names the %s Git refused, and promises nothing about LFS for it",
    async (operation, label) => {
      const onChanged = vi.fn();
      await act(async () => {
        root.render(
          <SshRemoteRecoveryDialog
            worktreeId="worktree-1"
            operation={operation}
            recovery={recovery}
            onClose={vi.fn()}
            onChanged={onChanged}
          />
        );
      });

      expect(container.textContent).toContain(
        `${label} found no HTTPS credential.`
      );
      expect(container.textContent).not.toContain("Pull");
      expect(container.textContent).not.toContain("LFS");

      const primary = () =>
        container.querySelector<HTMLButtonElement>(".modal__create");
      await act(async () => {
        primary()?.click();
        await Promise.resolve();
      });
      await act(async () => {
        primary()?.click();
        await Promise.resolve();
      });
      expect(mocks.showInfoToast).toHaveBeenCalledWith({
        title: "Remote changed to SSH",
        message: `origin now uses SSH. ${label} again.`,
        // The chip's URL is the one the remote has now — the SSH one.
        subject: {
          worktreeId: "worktree-1",
          remote: { name: "origin", url: recovery.sshUrl }
        }
      });
      expect(
        mocks.dispatch.mock.calls.some(([name]) =>
          ["remote:fetch", "remote:pull", "remote:push"].includes(name)
        )
      ).toBe(false);
      expect(onChanged).toHaveBeenCalledOnce();
    }
  );

  it("tests first, changes only after success, and never retries Pull", async () => {
    const onChanged = vi.fn();
    await act(async () => {
      root.render(
        <SshRemoteRecoveryDialog
          worktreeId="worktree-1"
          operation="pull"
          recovery={recovery}
          onClose={vi.fn()}
          onChanged={onChanged}
        />
      );
    });
    const testButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Test SSH connection"
    );

    await act(async () => {
      testButton?.click();
      await Promise.resolve();
    });

    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(
      "remote:testSshRecovery",
      { worktreeId: "worktree-1", recovery }
    );
    expect(container.textContent).toContain("SSH can read this repository");
    expect(container.textContent).toContain("Push access wasn’t checked.");
    const changeButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Change origin to SSH"
    );

    await act(async () => {
      changeButton?.click();
      await Promise.resolve();
    });

    expect(mocks.dispatch).toHaveBeenLastCalledWith(
      "remote:applySshRecovery",
      { worktreeId: "worktree-1", recovery }
    );
    expect(
      mocks.dispatch.mock.calls.some(([name]) => name === "remote:pull")
    ).toBe(false);
    expect(mocks.showInfoToast).toHaveBeenCalledWith({
      title: "Remote changed to SSH",
      message: "origin now uses SSH. Pull again.",
      subject: {
        worktreeId: "worktree-1",
        remote: { name: "origin", url: recovery.sshUrl }
      }
    });
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it("warns when changing the fetch URL also changes the effective push URL", () => {
    expect(container.textContent).toContain("Pushes will use SSH too.");
  });

  it("explains when a separate push URL remains unchanged", async () => {
    await act(async () => {
      root.render(
        <SshRemoteRecoveryDialog
          worktreeId="worktree-1"
          operation="pull"
          recovery={{ ...recovery, pushUrlWillAlsoChange: false }}
          onClose={vi.fn()}
          onChanged={vi.fn()}
        />
      );
    });

    expect(container.textContent).toContain(
      "The separate push URL stays as it is."
    );
    expect(container.textContent).not.toContain(
      "Pushes will use SSH too."
    );
  });
});
