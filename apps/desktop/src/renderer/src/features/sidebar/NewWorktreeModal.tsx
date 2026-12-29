import { useRef, useState } from "react";
import type { OpenChangeRequest, Repo } from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { useModal } from "../../lib/useModal";
import { PrChip } from "./PrChip";

export function NewWorktreeModal({
  repo,
  initialBranch = "",
  initialNewBranch = true,
  startPoint,
  changeRequest,
  onCreate,
  onClose
}: {
  repo: Repo;
  initialBranch?: string;
  initialNewBranch?: boolean;
  startPoint?: string;
  /** Opened from a PR row: name the PR, so the branch field is not the only
   *  clue to what is being checked out. */
  changeRequest?: OpenChangeRequest;
  onCreate: (
    branch: string,
    newBranch: boolean,
    startPoint?: string
  ) => Promise<string | null>;
  onClose: () => void;
}) {
  const [branch, setBranch] = useState(initialBranch);
  const [newBranch, setNewBranch] = useState(initialNewBranch);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (): Promise<void> => {
    if (branch.trim() === "") return;
    setBusy(true);
    setError(null);
    const message = await onCreate(branch.trim(), newBranch, startPoint);
    setBusy(false);
    if (message === null) onClose();
    else setError(message);
  };

  // The branch field, not the first tabbable control: with a PR strip above
  // it, that would be the chip, whose focus opens its status card over the
  // title.
  const inputRef = useRef<HTMLInputElement>(null);
  const modalRef = useModal<HTMLDivElement>({ onClose, initialFocusRef: inputRef });

  return (
    <div className="overlay-backdrop" onClick={onClose}>
      <div ref={modalRef}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal__title">New worktree · {repo.name}</div>
        {changeRequest !== undefined && (
          <div className="modal__subject">
            <PrChip pr={changeRequest} />
            <span className="modal__subject-title">{changeRequest.title}</span>
          </div>
        )}
        <input
          ref={inputRef}
          className="modal__input"
          autoFocus
          value={branch}
          onChange={(e) => setBranch(e.target.value)}
          placeholder="Branch name"
          onKeyDown={(e) => {
            // Escape is the dialog's, via useModal.
            if (e.key === "Enter") void submit();
          }}
        />
        <label className="modal__check">
          <input
            type="checkbox"
            checked={newBranch}
            disabled={startPoint !== undefined}
            onChange={(e) => setNewBranch(e.target.checked)}
          />
          Create as a new branch
        </label>
        {startPoint !== undefined && (
          <div className="modal__hint">Starting from {startPoint}</div>
        )}
        <div className="modal__error modal__error--line" role="alert">
          {error}
        </div>
        <div className="modal__actions">
          <button className="modal__cancel" onClick={onClose}>
            Cancel
          </button>
          <button
            className="modal__create"
            disabled={busy || branch.trim() === ""}
            onClick={() => void submit()}
          >
            <BusyLabel busy={busy} idle="Create worktree" working="Creating…" />
          </button>
        </div>
      </div>
    </div>
  );
}
