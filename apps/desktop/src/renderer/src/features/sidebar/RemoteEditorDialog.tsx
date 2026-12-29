import { useState } from "react";
import type { RemoteSummary, Repo } from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { dispatch } from "../../lib/pwrgit";
import { showErrorToast } from "../../lib/toast";
import { useModal } from "../../lib/useModal";
import { useMounted } from "../../lib/useMounted";

export function RemoteEditorDialog({
  repo,
  remote,
  onSaved,
  onClose
}: {
  repo: Repo;
  remote?: RemoteSummary;
  onSaved: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(remote?.name ?? "");
  const [fetchUrl, setFetchUrl] = useState(remote?.fetchUrl ?? "");
  const [pushUrl, setPushUrl] = useState(
    remote !== undefined && remote.pushUrl !== remote.fetchUrl ? remote.pushUrl : ""
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editing = remote !== undefined;
  const mounted = useMounted();

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const result = editing
      ? await dispatch("remote:update", {
          repoId: repo.id,
          originalName: remote.name,
          name: name.trim(),
          fetchUrl: fetchUrl.trim(),
          ...(pushUrl.trim() === "" ? {} : { pushUrl: pushUrl.trim() })
        })
      : await dispatch("remote:add", {
          repoId: repo.id,
          name: name.trim(),
          fetchUrl: fetchUrl.trim(),
          ...(pushUrl.trim() === "" ? {} : { pushUrl: pushUrl.trim() })
        });
    setBusy(false);
    if (!result.ok) {
      const message = result.error.message.split("\n")[0];
      setError(message);
      if (!mounted.current) {
        showErrorToast({
          title: editing ? "Edit remote failed" : "Add remote failed",
          message,
          detail: result.error.message,
          subject: { repoId: repo.id }
        });
      }
      return;
    }
    onSaved();
    if (mounted.current) onClose();
  };

  const modalRef = useModal<HTMLDivElement>({ onClose });

  return (
    <div className="overlay-backdrop refs-push-backdrop" onClick={onClose}>
      <div
        ref={modalRef}
        aria-modal="true"
        tabIndex={-1}
        className="modal remote-editor"
        role="dialog"
        aria-label={editing ? `Edit remote ${remote.name}` : "Add remote"}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal__title">
          {editing ? `Edit remote · ${remote.name}` : `Add remote · ${repo.name}`}
        </div>
        <label className="refs-field">
          <span>Name</span>
          <input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="upstream"
          />
        </label>
        <label className="refs-field">
          <span>Fetch URL</span>
          <input
            value={fetchUrl}
            onChange={(event) => setFetchUrl(event.target.value)}
            placeholder="git@github.com:owner/repo.git"
          />
        </label>
        <label className="refs-field">
          <span>Push URL</span>
          <input
            value={pushUrl}
            onChange={(event) => setPushUrl(event.target.value)}
            placeholder="Same as fetch URL"
          />
        </label>
        <div className="modal__error modal__error--line" role="alert">
          {error}
        </div>
        <div className="modal__actions">
          <button className="modal__cancel" onClick={onClose}>
            Cancel
          </button>
          <button
            className="modal__create"
            disabled={busy || name.trim() === "" || fetchUrl.trim() === ""}
            onClick={() => void save()}
          >
            <BusyLabel busy={busy} idle={editing ? "Save remote" : "Add remote"} working="Saving…" />
          </button>
        </div>
      </div>
    </div>
  );
}
