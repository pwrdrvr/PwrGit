// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ok,
  type SparseCheckoutPlan,
  type SparseCheckoutStatus,
  type SparseDirectoryListing,
  type Worktree
} from "@pwrgit/shared";

const bridge = vi.hoisted(() => ({
  dispatch: vi.fn(),
  subscribe: vi.fn(
    (_channel: string, _cb: (payload: unknown) => void): (() => void) =>
      () => undefined
  )
}));

vi.mock("../../lib/pwrgit", () => ({
  dispatch: bridge.dispatch,
  subscribe: bridge.subscribe
}));

vi.mock("../../lib/toast", () => ({
  showInfoToast: vi.fn(),
  showErrorToast: vi.fn()
}));

import { SparseCheckoutChip } from "./SparseCheckoutChip";
import { SparseCheckoutDialog } from "./SparseCheckoutDialog";
import { closeSparseCheckout, currentSparseCheckout } from "./sparse-checkout";

const baseWorktree: Worktree = {
  id: "wt-1",
  repoId: "repo-1",
  branch: "main",
  path: "/repos/winget-pkgs",
  dirty: 0,
  ahead: 0,
  behind: 0,
  behindDefault: 0,
  defaultBranch: "main",
  mergedIntoDefault: false,
  divergedFromDefault: false,
  isDefaultBranch: true,
  pinned: false,
  isPrimary: true
};

