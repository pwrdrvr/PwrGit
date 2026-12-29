import type { HTMLAttributes } from "react";
import {
  ASSUMED_FORGE_KIND,
  changeRequestSigil
} from "@pwrgit/shared";
import { CloseGlyph } from "../../lib/CloseGlyph";
import { WarningGlyph } from "../../lib/WarningGlyph";
import type { CheckoutNotice } from "./checkout-notice";

function Sentence({ notice }: { notice: CheckoutNotice }) {
  const { kind, branch, defaultBranch, pr } = notice;
  const ref =
    pr === undefined
      ? null
      : `${changeRequestSigil(pr.forge ?? ASSUMED_FORGE_KIND)}${pr.number}`;
  if (kind === "gone" && ref !== null) {
    return (
      <>
        <code>{branch}</code> was deleted from the remote after {ref} merged, so
        there is nothing to pull.
      </>
    );
  }
  // Only the local tracking ref is known to be missing, so say no more.
  if (kind === "gone") {
    return (
      <>
        The upstream of <code>{branch}</code> is gone, most likely deleted from
        the remote.
      </>
    );
  }
  if (kind === "landed") {
    return (
      <>
        <code>{branch}</code> is finished: {ref} merged.
      </>
    );
  }
  return (
    <>
      This primary checkout is on <code>{branch}</code>, not{" "}
      <code>{defaultBranch}</code>.
    </>
  );
}

/** The line under the header that says the primary checkout is off the default
 *  branch, with the way back. See `checkoutNotice` for when it shows. */
export function CheckoutNoticeStrip({
  notice,
  switching,
  blocked,
  onSwitch,
  onHide,
  hideTip
}: {
  notice: CheckoutNotice;
  switching: boolean;
  /** A fetch, pull or push is running here. */
  blocked: boolean;
  onSwitch: () => void;
  /** `byKeyboard`: focus was on the button, which is about to go. */
  onHide: (byKeyboard: boolean) => void;
  /** The header's own tooltip handlers for the hide button. */
  hideTip: HTMLAttributes<HTMLElement>;
}) {
  const quiet = notice.kind === "aside";
  return (
    <div
      className={`checkout-notice${quiet ? "" : " checkout-notice--finished"}`}
      role="note"
      aria-label="Primary checkout branch"
    >
      {!quiet && (
        <span className="checkout-notice__glyph">
          <WarningGlyph size={14} />
        </span>
      )}
      <span className="checkout-notice__text">
        <Sentence notice={notice} />
      </span>
      <button
        type="button"
        className="checkout-notice__switch"
        aria-busy={switching}
        aria-disabled={switching || blocked}
        onClick={() => {
          if (!switching && !blocked) onSwitch();
        }}
      >
        {switching
          ? `Switching to ${notice.defaultBranch}…`
          : `Switch to ${notice.defaultBranch}`}
      </button>
      {quiet && (
        <button
          type="button"
          className="checkout-notice__hide"
          aria-label="Don't show this for this repository"
          {...hideTip}
          // A keyboard activation reports no click count.
          onClick={(event) => onHide(event.detail === 0)}
        >
          <CloseGlyph size={12} />
        </button>
      )}
    </div>
  );
}
