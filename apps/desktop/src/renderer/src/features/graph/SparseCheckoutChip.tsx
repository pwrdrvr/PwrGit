import { useCallback, useEffect, useRef, useState } from "react";
import {
  formatCheckoutCostSummary,
  type SparseCheckoutStatus,
  type Worktree
} from "@pwrgit/shared";
import { dispatch, subscribe } from "../../lib/pwrgit";
import {
  hoverTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import { openSparseCheckout } from "./sparse-checkout";

function sparseChipPresentation(status: SparseCheckoutStatus): {
  label: string;
  tone: "ok" | "warn";
  tooltip: string;
  ariaLabel: string;
} | null {
  const costText = formatCheckoutCostSummary(status.cost);

  if (status.mode === "non_cone") {
    return {
      label: "sparse · legacy",
      tone: "warn",
      tooltip:
        "Legacy non-cone sparse-checkout patterns are active in this worktree. Click to inspect, restore a full checkout, or convert to cone mode.",
      ariaLabel: "Sparse checkout: legacy non-cone rules — open sparse checkout settings"
    };
  }

  if (status.mode === "cone") {
    const count = status.cones.length;
    const countLabel =
      count === 0
        ? "root only"
        : `${count} ${count === 1 ? "dir" : "dirs"}`;
    const listPreview =
      count === 0
        ? "Only root files are checked out."
        : `Active cones: ${status.cones.slice(0, 5).join(", ")}${count > 5 ? ` (+${count - 5} more)` : ""}.`;
    const indexNote = status.sparseIndexEnabled
      ? " Sparse index is enabled."
      : "";
    const largeNote =
      status.cost.level === "large" && costText
        ? ` Still large (${costText}) — narrow cones further if status feels slow.`
        : "";
    return {
      label: `sparse · ${countLabel}`,
      tone: status.cost.level === "large" ? "warn" : "ok",
      tooltip: `${listPreview}${indexNote}${largeNote} Click to edit cones or restore a full checkout.`,
      ariaLabel: `Sparse checkout: ${countLabel} — open sparse checkout settings`
    };
  }

  if (status.cost.level === "large") {
    return {
      label: "large checkout",
      tone: "warn",
      tooltip: `${costText ? `${costText}. ` : ""}This full checkout is unusually large. Click to narrow this worktree to specific folder cones with Git sparse checkout.`,
      ariaLabel: `Large checkout${costText ? ` (${costText})` : ""} — open sparse checkout`
    };
  }

  return null;
}

/**
 * Header chip showing sparse-checkout state or a cheap-evidence suggestion for
 * unusually large full checkouts on the selected worktree. Never narrows on its
 * own — clicking opens the reviewable Sparse Checkout dialog.
 */
export function SparseCheckoutChip({
  worktree,
  repoName,
  onComplete
}: {
  worktree: Worktree;
  repoName: string;
  onComplete?: (summary: string) => void;
}) {
  const tip = useViewportTooltip();
  const [status, setStatus] = useState<SparseCheckoutStatus | null>(null);
  const requestId = useRef(0);
  const inFlight = useRef(false);
  const queued = useRef(false);
  const scheduled = useRef(false);

  const inspect = useCallback(async () => {
    if (worktree.missing === true) {
      setStatus(null);
      return;
    }
    if (inFlight.current) {
      queued.current = true;
      return;
    }
    inFlight.current = true;
    const request = ++requestId.current;
    try {
      const result = await dispatch("worktree:sparseInspect", {
        worktreeId: worktree.id
      });
      if (request !== requestId.current) return;
      if (result?.ok === true) {
        setStatus(result.value);
      } else {
        setStatus(null);
      }
    } finally {
      inFlight.current = false;
      if (queued.current && request === requestId.current) {
        queued.current = false;
        void inspect();
      }
    }
  }, [worktree.id, worktree.missing]);

  useEffect(() => {
    inFlight.current = false;
    queued.current = false;
    scheduled.current = false;
    setStatus(null);
    void inspect();
    const unsubWorktree = subscribe("worktree:changed", (event) => {
      if (event.worktreeId !== worktree.id) return;
      if (inFlight.current) {
        queued.current = true;
        return;
      }
      if (scheduled.current) return;
      scheduled.current = true;
      const expectedRequest = requestId.current;
      queueMicrotask(() => {
        scheduled.current = false;
        if (requestId.current !== expectedRequest) return;
        void inspect();
      });
    });
    return () => {
      requestId.current += 1;
      inFlight.current = false;
      queued.current = false;
      scheduled.current = false;
      unsubWorktree();
    };
  }, [inspect, worktree.id]);

  if (status === null || status.worktreeId !== worktree.id) return null;
  const view = sparseChipPresentation(status);
  if (view === null) return null;

  return (
    <>
      <button
        type="button"
        className={`sparse-chip sparse-chip--${view.tone}`}
        aria-label={view.ariaLabel}
        {...hoverTooltip(tip, view.tooltip)}
        onClick={() => {
          tip.hide();
          openSparseCheckout({
            worktree,
            repoName,
            ...(onComplete === undefined ? {} : { onComplete })
          });
        }}
      >
        {view.label}
      </button>
      {tip.tooltipNode}
    </>
  );
}
