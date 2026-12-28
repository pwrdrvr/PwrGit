import type { ReactElement, ReactNode } from "react";
import { CloseButton } from "./CloseButton";

/**
 * The head of a `modal--framed` dialog: its title and the one close button.
 * The frame, head and footer hold still while `.modal__body` scrolls between
 * them, so nothing that loads or gets answered moves a control.
 */
export function DialogHead(props: {
  titleId: string;
  children: ReactNode;
  onClose: () => void;
  /** The dialog refuses to close, e.g. while Git is running. */
  locked?: boolean;
  /** False on a step where Esc goes back instead of closing. */
  escape?: boolean;
}): ReactElement {
  return (
    <header className="modal__head">
      <h2 className="modal__title" id={props.titleId}>
        {props.children}
      </h2>
      <CloseButton
        onClose={props.onClose}
        disabled={props.locked === true}
        escape={props.escape !== false}
      />
    </header>
  );
}
