import {
  memo,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from "react";
import type { ChangeSet, FileChange, HookRun, IgnoredSummary, PwrGitError, Worktree } from "@pwrgit/shared";
import { copyText } from "../../lib/copyText";
import { fileStatusChipProps } from "../../lib/fileStatus";
import { thisMachineNoun } from "../../lib/platform";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { samePayload } from "../../lib/samePayload";
import { showErrorToast } from "../../lib/toast";
import { ContextMenu } from "../shell/ContextMenu";
import { confirmDialog, notifyDialog } from "../shell/dialogs";
import { SubmodulePanel } from "./SubmodulePanel";
import { DiscoveryExplainPopover } from "./DiscoveryExplainPopover";
import { IgnoreDialog } from "./IgnoreDialog";
import { CommitIdentityFooter } from "../identity/CommitIdentityFooter";
import { useCommitIdentity } from "../identity/useCommitIdentity";
import {
  hoverTooltip,
  pinnableTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import {
  canIgnore,
  changesRowMenuItems,
  ignorePathFor,
  targetIsStaged,
  targetPaths,
  type ChangesRowTarget
} from "./changes-row-menu";
import { fileLabel, type FileTreeFolder } from "../file-tree/file-tree";
import { TreeFileDir, TreeFolderRow, treeDepthStyle } from "../file-tree/TreeFolderRow";
import { useFileTree, type FileTreeView } from "../file-tree/useFileTree";

function PlusIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12h14" />
      <path d="M12 5v14" />
    </svg>
  );
}

function MinusIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12h14" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14" />
    </svg>
  );
}

export async function confirmAndDiscardAllChanges(
  worktreeId: string,
  changes: ChangeSet | null
): Promise<void> {
  const paths = [
    ...new Set(
      [...(changes?.staged ?? []), ...(changes?.unstaged ?? [])].map(
        (file) => file.path
      )
    )
  ];
  if (paths.length === 0) return;
  // `git clean` does not stop at the render cap, so neither can the warning:
  // count what is really there, not what fitted in the list.
  const shown = paths.length;
  const total =
    changes?.truncated === undefined
      ? shown
      : Math.max(shown, changes.truncated.staged, changes.truncated.unstaged);
  const yes = await confirmDialog({
    title: "Discard all changes?",
    message: `Discard all uncommitted changes across ${total} file${total === 1 ? "" : "s"}? This can't be undone.`,
    confirmLabel: "Discard all",
    danger: true
  });
  if (!yes) return;
  await dispatch("changes:discardAll", { worktreeId });
}

/**
 * Title for a refused `changes:commit`. Git says nothing of its own when a
 * pre-commit or commit-msg hook exits non-zero — stderr is whatever the hook
 * printed — so "hook" here is a best guess from that output (plain hooks,
 * husky, lefthook), not a code main can hand over.
 */
export function commitFailureTitle(error: PwrGitError): string {
  if (error.code === "nothing_to_commit") return "Nothing to commit";
  return /hook|husky/i.test(error.message)
    ? "A Git hook refused the commit"
    : "Commit failed";
}

const countFormat = new Intl.NumberFormat();

/**
 * Shown when the list was capped. Past a thousand changed files the useful
 * answer is a .gitignore rule rather than a longer list, so the notice leads
 * with the folder responsible, when one is.
 */
function TruncationNotice({
  shown,
  total,
  largestUntrackedFolder
}: {
  /** How many this section actually rendered — read from the list itself, not
   *  from the cap, so the two can never drift apart. */
  shown: number;
  total: number;
  largestUntrackedFolder: { dir: string; count: number } | null;
}) {
  return (
    <div className="changes-truncated" role="status">
      <div className="changes-truncated__head">
        Showing {countFormat.format(shown)} of {countFormat.format(total)}{" "}
        files
      </div>
      {largestUntrackedFolder !== null && (
        <div className="changes-truncated__body">
          <code>{largestUntrackedFolder.dir}/</code> holds{" "}
          {countFormat.format(largestUntrackedFolder.count)} new files. If it is
          build output, add it to <code>.gitignore</code>.
        </div>
      )}
    </div>
  );
}