const largeFullStatus: SparseCheckoutStatus = {
  worktreeId: "wt-1",
  worktreePath: "/repos/winget-pkgs",
  isPrimary: true,
  branch: "main",
  head: "4da754186b760000000000000000000000000000",
  mode: "full",
  cones: [],
  legacyPatterns: [],
  sparseIndexEnabled: false,
  sparseIndexSupported: true,
  worktreeConfigEnabled: false,
  configScope: "none",
  siblingWorktreeCount: 1,
  cost: {
    indexEntries: 805_290,
    indexBytes: 98 * 1024 * 1024,
    lastStatusDurationMs: 13_440,
    level: "large",
    reasons: ["index_entries", "index_bytes", "slow_status"]
  }
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  bridge.dispatch.mockReset();
  bridge.subscribe.mockClear();
  closeSparseCheckout();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  closeSparseCheckout();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("SparseCheckoutChip", () => {
  it("shows a large-checkout suggestion chip only for large checkouts and opens the dialog on click", async () => {
    bridge.dispatch.mockResolvedValueOnce(ok(largeFullStatus));
    act(() => {
      root.render(<SparseCheckoutChip worktree={baseWorktree} repoName="winget-pkgs" />);
    });
    await flush();

    const btn = container.querySelector("button.sparse-chip");
    expect(btn?.textContent).toBe("large checkout");
    act(() => {
      btn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(currentSparseCheckout()?.worktree.id).toBe("wt-1");
  });

  it("renders nothing for normal full checkouts and renders cone counts for active sparse checkouts", async () => {
    bridge.dispatch.mockResolvedValueOnce(
      ok({
        ...largeFullStatus,
        cost: {
          indexEntries: 120,
          indexBytes: 12_000,
          lastStatusDurationMs: 15,
          level: "normal",
          reasons: []
        }
      })
    );
    act(() => {
      root.render(<SparseCheckoutChip worktree={baseWorktree} repoName="small" />);
    });
    await flush();
    expect(container.querySelector("button.sparse-chip")).toBeNull();

    bridge.dispatch.mockResolvedValueOnce(
      ok({
        ...largeFullStatus,
        worktreeId: "wt-2",
        mode: "cone",
        cones: ["manifests/p/PwrDrvr"],
        sparseIndexEnabled: true,
        cost: {
          indexEntries: 13,
          indexBytes: 63_950,
          lastStatusDurationMs: 35,
          level: "normal",
          reasons: []
        }
      })
    );
    act(() => {
      root.render(
        <SparseCheckoutChip
          worktree={{ ...baseWorktree, id: "wt-2" }}
          repoName="winget-pkgs"
        />
      );
    });
    await flush();
    expect(container.querySelector("button.sparse-chip")?.textContent).toBe(
      "sparse · 1 dir"
    );
  });

  it("ignores changes:changed and coalesces duplicate worktree:changed events", async () => {
    const listeners = new Map<string, Set<(payload: unknown) => void>>();
    bridge.subscribe.mockImplementation(
      (channel: string, cb: (payload: unknown) => void) => {
        const set = listeners.get(channel) ?? new Set();
        set.add(cb);
        listeners.set(channel, set);
        return () => {
          set.delete(cb);
        };
      }
    );
    bridge.dispatch.mockResolvedValue(ok(largeFullStatus));

    act(() => {
      root.render(<SparseCheckoutChip worktree={baseWorktree} repoName="winget-pkgs" />);
    });
    await flush();
    expect(bridge.dispatch).toHaveBeenCalledTimes(1);
    expect(listeners.has("changes:changed")).toBe(false);

    // Emit 3 rapid duplicate worktree:changed events; they must coalesce into 1 inspect.
    act(() => {
      for (let i = 0; i < 3; i += 1) {
        for (const cb of listeners.get("worktree:changed") ?? []) {
          cb({ worktreeId: "wt-1" });
        }
      }
    });
    await flush();
    expect(bridge.dispatch).toHaveBeenCalledTimes(2);
  });
});

describe("SparseCheckoutDialog", () => {
  it("selects cones lazily, reviews plan with ignored-file opt-in, and applies with fingerprint", async () => {
    const rootListing: SparseDirectoryListing = {
      worktreeId: "wt-1",
      parentDir: "",
      head: largeFullStatus.head,
      entries: [
        { path: "manifests", name: "manifests" },
        { path: "tools", name: "tools" }
      ],
      total: 2,
      truncated: false
    };
    const plan: SparseCheckoutPlan = {
      fingerprint: "a".repeat(64),
      worktreeId: "wt-1",
      worktreePath: "/repos/winget-pkgs",
      head: largeFullStatus.head,
      currentMode: "full",
      currentCones: [],
      legacyPatterns: [],
      targetMode: "cone",
      targetCones: ["manifests/p/PwrDrvr"],
      addedCones: ["manifests/p/PwrDrvr"],
      removedCones: [],
      subsumedCones: [],
      willUseSparseIndex: true,
      willEnableWorktreeConfig: true,
      siblingWorktreeCount: 1,
      isNoOp: false,
      requiresLegacyConversionConfirm: false,
      requiresIgnoredRemovalConfirm: true,
      blockers: [],
      warnings: [
        {
          code: "ignored_files_removed_large_checkout",
          message:
            "Local gitignored files inside hidden folders will be removed from disk in this worktree."
        }
      ],
      dirtyOutsideTarget: [],
      ignoredRisk: {
        directories: [],
        samplePaths: [],
        totalIgnoredEntries: 0,
        truncated: false,
        willDeleteIgnored: true,
        detectionSkippedReason: "Large checkout"
      },
      tradeoffs: ["Scoped to this worktree only."],
      cost: largeFullStatus.cost
    };

    bridge.dispatch.mockImplementation(async (cmd: string) => {
      if (cmd === "worktree:sparseInspect") return ok(largeFullStatus);
      if (cmd === "worktree:sparseListDirs") return ok(rootListing);
      if (cmd === "worktree:sparsePlan") return ok(plan);
      if (cmd === "worktree:sparseApply") {
        return ok({
          worktreeId: "wt-1",
          status: {
            ...largeFullStatus,
            mode: "cone",
            cones: ["manifests/p/PwrDrvr"],
            sparseIndexEnabled: true
          },
          warnings: [],
          durationMs: 42
        });
      }
      throw new Error(`Unexpected command ${cmd}`);
    });

    const onClose = vi.fn();
    const onComplete = vi.fn();
    act(() => {
      root.render(
        <SparseCheckoutDialog
          worktree={baseWorktree}
          repoName="winget-pkgs"
          onClose={onClose}
          onComplete={onComplete}
        />
      );
    });
    await flush();

    // Large checkout callout appears with cheap evidence.
    expect(container.textContent).toContain("Large checkout");
    expect(container.textContent).toContain("805,290 indexed entries");

    // Add a deep cone path manually.
    const pathInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Add folder path"]'
    )!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      )!.set!;
      setter.call(pathInput, "manifests/p/PwrDrvr");
      pathInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const addBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Add folder"
    )!;
    act(() => {
      addBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    // Click Review change -> enters review step.
    const reviewBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Review change"
    )!;
    act(() => {
      reviewBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await flush();

    // Apply button MUST be disabled until ignored-removal checkbox is checked.
    const applyBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Apply sparse checkout"
    ) as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true);

    const confirmBox = container.querySelector<HTMLInputElement>(
      ".sparse-confirm-box input[type='checkbox']"
    )!;
    act(() => {
      confirmBox.click();
    });
    expect(applyBtn.disabled).toBe(false);

    act(() => {
      applyBtn.click();
    });
    await flush();

    expect(bridge.dispatch).toHaveBeenCalledWith("worktree:sparseApply", {
      worktreeId: "wt-1",
      action: {
        kind: "set_cones",
        directories: ["manifests/p/PwrDrvr"],
        sparseIndex: true
      },
      expectedFingerprint: "a".repeat(64),
      allowLegacyNonConeConversion: false,
      allowIgnoredRemoval: true
    });
    expect(onComplete).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("surfaces legacy non-cone patterns and requires explicit conversion opt-in", async () => {
    const legacyStatus: SparseCheckoutStatus = {
      ...largeFullStatus,
      mode: "non_cone",
      legacyPatterns: ["*.md", "!docs/private/*"],
      cost: {
        indexEntries: 40,
        indexBytes: 4096,
        lastStatusDurationMs: 12,
        level: "normal",
        reasons: []
      }
    };
    const legacyPlan: SparseCheckoutPlan = {
      fingerprint: "b".repeat(64),
      worktreeId: "wt-1",
      worktreePath: "/repos/winget-pkgs",
      head: largeFullStatus.head,
      currentMode: "non_cone",
      currentCones: [],
      legacyPatterns: ["*.md", "!docs/private/*"],
      targetMode: "cone",
      targetCones: [],
      addedCones: [],
      removedCones: [],
      subsumedCones: [],
      willUseSparseIndex: true,
      willEnableWorktreeConfig: true,
      siblingWorktreeCount: 0,
      isNoOp: false,
      requiresLegacyConversionConfirm: true,
      requiresIgnoredRemovalConfirm: false,
      blockers: [],
      warnings: [
        {
          code: "legacy_non_cone_conversion",
          message: "Replaces legacy non-cone patterns."
        }
      ],
      dirtyOutsideTarget: [],
      ignoredRisk: {
        directories: [],
        samplePaths: [],
        totalIgnoredEntries: 0,
        truncated: false,
        willDeleteIgnored: false
      },
      tradeoffs: ["Scoped to this worktree."],
      cost: legacyStatus.cost
    };

    bridge.dispatch.mockImplementation(async (cmd: string) => {
      if (cmd === "worktree:sparseInspect") return ok(legacyStatus);
      if (cmd === "worktree:sparseListDirs") {
        return ok({
          worktreeId: "wt-1",
          parentDir: "",
          head: legacyStatus.head,
          entries: [],
          total: 0,
          truncated: false
        });
      }
      if (cmd === "worktree:sparsePlan") return ok(legacyPlan);
      throw new Error(`Unexpected command ${cmd}`);
    });

    act(() => {
      root.render(
        <SparseCheckoutDialog worktree={baseWorktree} onClose={vi.fn()} />
      );
    });
    await flush();

    expect(container.textContent).toContain("Selecting folders replaces them");
    expect(container.textContent).toContain("!docs/private/*");
    expect(container.textContent).toContain("Full checkout");

    const reviewBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Review change"
    )!;
    act(() => {
      reviewBtn.click();
    });
    await flush();

    const applyBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Apply sparse checkout"
    ) as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true);
  });

  it("resets review/tree state and ignores stale loadDir replies when worktree prop changes", async () => {
    let resolveWt1Dirs!: (value: unknown) => void;
    const wt2Status: SparseCheckoutStatus = {
      ...largeFullStatus,
      worktreeId: "wt-2",
      worktreePath: "/repos/second-wt",
      branch: "feature/two",
      cost: {
        indexEntries: 20,
        indexBytes: 2048,
        lastStatusDurationMs: 10,
        level: "normal",
        reasons: []
      }
    };
    const wt1Plan: SparseCheckoutPlan = {
      fingerprint: "c".repeat(64),
      worktreeId: "wt-1",
      worktreePath: "/repos/winget-pkgs",
      head: largeFullStatus.head,
      currentMode: "full",
      currentCones: [],
      legacyPatterns: [],
      targetMode: "cone",
      targetCones: [],
      addedCones: [],
      removedCones: [],
      subsumedCones: [],
      willUseSparseIndex: true,
      willEnableWorktreeConfig: true,
      siblingWorktreeCount: 0,
      isNoOp: false,
      requiresLegacyConversionConfirm: false,
      requiresIgnoredRemovalConfirm: false,
      blockers: [],
      warnings: [],
      dirtyOutsideTarget: [],
      ignoredRisk: {
        directories: [],
        samplePaths: [],
        totalIgnoredEntries: 0,
        truncated: false,
        willDeleteIgnored: false
      },
      tradeoffs: ["Scoped."],
      cost: largeFullStatus.cost
    };

    bridge.dispatch.mockImplementation((cmd: string, req: { worktreeId: string }) => {
      if (cmd === "worktree:sparseInspect") {
        return Promise.resolve(ok(req.worktreeId === "wt-1" ? largeFullStatus : wt2Status));
      }
      if (cmd === "worktree:sparseListDirs") {
        if (req.worktreeId === "wt-1") {
          return new Promise((resolve) => {
            resolveWt1Dirs = resolve;
          });
        }
        return Promise.resolve(
          ok({
            worktreeId: "wt-2",
            parentDir: "",
            head: wt2Status.head,
            entries: [{ path: "wt2-folder", name: "wt2-folder" }],
            total: 1,
            truncated: false
          })
        );
      }
      if (cmd === "worktree:sparsePlan") {
        return Promise.resolve(ok(wt1Plan));
      }
      throw new Error(`Unexpected command ${cmd}`);
    });

    act(() => {
      root.render(
        <SparseCheckoutDialog worktree={baseWorktree} onClose={vi.fn()} />
      );
    });
    await flush();

    // Advance wt-1 into review step while wt-1's root listDirs is still pending.
    const reviewBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Review change"
    )!;
    act(() => {
      reviewBtn.click();
    });
    await flush();
    expect(container.textContent).toContain("Full checkout → Selected folders");

    // Switch dialog to wt-2 without unmounting.
    const wt2 = { ...baseWorktree, id: "wt-2", branch: "feature/two", path: "/repos/second-wt" };
    act(() => {
      root.render(
        <SparseCheckoutDialog worktree={wt2} onClose={vi.fn()} />
      );
    });
    await flush();

    // Now resolve the stale wt-1 directory listing after switching to wt-2.
    act(() => {
      resolveWt1Dirs(
        ok({
          worktreeId: "wt-1",
          parentDir: "",
          head: largeFullStatus.head,
          entries: [{ path: "stale-wt1-folder", name: "stale-wt1-folder" }],
          total: 1,
          truncated: false
        })
      );
    });
    await flush();

    expect(container.textContent).toContain("wt2-folder");
    expect(container.textContent).not.toContain("stale-wt1-folder");
    expect(container.textContent).not.toContain("Full checkout → Selected folders");
  });
});
