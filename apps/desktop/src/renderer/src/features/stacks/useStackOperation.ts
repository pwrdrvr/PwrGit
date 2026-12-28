import { useCallback, useEffect, useRef, useState } from "react";
import type { OperationState, Repo, RepositoryStack, StackAction, StackApplied, StackConflict, StackPlanPreview } from "@pwrgit/shared";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { showErrorToast, showInfoToast } from "../../lib/toast";

type Stage =
  | { phase: "idle" }
  | { phase: "plan"; plan: StackPlanPreview }
  | { phase: "conflict"; conflict: StackConflict }
  | { phase: "done"; key: string; applied: StackApplied };

const IDLE: Stage = { phase: "idle" };

export function useStackOperation(
  repo: Repo | undefined,
  stackId: string | undefined,
  onStackChanged: (repoId: string, stack: RepositoryStack) => void,
  showRail: () => void,
) {
  const repoId = repo?.id;
  const profileId = repo?.profileId;
  const key = JSON.stringify([profileId, repoId, stackId]);
  const active = useRef(key);
  // One number per visit to a stack: coming back is a new one, so an answer
  // asked for on the last visit cannot settle this one's.
  const visit = useRef(0);
  if (active.current !== key) {
    active.current = key;
    visit.current += 1;
  }
  /** Taken when an operation starts: whether its stack is still on screen. */
  const track = () => {
    const started = visit.current;
    return () => visit.current === started;
  };
  /** A failure with no rail left to say it on. */
  const reportElsewhere = (title: string, message: string) => {
    if (repoId) showErrorToast({ title, message, subject: { repoId } });
  };
  const stillSelected = () => active.current === key;
  const [savedStage, setStage] = useState<Stage>(IDLE);
  const stage = savedStage.phase === "done" && savedStage.key !== key ? IDLE : savedStage;
  const [pending, setPending] = useState<"plan" | "run" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [operation, setOperation] = useState<OperationState | null>(null);
  const conflictId = stage.phase === "conflict" ? stage.conflict.worktreeId : null;

  const loadConflict = useCallback(async () => {
    if (!repoId || !profileId || !stackId) return null;
    const result = await dispatch("stack:conflict", { repoId, profileId, stackId });
    return result.ok ? result.value : null;
  }, [repoId, profileId, stackId]);

  useEffect(() => {
    let live = true;
    setStage(previous => previous.phase === "done" && previous.key === key ? previous : IDLE);
    setError(null);
    setPending(null);
    void loadConflict().then(conflict => {
      if (live && conflict) setStage({ phase: "conflict", conflict });
    }).catch(() => undefined);
    return () => { live = false; };
  }, [loadConflict, key]);

  useEffect(() => {
    if (!conflictId) { setOperation(null); return; }
    let live = true;
    const refresh = () => {
      void dispatch("operation:state", { worktreeId: conflictId }).then(result => {
        if (live && result.ok) setOperation(result.value);
      });
      void loadConflict().then(conflict => {
        if (live && conflict) setStage({ phase: "conflict", conflict });
      });
    };
    refresh();
    const changes = subscribe("changes:changed", event => { if (event.worktreeId === conflictId) refresh(); });
    const worktree = subscribe("worktree:changed", event => { if (event.worktreeId === conflictId) refresh(); });
    window.addEventListener("focus", refresh);
    return () => {
      live = false;
      changes();
      worktree();
      window.removeEventListener("focus", refresh);
    };
  }, [conflictId, loadConflict]);

  const report = (applied: StackApplied) => {
    if (!repoId || !profileId) return;
    if (stillSelected()) {
      setStage({ phase: "done", key: JSON.stringify([profileId, repoId, applied.stack?.id ?? stackId]), applied });
      if (applied.stack) onStackChanged(repoId, applied.stack);
    }
    const count = applied.plan.moves.length;
    const title = applied.plan.action.kind === "restack" ?
      `Restacked ${count} ${count === 1 ? "branch" : "branches"}` : "Stack updated";
    showInfoToast({
      title, message: applied.checkoutWarning ?? "Nothing was pushed.",
      subject: { repoId },
      action: {
        label: "Undo", run: () => void dispatch("stack:undo", { repoId, profileId, operationId: applied.operationId })
          .then(result => {
            if (result.ok) {
              if (stillSelected() || active.current === JSON.stringify([profileId, repoId, applied.stack?.id])) setStage(IDLE);
              showInfoToast({ title: "Stack operation undone", message: "Previous branch tips restored.", subject: { repoId } });
            } else showErrorToast({ title: "Could not undo stack operation", message: result.error.message, subject: { repoId } });
          }),
      },
    });
  };

  const requested = async (action: StackAction) => {
    if (!repoId || !profileId || !stackId || pending) return;
    const here = track();
    setPending("plan");
    setError(null);
    setStage(IDLE);
    showRail();
    try {
      const result = await dispatch("stack:plan", { repoId, profileId, stackId, action });
      if (!here()) return;
      if (result.ok) setStage({ phase: "plan", plan: result.value });
      else setError(result.error.message);
    } finally { if (here()) setPending(null); }
  };

  const run = async (cleanPrefix: boolean, worktreeId: string | undefined) => {
    if (!repoId || !profileId || pending || stage.phase !== "plan") return;
    const here = track();
    setPending("run");
    setError(null);
    try {
      const result = await dispatch("stack:apply", {
        repoId, profileId, planId: stage.plan.id, cleanPrefix, ...(worktreeId ? { worktreeId } : {}),
      });
      if (result.ok) report(result.value);
      else if (here()) setError(result.error.message);
      else reportElsewhere("Could not update stack", result.error.message);
    } finally { if (here()) setPending(null); }
  };

  const resolve = async () => {
    if (!repoId || !profileId || pending || stage.phase !== "plan") return;
    const here = track();
    setPending("run");
    setError(null);
    try {
      const result = await dispatch("stack:resolve", { repoId, profileId, planId: stage.plan.id });
      if (!here()) {
        if (!result.ok) reportElsewhere("Could not open conflicts", result.error.message);
        return;
      }
      if (result.ok) setStage({ phase: "conflict", conflict: result.value });
      else setError(result.error.message);
    } finally { if (here()) setPending(null); }
  };

  const finish = async (close = false) => {
    if (!repoId || !profileId || pending || stage.phase !== "conflict") return;
    const here = track();
    setPending("run");
    setError(null);
    try {
      const result = await dispatch("stack:finishConflict", { repoId, profileId, planId: stage.conflict.plan.id, ...(close ? { close } : {}) });
      if (result.ok && result.value.applied) report(result.value.applied);
      else if (here()) {
        if (!result.ok) setError(result.error.message);
        else setStage(result.value.plan ? { phase: "plan", plan: result.value.plan } : IDLE);
      } else if (!result.ok) reportElsewhere("Could not update stack", result.error.message);
    } finally { if (here()) setPending(null); }
  };

  const recover = async () => {
    if (!repoId || !profileId || pending) return;
    const here = track();
    setPending("run");
    setError(null);
    showRail();
    try {
      const result = await dispatch("stack:recover", { repoId, profileId });
      if (!result.ok) {
        if (here()) setError(result.error.message);
        else reportElsewhere("Could not recover stack", result.error.message);
      }
      if (result.ok) showInfoToast({ title: "Stack recovered", message: "Cleared an interrupted operation.", subject: { repoId } });
    } finally { if (here()) setPending(null); }
  };

  return { stage, pending, error, operation, requested, run, resolve, finish, loadConflict, recover,
    cancel: () => { setStage(IDLE); setError(null); } };
}

export type StackOperationControls = ReturnType<typeof useStackOperation>;