/** Stable for the life of the tab, so a row redraws when its own file or mark
 *  changes and not on every keystroke of the commit message beside it. */
type RowActions = {
  toggle: (staged: boolean, paths: string[]) => void;
  open: (path: string, staged: boolean) => void;
  discard: (target: ChangesRowTarget) => void;
  menu: (event: ReactMouseEvent, target: ChangesRowTarget) => void;
};

const FileRow = memo(function FileRow({
  file,
  label,
  split,
  depth,
  tree,
  staged,
  actions,
  selected
}: {
  file: FileChange;
  /** Text to show: the last path segment. The full path is in the tooltip. */
  label: string;
  /** The same path is listed in the other section too: this file is partly
   *  staged. Without a marker the two rows are indistinguishable from two
   *  unrelated files that happen to share a name. */
  split: boolean;
  depth: number;
  /** The section has folders, so file rows sit in the tree's columns. */
  tree: boolean;
  /** This row is what the main pane is currently showing. */
  selected: boolean;
  /** The section the row is drawn in. */
  staged: boolean;
  actions: RowActions;
}) {
  const tip = useViewportTooltip();
  return (
    <div
      className={`file-row is-clickable${file.staged ? " is-staged" : ""}${split ? " is-split" : ""}${tree ? " tree-file" : ""}${selected ? " is-selected" : ""}`}
      style={tree ? treeDepthStyle(depth) : undefined}
      {...(selected ? { "aria-current": "true" as const } : {})}
      onClick={() => actions.open(file.path, staged)}
      onContextMenu={(event) => actions.menu(event, { kind: "file", file })}
    >
      <span {...fileStatusChipProps(file.status)}>{file.status}</span>
      <TreeFileDir path={file.path} />
      <span className="file-path" {...hoverTooltip(tip, file.path)}>
        {label}
      </span>
      {split && (
        <span
          className="file-split"
          {...hoverTooltip(
            tip,
            `Also has ${file.staged ? "unstaged" : "staged"} changes`
          )}
        >
          partial
        </span>
      )}
      <span className="file-row__actions">
        <button
          className="file-action file-action--discard"
          onClick={(e) => {
            e.stopPropagation();
            actions.discard({ kind: "file", file });
          }}
          {...hoverTooltip(tip, "Discard changes")}
          aria-label={`Discard changes to ${file.path}`}
        >
          <TrashIcon />
        </button>
        <button
          className={`file-action file-action--${file.staged ? "unstage" : "stage"}`}
          onClick={(e) => {
            e.stopPropagation();
            actions.toggle(staged, [file.path]);
          }}
          {...hoverTooltip(tip, file.staged ? "Unstage" : "Stage")}
          aria-label={`${file.staged ? "Unstage" : "Stage"} ${file.path}`}
        >
          {file.staged ? <MinusIcon /> : <PlusIcon />}
        </button>
      </span>
      {tip.tooltipNode}
    </div>
  );
});

/** A Changes folder row: the shared tree row plus Stage/Unstage and Discard
 *  for every file beneath it. */
