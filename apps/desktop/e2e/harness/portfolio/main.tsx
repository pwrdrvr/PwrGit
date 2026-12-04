import { useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { err, ok, type ChangeRequestList, type ChangeRequestView as ChangeRequestViewData, type Repo } from "@pwrgit/shared";
import "@fontsource/geist-sans/400.css";
import "@fontsource/geist-sans/600.css";
import "@fontsource/geist-mono/500.css";
import "../../../src/renderer/src/styles/app.css";
import { ChangeRequestRail } from "../../../src/renderer/src/features/change-request/ChangeRequestRail";
import { ChangeRequestView } from "../../../src/renderer/src/features/change-request/ChangeRequestView";
import { ChangeRequestSelectionContext, changeRequestPickKey, type ChangeRequestPick } from "../../../src/renderer/src/features/change-request/change-request-selection";
import { useChangeRequestView } from "../../../src/renderer/src/features/change-request/useChangeRequestView";
import { RepoChangeRequestSection } from "../../../src/renderer/src/features/sidebar/RepoChangeRequestSection";

/**
 * Print renders for a portfolio (`portfolio-renders.spec.ts`): the real
 * request view, its rail and the sidebar's pull-request list against a fake
 * bridge. The spec builds a contrived repository with real git and hands this
 * page git's own answers as `window.__portfolio`, so the header's counts, the
 * rail's files and the diff agree with each other.
 */
type PortfolioData = {
  repo: Repo;
  list: ChangeRequestList;
  view: ChangeRequestViewData;
  commitPatches: Record<string, string>;
  number: number;
  now: number;
};
const data = (window as unknown as { __portfolio: PortfolioData }).__portfolio;
const noop = (): void => undefined;
const unanswered: string[] = [];

Object.assign(window, { pwrgit: {
  profileId: data.repo.profileId, platform: "darwin",
  on: () => () => undefined,
  dispatch: async (name: string, payload: { hash?: string } | undefined) => {
    if (name === "pr:openList") return ok(data.list);
    if (name === "pr:view") return ok(data.view);
    if (name === "stack:list") return ok({ schemaVersion: 1, readOnly: false, stacks: [] });
    // Some commands carry no request at all.
    const hash = payload?.hash;
    if (name === "diff:commit" && hash !== undefined && data.commitPatches[hash] !== undefined)
      return ok(data.commitPatches[hash]);
    unanswered.push(name);
    return err({ kind: "unknown", code: "fixture_call", message: `No fixture for ${name}` });
  },
}, __unanswered: unanswered });
document.documentElement.dataset["platform"] = "darwin";
window.localStorage.setItem(`pwrgit.changeRequestsOpen.${data.repo.id}`, "1");

function Harness() {
  const first = data.list.entries.find(entry => entry.pr.number === data.number)!;
  const [pick, setPick] = useState<ChangeRequestPick | null>({ repoId: data.repo.id, entry: first, via: "pointer", manyRemotes: false });
  const worktreeId = data.repo.worktrees[0]?.id ?? null;
  const state = useChangeRequestView(pick, worktreeId);
  const bodyRef = useRef<HTMLDivElement>(null);
  const selection = useMemo(() => ({
    selectedKey: pick ? changeRequestPickKey(pick.repoId, pick.entry) : null,
    select: (next: ChangeRequestPick) => setPick(next), clear: () => setPick(null),
  }), [pick]);
  return <ChangeRequestSelectionContext.Provider value={selection}>
    <div className="app" style={{ height: "100vh" }}>
      <div className="app-body" style={{ gridTemplateColumns: "340px minmax(0, 1fr) 320px" }}>
        <aside className="pane pane--sidebar" aria-label="Repositories">
          <div className="sidebar__tree" role="tree" style={{ padding: 14 }}>
            <strong>{data.repo.name}</strong>
            <RepoChangeRequestSection repo={data.repo} now={data.now} focusedWorktree={null} onRevealWorktree={noop}
              onCreateWorktree={noop} onOpenBrowser={noop} />
          </div>
        </aside>
        <main className="pane pane--main">
          {pick && <ChangeRequestView key={changeRequestPickKey(pick.repoId, pick.entry)} entry={pick.entry} repoId={pick.repoId}
            state={state} manyRemotes={false} worktreeId={worktreeId} now={data.now} bodyRef={bodyRef}
            onGoToWorktree={noop} onCreateWorktree={noop} onClose={noop} />}
        </main>
        {pick && <ChangeRequestRail key={changeRequestPickKey(pick.repoId, pick.entry)} state={state} now={data.now}
          onFocusFile={path => bodyRef.current?.querySelector(`.diff-file[data-path="${CSS.escape(path)}"]`)?.scrollIntoView({ block: "start" })}
          onCollapse={noop} />}
      </div>
    </div>
  </ChangeRequestSelectionContext.Provider>;
}

// Every face the scene draws, loaded before mount: `fonts.ready` alone resolves
// before any has been asked for, and the first layout would use a fallback.
void Promise.all([
  '400 13px "Geist Sans"', '600 13px "Geist Sans"', '500 12px "Geist Mono"'
].map(font => document.fonts.load(font)))
  .then(() => document.fonts.ready)
  .then(() => createRoot(document.getElementById("root")!).render(<Harness />));
