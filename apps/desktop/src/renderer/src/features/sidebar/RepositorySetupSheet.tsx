import { useEffect, useMemo, useState } from "react";
import { ghDefaultMismatch, ghDefaultNotice, type GhDefaultRepository, type IgnoreDestination, type RepositorySetup, type SetupIgnoreTest } from "@pwrgit/shared";
import { readMovedOnAnswer, readMovedOnRemote } from "../graph/pull-choice";
import { BusyLabel } from "../../lib/BusyLabel";
import { copyText } from "../../lib/copyText";
import { dispatch } from "../../lib/pwrgit";
import { useModal } from "../../lib/useModal";
import { showErrorToast } from "../../lib/toast";
import { ChevronGlyph } from "../../lib/ChevronGlyph";
import { currentPlatform, thisMachineNoun } from "../../lib/platform";

function layerTitle(destination: IgnoreDestination, platform: string): string {
  if (destination === "gitignore") return "Team rules";
  if (destination === "exclude") return "This clone";
  return `This ${thisMachineNoun(platform)}`;
}
const hookLanes = [
  { name: "Commit", action: "git commit", hooks: ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"] },
  { name: "Push", action: "git push", hooks: ["pre-push"] },
  { name: "Switch", action: "git switch", hooks: ["post-checkout"] },
  { name: "Merge", action: "git merge", hooks: ["pre-merge-commit", "post-merge"] },
  { name: "Rebase", action: "git rebase", hooks: ["pre-rebase", "post-rewrite"] }
] as const;

export type RepositorySetupPage = "hooks" | "ignore" | "gh";

function ghReason(gh: GhDefaultRepository): string {
  if (gh.status === "set") return `gh repo set-default chose it (remote.${gh.remote}.gh-resolved)`;
  if (gh.status === "implicit") return "every GitHub remote points at it";
  return `no default is set, and remote ${gh.remote} ranks first`;
}

/** What `gh` acts on in this clone without `--repo`. Shown so a fork
 *  checkout's `upstream` cannot silently receive a `gh pr create`. */
function GhDefaultPage({ gh, scope, movedOnRemote, busy, onUse }: {
  gh: GhDefaultRepository | null;
  scope: string;
  /** The remote PwrGit pulls from because the fork moved on, else null. */
  movedOnRemote: string | null;
  busy: boolean;
  /** Point gh at this remote's repository (an explicit click, never implied). */
  onUse: (remote: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const notice = ghDefaultNotice(gh, movedOnRemote);
  const movedOnConflict = movedOnRemote !== null && ghDefaultMismatch(gh, movedOnRemote) !== null;
  const useRemote = notice?.useRemote ?? null;
  const useCandidate = useRemote === null ? undefined : gh?.candidates.find((candidate) => candidate.remotes.includes(useRemote));
  const useRepository = useCandidate?.repository ?? null;
  // `gh repo set-default` takes `[HOST/]OWNER/REPO`; github.com needs no host.
  const command = useCandidate === undefined ? null : `gh repo set-default ${useCandidate.host === "github.com" ? "" : `${useCandidate.host}/`}${useCandidate.repository}`;
  return <>
    <div className="repository-setup__heading"><h3>GitHub CLI</h3><span className="discovery-scope discovery-scope--exclude">{scope}</span></div>
    <p className="repository-setup__intro"><code>gh pr create</code> and other <code>gh</code> commands act on one repository when you do not pass <code>--repo</code>. gh keeps that choice in this clone’s Git config, so every worktree shares it.</p>
    {gh === null && <p>PwrGit could not read this clone’s remotes.</p>}
    {gh !== null && gh.status === "none" && <p>No remote points at a GitHub repository, so gh has nothing to choose from.</p>}
    {gh !== null && gh.repository !== null && <div className="repository-setup__resolved"><span>gh uses</span><code>{gh.repository}</code><span>because</span><code>{ghReason(gh)}</code></div>}
    {gh !== null && notice !== null && <div className="repository-setup__warning" role="status">
      <strong>{movedOnConflict ? "gh still targets the repository this fork moved on from" : gh.status === "invalid" ? "gh cannot read this clone’s default repository" : "No default repository is set"}</strong>
      <p>{movedOnConflict || gh.status === "invalid" ? notice.text : <>gh picks by remote name (<code>upstream</code>, then <code>github</code>, then <code>origin</code>), not by where you push. A <code>gh pr create</code> run by an agent or a script would open its pull request on <code>{gh.repository}</code>.</>}</p>
      {useRemote !== null && useRepository !== null && command !== null && <div className="repository-setup__fix">
        <code>{command}</code>
        <button type="button" className="modal__cancel" onClick={() => { void copyText(command).then(() => setCopied(true)).catch(() => setCopied(false)); }}>{copied ? "Copied" : "Copy"}</button>
        <button type="button" className="modal__create" aria-busy={busy} onClick={() => { if (!busy) onUse(useRemote); }}>Set as gh default</button>
      </div>}
      <p>Setting it changes this clone’s Git config, the same line <code>gh repo set-default</code> writes. PwrGit changes it only when you click.</p>
    </div>}
    {gh !== null && gh.candidates.length > 1 && <>
      <p className="repository-setup__intro">GitHub repositories this clone has remotes for.</p>
      <div className="repository-setup__candidates">{gh.candidates.map((candidate) => {
        const chosen = candidate.repository === gh.repository && candidate.host === gh.host && gh.status !== "invalid";
        const remote = candidate.remotes[0];
        return <div key={`${candidate.host}/${candidate.repository}`} className={`repository-setup__candidate${chosen ? " is-chosen" : ""}`}><code>{candidate.repository}</code><span>{candidate.remotes.join(", ")}</span>{chosen ? <strong>{gh.status === "set" ? "gh default" : "gh guesses"}</strong> : remote !== undefined && <button type="button" className="modal__cancel" aria-busy={busy} onClick={() => { if (!busy) onUse(remote); }}>Use for gh</button>}</div>;
      })}</div>
    </>}
  </>;
}

export function RepositorySetupSheet({ repo, initialPage = "hooks", onClose, platform = currentPlatform() }: {
  repo: { id: string; name: string; path: string };
  initialPage?: RepositorySetupPage;
  onClose: () => void;
  /** Explicit only in deterministic platform component tests. */
  platform?: string;
}) {
  const modalRef = useModal<HTMLDivElement>({ onClose });
  const [page, setPage] = useState(initialPage);
  const [setup, setSetup] = useState<RepositorySetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [samplesOpen, setSamplesOpen] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
  const [selectedMapHook, setSelectedMapHook] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [excludeDraft, setExcludeDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [testPath, setTestPath] = useState("");
  const [testResult, setTestResult] = useState<SetupIgnoreTest | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [testBusy, setTestBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void dispatch("repo:setup", { repoId: repo.id }).then((result) => {
      if (!active) return;
      if (result.ok) {
        setSetup(result.value);
        setExcludeDraft(result.value.ignore.find((layer) => layer.destination === "exclude")?.content ?? "");
      } else setError(result.error.message);
    });
    return () => { active = false; };
  }, [repo.id]);

  const exclude = setup?.ignore.find((layer) => layer.destination === "exclude");
  const sampleCount = setup?.hooks.sampleCount ?? 0;
  const activeHooks = setup?.hooks.active ?? [];
  const shadowedHooks = setup?.hooks.shadowed ?? [];
  const lfsShadowed = setup?.hooks.lfsShadowed ?? false;
  const lfsPrePushShadowed = shadowedHooks.some((hook) => hook.name === "pre-push" && /git\s+lfs\s+pre-push/.test(hook.calls));
  const mappedHook = activeHooks.find((hook) => hook.name === selectedMapHook) ?? shadowedHooks.find((hook) => hook.name === selectedMapHook);
  const scope = `this clone · ${setup?.hooks.worktreeCount ?? 1} worktree${setup?.hooks.worktreeCount === 1 ? "" : "s"}`;
  const winner = useMemo(() => {
    if (testResult?.source === null || testResult?.source === undefined) return null;
    return setup?.ignore.find((layer) => layer.path === testResult.source || layer.displayPath === testResult.source || (layer.destination === "gitignore" && testResult.source === ".gitignore"))?.destination ?? null;
  }, [testResult, setup]);

  const [ghBusy, setGhBusy] = useState(false);
  /** The fork's remote, when the user said the fork moved on from its original. */
  const movedOnRemote = readMovedOnAnswer(repo.id) === "tracked" ? readMovedOnRemote(repo.id) : null;
  const pointGhAt = async (remote: string): Promise<void> => {
    setGhBusy(true);
    const result = await dispatch("repo:setGhDefault", { repoId: repo.id, remote });
    setGhBusy(false);
    if (!result.ok) { setError(result.error.message); return; }
    setSetup((current) => current === null ? current : { ...current, ghDefault: result.value });
    setError(null);
  };

  const saveExclude = async (): Promise<void> => {
    if (exclude === undefined || saving) return;
    setSaving(true);
    const result = await dispatch("repo:saveExclude", { repoId: repo.id, previous: exclude.content, content: excludeDraft });
    setSaving(false);
    if (!result.ok) { setError(result.error.message); return; }
    const refreshed = await dispatch("repo:setup", { repoId: repo.id });
    if (refreshed.ok) setSetup(refreshed.value);
    setEditing(false);
    setError(null);
  };

  const test = async (): Promise<void> => {
    if (testPath.trim() === "") return;
    setTestBusy(true);
    setTestError(null);
    const result = await dispatch("repo:testIgnorePath", { repoId: repo.id, path: testPath.trim() });
    setTestBusy(false);
    if (result.ok) setTestResult(result.value);
    else { setTestResult(null); setTestError(result.error.message); }
  };

  const openPath = async (path: string): Promise<void> => {
    const result = await dispatch("shell:openPath", { path });
    if (!result.ok) showErrorToast({ title: "Could not open file", message: result.error.message, subject: { repoId: repo.id } });
  };

  return (
    <div className="overlay-backdrop" onClick={onClose}>
      <div ref={modalRef} className="modal repository-setup" role="dialog" aria-modal="true" aria-label={`Repository setup for ${repo.name}`} tabIndex={-1} onClick={(event) => event.stopPropagation()}>
        <header className="repository-setup__header"><h2>Repository setup</h2><code title={repo.path}>{repo.name} · {repo.path}</code><button type="button" className="modal__cancel" onClick={onClose}>Done</button></header>
        <div className="repository-setup__grid">
          <nav className="repository-setup__nav" aria-label="Repository setup pages">
            <button type="button" className={page === "hooks" ? "is-selected" : ""} onClick={() => setPage("hooks")}>Hooks <span>{activeHooks.length}</span></button>
            <button type="button" className={page === "ignore" ? "is-selected" : ""} onClick={() => setPage("ignore")}>Ignore rules <span>{setup?.ignore.reduce((count, layer) => count + layer.lines.length, 0) ?? 0}</span></button>
            <button type="button" className={page === "gh" ? "is-selected" : ""} onClick={() => setPage("gh")}>GitHub CLI <span>{ghDefaultNotice(setup?.ghDefault ?? null, movedOnRemote) !== null ? "!" : ""}</span></button>
          </nav>
          <main className="repository-setup__body">
            {error !== null && <div className="modal__error" role="alert">{error}</div>}
            {setup === null && error === null && <p>Reading repository setup…</p>}
            {setup !== null && page === "hooks" && <>
              <div className="repository-setup__heading"><h3>Hooks</h3><span className="discovery-scope discovery-scope--exclude">{scope}</span></div>
              <p className="repository-setup__intro">Git runs these scripts at fixed points, including commits and pushes. The same hooks directory serves every worktree in this clone.</p>
              <div className="repository-setup__resolved"><span>Git reads hooks from</span><code title={setup.hooks.directory}>{setup.hooks.displayDirectory}</code><span>because</span><code>{setup.hooks.configuredPath === null ? "Git’s default hooks directory" : `core.hooksPath = ${setup.hooks.configuredPath}`}</code><small>{setup.hooks.origin ?? "Git default"}</small></div>
              {shadowedHooks.length > 0 && <div className="repository-setup__warning" role="status"><strong>{shadowedHooks.length} hook{shadowedHooks.length === 1 ? "" : "s"} in <code>.git/hooks</code> {shadowedHooks.length === 1 ? "is" : "are"} not running</strong><p><code>core.hooksPath</code> points elsewhere, so Git does not run them.{lfsPrePushShadowed ? <> The shadowed <code>pre-push</code> calls Git LFS, so LFS files may not upload when you push. Call <code>git lfs pre-push</code> from the active hook to restore it.</> : lfsShadowed ? <> One of these hooks calls Git LFS. Add that call to the active hooks directory to restore it.</> : null}</p></div>}
              <div className="repository-setup__hooks">
                {activeHooks.length === 0 && <p>No executable hooks in <code>{setup.hooks.displayDirectory}</code>.</p>}
                {activeHooks.map((hook) => <div className="repository-setup__hook" key={hook.path}><code>{hook.name}</code><span><code title={hook.path}>{hook.displayPath}</code><span> → </span><code title={hook.calls}>{hook.calls}</code>{hook.lastRun && <small>Last ran {new Date(hook.lastRun.at).toLocaleString()} · {(hook.lastRun.elapsedMs / 1000).toFixed(1)}s</small>}</span><strong className={hook.lastRun?.exitCode === 0 ? "is-ok" : ""}>{hook.lastRun ? hook.lastRun.exitCode === 0 ? "passed" : `exit ${hook.lastRun.exitCode}` : ""}</strong></div>)}
                {shadowedHooks.map((hook) => <div className="repository-setup__hook is-shadowed" key={hook.path}><code>{hook.name}</code><span><code title={hook.path}>{hook.displayPath}</code><span> → </span><code title={hook.calls}>{hook.calls}</code></span><strong>not run</strong></div>)}
              </div>
              {sampleCount > 0 && <div><button type="button" className="repository-setup__samples" onClick={() => setSamplesOpen(!samplesOpen)} aria-expanded={samplesOpen}><ChevronGlyph right={!samplesOpen} /><span>{sampleCount} <code>.sample</code> files · examples Git ships disabled</span></button>{samplesOpen && <p className="repository-setup__intro">Git never runs <code>.sample</code> files. They are templates you can inspect in the hooks directory.</p>}</div>}
              <div className="repository-setup__actions"><button type="button" className="modal__cancel" onClick={() => void openPath(setup.hooks.directory)}>Open hooks directory</button><button type="button" className="modal__cancel" onClick={() => void dispatch("shell:revealPath", { path: setup.hooks.directory })}>Reveal directory</button><button type="button" className="modal__cancel" onClick={() => setMapOpen(!mapOpen)} aria-expanded={mapOpen}>{mapOpen ? "Hide hook map" : "Hook map…"}</button>{setup.hooks.manager !== null && <span>Managed by {setup.hooks.manager}</span>}</div>
              {mapOpen && <div className="repository-setup__map"><p className="repository-setup__intro">The hooks Git can run at each operation. Lit hooks are active in this clone; warning hooks are shadowed.</p>{hookLanes.map((lane) => <div className="repository-setup__lane" key={lane.name}><strong>{lane.name}<small>{lane.action}</small></strong><div>{lane.hooks.map((name) => { const active = activeHooks.some((hook) => hook.name === name); const shadowed = shadowedHooks.some((hook) => hook.name === name); return <button type="button" key={name} className={`${active ? "is-active" : shadowed ? "is-shadowed" : ""}${selectedMapHook === name ? " is-selected" : ""}`} onClick={() => setSelectedMapHook(name)}>{name}</button>; })}</div></div>)}{selectedMapHook !== null && <div className="repository-setup__map-detail"><strong><code>{selectedMapHook}</code></strong>{mappedHook === undefined ? <span>No executable <code>{selectedMapHook}</code> hook in this clone.</span> : <span><code>{mappedHook.displayPath}</code> → <code>{mappedHook.calls}</code>{shadowedHooks.includes(mappedHook) ? " · shadowed, not run" : mappedHook.lastRun ? ` · last ran ${(mappedHook.lastRun.elapsedMs / 1000).toFixed(1)}s, exit ${mappedHook.lastRun.exitCode}` : " · active"}</span>}</div>}</div>}
            </>}
            {setup !== null && page === "gh" && <GhDefaultPage gh={setup.ghDefault} scope={scope} movedOnRemote={movedOnRemote} busy={ghBusy} onUse={(remote) => void pointGhAt(remote)} />}
            {setup !== null && page === "ignore" && <>
              <div className="repository-setup__heading"><h3>Ignore rules</h3></div>
              <p className="repository-setup__intro">Git checks these three places in precedence order. Within a file, later matches can override earlier ones. Rules hide untracked files only.</p>
              <div className="repository-setup__tester"><label htmlFor="repository-setup-test">Test a path</label><form onSubmit={(event) => { event.preventDefault(); void test(); }}><input id="repository-setup-test" value={testPath} onChange={(event) => { setTestPath(event.target.value); setTestResult(null); }} placeholder="build/debug.log" spellCheck={false}/><button type="submit" className="modal__cancel" disabled={testBusy || testPath.trim() === ""}><BusyLabel busy={testBusy} idle="Test" working="Testing…" /></button></form>{testError !== null && <p role="alert">{testError}</p>}{testResult !== null && <p role="status">{testResult.ignored ? "Ignored" : "Not ignored"}{testResult.pattern !== null && <> · <code>{testResult.source}:{testResult.line}</code> · <code>{testResult.pattern}</code></>}</p>}</div>
              {setup.ignore.map((layer, index) => <section key={layer.destination} className={`repository-setup__layer${winner === layer.destination ? " is-winning" : ""}`}>
                <header><span className="repository-setup__ordinal">{index + 1}</span><div><strong>{layerTitle(layer.destination, platform)}</strong><code title={layer.path}>{layer.displayPath}</code></div><span className={`discovery-scope discovery-scope--${layer.destination}`}>{layer.scope}</span>{layer.destination === "exclude" ? <button type="button" onClick={() => { setEditing(!editing); setExcludeDraft(layer.content); }}>{editing ? "Cancel" : "Edit inline"}</button> : <button type="button" onClick={() => void openPath(layer.path)}>{layer.destination === "gitignore" ? "Open in editor" : "Open file"}</button>}</header>
                {layer.destination === "exclude" && editing ? <div className="repository-setup__editor"><textarea aria-label="Edit .git/info/exclude" value={excludeDraft} onChange={(event) => setExcludeDraft(event.target.value)} spellCheck={false}/><button type="button" className="modal__create" onClick={() => void saveExclude()} disabled={saving || excludeDraft === layer.content}><BusyLabel busy={saving} idle="Save rules" working="Saving…" /></button></div> : <div className="repository-setup__lines">{layer.lines.length === 0 ? <span>No rules yet</span> : layer.lines.map((line) => <div key={line.number} className={winner === layer.destination && testResult?.line === line.number ? "is-winning" : ""}><span>{line.number}</span><code>{line.text}</code></div>)}</div>}
              </section>)}
            </>}
          </main>
        </div>
      </div>
    </div>
  );
}