const FolderRow = memo(function FolderRow({
  folder,
  depth,
  open,
  staged,
  onToggleOpen,
  actions
}: {
  folder: FileTreeFolder<FileChange>;
  depth: number;
  open: boolean;
  /** The folder sits in the staged section, so its verb is "unstage". */
  staged: boolean;
  onToggleOpen: (folder: FileTreeFolder<FileChange>, open: boolean) => void;
  actions: RowActions;
}) {
  const { dir } = folder;
  const count = folder.all.length;
  const target: ChangesRowTarget = { kind: "folder", dir, files: folder.all };
  const verb = staged ? "Unstage" : "Stage";
  // A one-file folder is an ordinary tree row, so the count can be 1.
  const scope = count === 1 ? "the file" : `all ${count} files`;
  return (
    <TreeFolderRow
      dir={dir}
      label={folder.label}
      depth={depth}
      count={count}
      open={open}
      onToggleOpen={() => onToggleOpen(folder, open)}
      onContextMenu={(event) => actions.menu(event, target)}
      actions={(tip) => (
        <>
          <button
            className="file-action file-action--discard"
            onClick={(e) => {
              e.stopPropagation();
              actions.discard(target);
            }}
            {...hoverTooltip(tip, `Discard ${scope} in this folder`)}
            aria-label={`Discard ${scope} in ${dir}`}
          >
            <TrashIcon />
          </button>
          <button
            className={`file-action file-action--${staged ? "unstage" : "stage"}`}
            onClick={(e) => {
              e.stopPropagation();
              // Every file beneath it by name, not the directory: past the
              // render cap, `git add -- dir` would also sweep in files this
              // list never showed.
              actions.toggle(staged, folder.all.map((file) => file.path));
            }}
            {...hoverTooltip(tip, `${verb} ${scope} in this folder`)}
            aria-label={`${verb} ${scope} in ${dir}`}
          >
            {staged ? <MinusIcon /> : <PlusIcon />}
          </button>
        </>
      )}
    />
  );
});

export function ChangesTab({
  worktree,
  activeEmail,
  onOpenDiff,
  onOpenFileInsight,
  activeFile
}: {
  worktree: Worktree | null;
  activeEmail: string;
  /** The file the main pane is showing, so this list can mark it. */
  activeFile: { path: string; staged: boolean | null } | null;
  onOpenDiff: (path: string, staged: boolean) => void;
  onOpenFileInsight: (
    path: string,
    tab: "history" | "blame",
    staged?: boolean
  ) => void;
}) {
  const tip = useViewportTooltip();
  const explainTip = useViewportTooltip("viewport-tooltip discovery-explain-popover", { interactive: true, label: "Git discovery" });
  const [changes, setChanges] = useState<ChangeSet | null>(null);
  const changesRef = useRef(changes);
  changesRef.current = changes;
  const [ignored, setIgnored] = useState<IgnoredSummary | null>(null);
  const ignoredRef = useRef(ignored);
  ignoredRef.current = ignored;
  const [ignoreTarget, setIgnoreTarget] = useState<{ path: string; directory: boolean } | null>(null);
  const [commitOutcome, setCommitOutcome] = useState<{ hooks: HookRun[] } | { error: PwrGitError; amend: boolean } | null>(null);
  const [message, setMessage] = useState("");
  // By worktree: a commit runs its hooks for as long as they take, and the
  // reader may have moved to another worktree by the time it answers.
  const [committingIn, setCommittingIn] = useState<ReadonlySet<string>>(new Set());
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    target: ChangesRowTarget;
  } | null>(null);

  const openInsight = (
    target: ChangesRowTarget,
    tab: "history" | "blame"
  ): void => {
    if (target.kind !== "file") return;
    // The row's side of the index rides along, so a partially staged file
    // marks ONE row — the one the menu was opened on — not both.
    onOpenFileInsight(target.file.path, tab, target.file.staged);
  };
  const [hasSubmoduleConcern, setHasSubmoduleConcern] = useState(false);
  const [listState, setListState] = useState<"loading" | "ready" | "failed">("loading");
  const wtId = worktree?.id ?? null;
  const committing = wtId !== null && committingIn.has(wtId);
  // The worktree whose tab is on screen; none once the tab itself is closed.
  const shownWorktree = useRef(wtId);
  useLayoutEffect(() => {
    shownWorktree.current = wtId;
    return () => { shownWorktree.current = null; };
  }, [wtId]);
  const identity = useCommitIdentity(wtId, worktree?.head ?? null);
  // Git would refuse: the one identity state that disables Commit and Amend.
  const identityBlocked = identity.inspection !== null && !identity.inspection.pwrgit.ok;
  const [amendHover, setAmendHover] = useState(false);

  const receiveSubmoduleConcern = useCallback(
    (hasConcern: boolean) => setHasSubmoduleConcern(hasConcern),
    []
  );

  useEffect(() => {
    setMessage("");
    setMenu(null);
    setIgnoreTarget(null);
    setCommitOutcome(null);
    ignoredRef.current = null;
    setIgnored(null);
    setHasSubmoduleConcern(false);
    setListState("loading");
    if (wtId === null) {
      changesRef.current = null;
      setChanges(null);
      return;
    }
    let active = true;
    // One read at a time, and one more if anything moved meanwhile. Each read
    // is Git work queued for this worktree, ahead of the next Stage or Commit;
    // a burst of events must not queue one each. Showing every answer also
    // keeps the list moving while events outpace the reads.
    let reading = false;
    let moved = false;
    const load = (): void => {
      if (reading) {
        moved = true;
        return;
      }
      reading = true;
      moved = false;
      const list = dispatch("changes:list", { worktreeId: wtId }).then((r) => {
        if (!active) return;
        // A refusal (the checkout is gone) must not leave the previous
        // selection's files on screen under this worktree's name.
        const next = r.ok ? r.value : null;
        setListState(r.ok ? "ready" : "failed");
        if (samePayload(changesRef.current, next)) return;
        changesRef.current = next;
        setChanges(next);
      });
      const summary = dispatch("changes:ignoredSummary", { worktreeId: wtId }).then((r) => {
        if (!active) return;
        const next = r.ok ? r.value : null;
        if (samePayload(ignoredRef.current, next)) return;
        ignoredRef.current = next;
        setIgnored(next);
      });
      void Promise.allSettled([list, summary]).then(() => {
        reading = false;
        if (active && moved) load();
      });
    };
    load();
    // Both events matter: `worktree:changed` covers work done outside PwrGit,
    // `changes:changed` covers our own index moves (which leave the coarse
    // worktree state identical, so the first event never fires for them).
    const offWorktree = subscribe("worktree:changed", (p) => {
      if (p.worktreeId === wtId) load();
    });
    const offChanges = subscribe("changes:changed", (p) => {
      if (p.worktreeId === wtId) load();
    });
    return () => {
      active = false;
      offWorktree();
      offChanges();
    };
  }, [wtId]);

  // Which side of the index the active file means. Openers that know their
  // side say so; for those that don't (the palette, a commit-scoped view that
  // fell back), resolve against the sections — unstaged wins when the path is
  // in both, since a workingTree-context view shows working-tree content. One
  // row marks either way; `staged: null` used to match both.
  const effectiveActiveStaged: boolean | null =
    activeFile === null
      ? null
      : activeFile.staged !== null
        ? activeFile.staged
        : changes === null
          ? null
          : !changes.unstaged.some((file) => file.path === activeFile.path);

  // One tree per section, each with its own folds: the same folder can hold
  // both staged and unstaged files. Opening a file from elsewhere (⌘K,
  // history) unfolds the folders above its row in the section that marks it.
  const activePath = activeFile?.path ?? null;
  const stagedTree = useFileTree(
    changes?.staged ?? null,
    `${wtId ?? ""}:staged`,
    effectiveActiveStaged === true ? activePath : null
  );
  const unstagedTree = useFileTree(
    changes?.unstaged ?? null,
    `${wtId ?? ""}:unstaged`,
    effectiveActiveStaged === false ? activePath : null
  );

  /**
   * Which of the paths about to be staged are conflicted. "." means "stage
   * everything", and a directory row carries its subtree, so match by prefix
   * rather than equality.
   */
  const conflictedTargets = (paths: string[]): string[] =>
    (changes?.unstaged ?? [])
      .filter((file) => file.status === "U")
      .map((file) => file.path)
      .filter((path) =>
        paths.some(
          (target) =>
            target === "." || path === target || path.startsWith(`${target}/`)
        )
      );

  const run = (
    command: "changes:stage" | "changes:unstage",
    paths: string[]
  ): void => {
    if (wtId === null) return;
    setCommitOutcome(null);
    void (async () => {
      // Staging a file that still has conflict markers is the classic way to
      // commit `<<<<<<<` into history. Warn, but do not refuse: a file can
      // legitimately contain marker-shaped lines.
      if (command === "changes:stage") {
        const targets = conflictedTargets(paths);
        if (targets.length > 0) {
          const scan = await dispatch("operation:markerScan", {
            worktreeId: wtId,
            paths: targets
          });
          if (scan.ok && scan.value.length > 0) {
            const shown = scan.value.slice(0, 5).join("\n");
            const rest =
              scan.value.length > 5
                ? `\n…and ${scan.value.length - 5} more`
                : "";
            const proceed = await confirmDialog({
              title: "Still has conflict markers",
              message: `${scan.value.length === 1 ? "A file you are staging still contains" : `${scan.value.length} files you are staging still contain`} conflict markers:\n\n${shown}${rest}`,
              confirmLabel: "Stage anyway",
              danger: true
            });
            if (!proceed) return;
          }
        }
      }
      const r = await dispatch(command, { worktreeId: wtId, paths });
      if (r.ok) return;
      showErrorToast({
        title: command === "changes:stage" ? "Stage failed" : "Unstage failed",
        message: r.error.message,
        detail: `${command} ${paths.join(", ")}`,
        subject: { worktreeId: wtId }
      });
    })();
  };

  const commit = (amend: boolean, noVerify = false): void => {
    if (wtId === null || message.trim() === "" || committing) return;
    setCommittingIn((running) => new Set(running).add(wtId));
    // A rejected dispatch must not leave Commit and Amend disabled for good.
    void dispatch("changes:commit", { worktreeId: wtId, message, amend, noVerify }).finally(() => {
      setCommittingIn((running) => new Set([...running].filter((id) => id !== wtId)));
    }).then((r) => {
      // The answer belongs to the worktree it was made in: another one's
      // message, receipt and identity are not its to change.
      const shown = shownWorktree.current === wtId;
      if (shown) {
        // Either way: a commit adds to "recent commits", and a refusal may mean
        // the identity changed under the footer since it last resolved.
        identity.refresh();
        // Words typed since are for the next commit.
        if (r.ok) setMessage((current) => (current === message ? "" : current));
        setCommitOutcome(r.ok ? { hooks: r.value.hooks } : { error: r.error, amend });
      }
      if (r.ok || (shown && r.error.hook !== undefined)) return;
      showErrorToast({ title: commitFailureTitle(r.error), message: r.error.message, detail: `changes:commit${amend ? " --amend" : ""}`, subject: { worktreeId: wtId } });
    });
  };

  const commitWithoutHooks = async (amend: boolean): Promise<void> => {
    const yes = await confirmDialog({
      title: "Commit without hooks?",
      message: "Skips the pre-commit and commit-msg hooks. CI may still run the same checks.",
      confirmLabel: "Commit without hooks",
      danger: true
    });
    if (yes) commit(amend, true);
  };

  /** Discard one row's worth of work — a file, or a whole folder group. */
  const discardTarget = async (target: ChangesRowTarget): Promise<void> => {
    if (wtId === null) return;
    setCommitOutcome(null);
    const paths = targetPaths(target);
    if (paths.length === 0) return;
    const yes = await confirmDialog({
      title: "Discard changes?",
      message:
        target.kind === "file"
          ? `Discard your changes to ${target.file.path}? This can't be undone.`
          : `Discard your changes to all ${paths.length} file${paths.length === 1 ? "" : "s"} in ${target.dir}/? This can't be undone.`,
      confirmLabel: "Discard",
      danger: true
    });
    if (!yes) return;
    void dispatch("changes:discard", { worktreeId: wtId, paths }).then((r) => {
      if (r.ok) return;
      showErrorToast({
        title: "Discard failed",
        message: r.error.message,
        detail: paths.join(", "),
        subject: { worktreeId: wtId }
      });
    });
  };

  /** Open the pattern and destination decision for an untracked row. */
  const openIgnore = (target: ChangesRowTarget): void => {
    if (wtId === null || !canIgnore(target)) return;
    setCommitOutcome(null);
    setIgnoreTarget(ignorePathFor(target));
  };

  // Replaced after every commit, read when a row is pressed.
  const handlers = useRef<RowActions | null>(null);
  useEffect(() => {
    handlers.current = {
      toggle: (staged, paths) => run(staged ? "changes:unstage" : "changes:stage", paths),
      open: onOpenDiff,
      discard: (target) => void discardTarget(target),
      menu: (event, target) => {
        event.preventDefault();
        event.stopPropagation();
        setMenu({ x: event.clientX, y: event.clientY, target });
      }
    };
  });
  const [rowActions] = useState<RowActions>(() => ({
    toggle: (staged, paths) => handlers.current?.toggle(staged, paths),
    open: (path, staged) => handlers.current?.open(path, staged),
    discard: (target) => handlers.current?.discard(target),
    menu: (event, target) => handlers.current?.menu(event, target)
  }));

  const discardAll = async (): Promise<void> => {
    if (wtId === null) return;
    await confirmAndDiscardAllChanges(wtId, changes);
  };

  const staged = changes?.staged ?? [];
  const unstaged = changes?.unstaged ?? [];
  // The section headers count what git found, not what survived the cap — a
  // header reading "1,000" beside a notice reading "of 20,000" is just noise.
  const truncated = changes?.truncated;
  const stagedTotal = truncated?.staged ?? staged.length;
  const unstagedTotal = truncated?.unstaged ?? unstaged.length;
  const hasChanges = staged.length > 0 || unstaged.length > 0;
  const canCommit = message.trim() !== "" && staged.length > 0 && !identityBlocked;
  const amendDisabled = message.trim() === "" || committing || identityBlocked;
  const ignoredFooter = ignored !== null && ignored.count > 0 ? (
    <div className="discovery-ignored-footer">
      <span>{ignored.count} untracked file{ignored.count === 1 ? "" : "s"} hidden by ignore rules</span>
      <button {...pinnableTooltip(explainTip, <DiscoveryExplainPopover
        title="Hidden by ignore rules"
        sentence="These rules are yours, not in the team's .gitignore."
        where={<div className="discovery-explain__rules">{ignored.rules.map((rule) => <div key={`${rule.source}:${rule.line}:${rule.pattern}`}><code>{rule.source}:{rule.line}</code><code>{rule.pattern}</code><span>{rule.count} file{rule.count === 1 ? "" : "s"}</span></div>)}</div>}
        scope={[...new Set(ignored.rules.map((rule) => rule.destination === "exclude" ? `this clone · ${ignored.worktreeCount} worktree${ignored.worktreeCount === 1 ? "" : "s"}` : `this ${thisMachineNoun()}`))]}
        command="git check-ignore -v --stdin"
        actions={[{ label: "Copy rule details", onClick: () => void copyText(ignored.rules.map((rule) => `${rule.source}:${rule.line} ${rule.pattern} (${rule.count})`).join("\n")) }]}
        manual={{ label: "gitignore(5)", onClick: () => void dispatch("shell:openExternal", { url: "https://git-scm.com/docs/gitignore" }) }}
      />)}>Why?</button>
    </div>
  ) : null;
  const hookReceipts = commitOutcome !== null && "hooks" in commitOutcome && commitOutcome.hooks.length > 0 ? (
    <div className="discovery-commit-receipts" aria-label="Hooks run by the commit">
      {commitOutcome.hooks.map((hook, index) => (
        <button key={`${hook.name}:${index}`} className="discovery-receipt" {...pinnableTooltip(explainTip, <DiscoveryExplainPopover
          title={`${hook.name} ${hook.exitCode === 0 ? "passed" : "finished"}`}
          sentence={`Exited ${hook.exitCode} in ${(hook.elapsedMs / 1000).toFixed(1)} s.`}
          where={<code>{hook.path}</code>}
          scope={/(^|[\\/])\.git[\\/]hooks[\\/]/.test(hook.path) ? `this clone · ${ignored?.worktreeCount ?? 1} worktree${(ignored?.worktreeCount ?? 1) === 1 ? "" : "s"}` : "committed · team"}
          command="git commit"
          actions={[{ label: "Copy hook path", onClick: () => void copyText(hook.path) }]}
          manual={{ label: "githooks(5)", onClick: () => void dispatch("shell:openExternal", { url: "https://git-scm.com/docs/githooks" }) }}
        />)}><span className="discovery-receipt__dot" />{hook.name} <i>{(hook.elapsedMs / 1000).toFixed(1)} s</i></button>
      ))}
    </div>
  ) : null;

  // Nothing is known yet: an empty pane, not "clean", which the list would then
  // contradict a moment later.
  if (wtId !== null && listState === "loading") {
    return (
      <div className="changes-pane" aria-busy="true">
        {explainTip.tooltipNode}
      </div>
    );
  }

  if (!hasChanges) {
    if (wtId !== null && listState === "failed") {
      return (
        <div className="changes-pane">
          <div className="rail-empty">Couldn't read changes</div>
          {explainTip.tooltipNode}
        </div>
      );
    }
    return (
      <div className="changes-pane">
        <div className="changes-list">
          <div className="changes-clean">
            <div className="changes-clean__icon">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--status-ok)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m20 6-11 11-5-5" />
              </svg>
            </div>
            <div className="changes-clean__title">
              {hasSubmoduleConcern
                ? "No changes outside submodules"
                : "No changes"}
            </div>
          </div>
          {wtId !== null && (
            <SubmodulePanel
              worktreeId={wtId}
              onConcernChange={receiveSubmoduleConcern}
            />
          )}
          {hookReceipts}
          {ignoredFooter}
        </div>
        {explainTip.tooltipNode}
      </div>
    );
  }

  // Paths git reports on both sides of the index. Partial staging makes this
  // ordinary, and until now it painted as the same filename twice with
  // nothing to connect the two rows.
  const unstagedPaths = new Set(unstaged.map((file) => file.path));
  const splitPaths = new Set(
    staged.map((file) => file.path).filter((path) => unstagedPaths.has(path))
  );
  const renderEntries = (
    view: FileTreeView<FileChange>,
    keyPrefix: string,
    stagedSection: boolean
  ): ReactNode[] =>
    view.rows.map((row) =>
      row.kind === "file" ? (
        <FileRow
          key={`${keyPrefix}-f-${row.file.path}`}
          file={row.file}
          label={fileLabel(row.file.path)}
          split={splitPaths.has(row.file.path)}
          depth={row.depth}
          tree={view.nested}
          staged={stagedSection}
          actions={rowActions}
          selected={
            activeFile !== null &&
            activeFile.path === row.file.path &&
            effectiveActiveStaged === row.file.staged
          }
        />
      ) : (
        <FolderRow
          key={`${keyPrefix}-d-${row.folder.dir}`}
          folder={row.folder}
          depth={row.depth}
          open={row.open}
          staged={stagedSection}
          onToggleOpen={view.toggle}
          actions={rowActions}
        />
      )
    );

  return (
    <div className="changes-pane">
      <div className="changes-wip">
        <span className="changes-wip__dot" />
        Uncommitted changes
        <span style={{ flex: 1 }} />
        <button
          className="changes-wip__discard"
          onClick={() => void discardAll()}
        >
          Discard all
        </button>
      </div>
      <div className="changes-list">
        {staged.length > 0 && (
          <>
            <div className="changes-section">
              <span className="changes-section__label">
                Staged · {countFormat.format(stagedTotal)}
              </span>
              <button
                className="changes-section__action"
                onClick={() => run("changes:unstage", ["."])}
              >
                Unstage all
              </button>
            </div>
            {renderEntries(stagedTree, "s", true)}
            {stagedTotal > staged.length && (
              <TruncationNotice
                shown={staged.length}
                total={stagedTotal}
                largestUntrackedFolder={null}
              />
            )}
          </>
        )}
        {unstaged.length > 0 && (
          <>
            <div className="changes-section">
              <span className="changes-section__label">
                Unstaged · {countFormat.format(unstagedTotal)}
              </span>
              <button
                className="changes-section__action"
                onClick={() => run("changes:stage", ["."])}
              >
                Stage all
              </button>
            </div>
            {renderEntries(unstagedTree, "u", false)}
            {unstagedTotal > unstaged.length && (
              <TruncationNotice
                shown={unstaged.length}
                total={unstagedTotal}
                largestUntrackedFolder={
                  truncated?.largestUntrackedFolder ?? null
                }
              />
            )}
          </>
        )}
        {wtId !== null && (
          <SubmodulePanel
            worktreeId={wtId}
            onConcernChange={receiveSubmoduleConcern}
          />
        )}
        {ignoredFooter}
      </div>

      {menu !== null && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label="File actions"
          onClose={() => setMenu(null)}
          items={changesRowMenuItems(menu.target, {
            onToggle: () =>
              run(
                targetIsStaged(menu.target)
                  ? "changes:unstage"
                  : "changes:stage",
                targetPaths(menu.target)
              ),
            onDiscard: () => void discardTarget(menu.target),
            onIgnore: () => openIgnore(menu.target),
            onCopyPath: () => void copyText(targetPaths(menu.target).join("\n")),
            onHistory: () => openInsight(menu.target, "history"),
            onBlame: () => openInsight(menu.target, "blame")
          })}
        />
      )}

      <div className="commit-box">
        <div className="commit-message">
          <textarea
            ref={messageRef}
            className="commit-input"
            value={message}
            onChange={(e) => { setCommitOutcome(null); setMessage(e.target.value); }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && canCommit) {
                e.preventDefault();
                commit(false);
              }
            }}
            placeholder="Summary"
            aria-label="Commit message"
            rows={1}
          />
        </div>
        <div className="commit-actions">
          <button
            className="commit-btn"
            disabled={!canCommit || committing}
            onClick={() => commit(false)}
          >
            Commit{" "}
            {stagedTotal > 0
              ? `${countFormat.format(stagedTotal)} file${stagedTotal === 1 ? "" : "s"}`
              : ""}
          </button>
          <button
            className="amend-btn"
            disabled={amendDisabled}
            onClick={() => commit(true)}
            onMouseEnter={() => setAmendHover(true)}
            onMouseLeave={() => setAmendHover(false)}
            onFocus={() => setAmendHover(true)}
            onBlur={() => setAmendHover(false)}
          >
            Amend
          </button>
        </div>
        {hookReceipts}
        {commitOutcome !== null && "error" in commitOutcome && commitOutcome.error.hook !== undefined && (
          <div className="discovery-hook-failure" role="alert">
            <div className="discovery-hook-failure__title"><strong>{commitOutcome.error.hook.name} refused the commit</strong><code>exit {commitOutcome.error.hook.exitCode} · {(commitOutcome.error.hook.elapsedMs / 1000).toFixed(1)} s</code></div>
            <p>Nothing was committed.</p>
            <pre>{commitOutcome.error.hook.path}{"\n"}{(commitOutcome.error.detail ?? commitOutcome.error.message).split("\n").slice(-8).join("\n")}</pre>
            <div className="discovery-hook-failure__actions">
              <button className="commit-btn" disabled={committing} onClick={() => commit(commitOutcome.amend)}>Retry commit</button>
              <button onClick={() => void notifyDialog({ title: "Full Git output", message: commitOutcome.error.detail ?? commitOutcome.error.message })}>Full output</button>
              <button className="discovery-hook-failure__skip" onClick={() => void commitWithoutHooks(commitOutcome.amend)}>Commit without hooks…</button>
            </div>
          </div>
        )}
        <CommitIdentityFooter
          inspection={identity.inspection?.worktreeId === wtId ? identity.inspection : null}
          fallbackEmail={activeEmail}
          // A disabled button never sees mouseleave, so the preview keys off both.
          amendHover={amendHover && !amendDisabled}
        />
      </div>
      {ignoreTarget !== null && wtId !== null && <IgnoreDialog worktreeId={wtId} path={ignoreTarget.path} directory={ignoreTarget.directory} onClose={() => setIgnoreTarget(null)} />}
      {tip.tooltipNode}
      {explainTip.tooltipNode}
    </div>
  );
}
