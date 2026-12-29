import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import {
  SUGGESTED_ROOTS,
  forgeProduct,
  type GitIdentityRead,
  type NewRootChoice,
  type Profile,
  type Repo,
  type SuggestedRoot
} from "@pwrgit/shared";
import { CloseButton } from "../../lib/CloseButton";
import { dispatch } from "../../lib/pwrgit";
import { useModal } from "../../lib/useModal";
import { forgeProductState } from "../settings/ForgeProductSection";
import { useForgeStatuses } from "../settings/useForgeStatuses";
import {
  hoverTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import {
  RAIL_LABELS,
  nextStep,
  previousStep,
  railIndexForStep,
  railLabel,
  type RepoChoice,
  type WizardStep
} from "./steps";
import { ForgesStep } from "./ForgesStep";
import { CloseGlyph } from "../../lib/CloseGlyph";
import { CheckGlyph } from "../../lib/CheckGlyph";
import { CloneGlyph } from "../../lib/CloneGlyph";
import { InfoGlyph } from "../../lib/InfoGlyph";
import { countInFolders, currentPlatform, pathLeaf } from "../../lib/platform";
import { WarningGlyph } from "../../lib/WarningGlyph";
import { RepoSearchView, addFoldersLabel, useRepoSearch } from "./RepoSearch";
import { NewRootPicker, tildeFor, useSuggestedRoots } from "./NewRootPicker";
import { useFolderSaves, withFolders } from "./useFolderSaves";

export type OnboardingWizardProps = {
  profile: Profile;
  /** The scan's result, for the Done screen. Only what a scan knows is drawn. */
  repos: Repo[];
  /** Help-menu replay: show the wizard without persisting completion. */
  isReplay: boolean;
  /** Where to open: Welcome, or the first step "Finish setup" named. */
  initialStep?: WizardStep;
  pickDirectories: () => Promise<string[]>;
  /** Null once saved and scanned, else why main refused the list. */
  onSetRoots: (profileId: string, roots: string[]) => Promise<string | null>;
  /** Null once saved, else why it was not. */
  onSetIdentity: (
    profileId: string,
    identity: { authorName: string; email: string }
  ) => Promise<string | null>;
  /** Clear the overlay. `persistCompleted` is false only for a replay. */
  onDismiss: (persistCompleted: boolean) => void;
  /** Done with no repositories: close and open the clone dialog (card 3c). */
  onOpenClone?: () => void;
};

export function OnboardingWizard(props: OnboardingWizardProps) {
  const { profile, repos, isReplay, onDismiss, onSetRoots, onSetIdentity, pickDirectories } = props;
  const [step, setStep] = useState<WizardStep>(props.initialStep ?? "welcome");
  // Counts the moves, so work that finishes late can tell the reader has left
  // the step that started it.
  const visit = useRef(0);
  const goTo = useCallback((next: WizardStep) => {
    visit.current += 1;
    setStep(next);
  }, []);
  const closed = useRef(false);
  const [choice, setChoice] = useState<RepoChoice>("find");
  const [identity, setIdentity] = useState<GitIdentityRead | null>(null);
  const [authorName, setAuthorName] = useState(profile.authorName ?? "");
  const [email, setEmail] = useState(profile.email);
  /** Fields the reader has typed in: theirs, even when left blank. */
  const typed = useRef({ name: false, email: false });
  const folders = useFolderSaves(
    profile.roots,
    useCallback((next) => onSetRoots(profile.id, next), [onSetRoots, profile.id])
  );
  const { roots, scanning, save: saveFolders, create: createFolder } = folders;
  /** The step whose button is waiting on main. */
  const [busy, setBusy] = useState<WizardStep | null>(null);
  const [finishError, setFinishError] = useState<string | null>(null);
  const [homeChoice, setHomeChoice] = useState<NewRootChoice>({
    kind: "suggested",
    name: SUGGESTED_ROOTS[0]
  });
  const [homeError, setHomeError] = useState<string | null>(null);
  const forges = useForgeStatuses();
  const search = useRepoSearch(profile.id);
  const suggested = useSuggestedRoots();
  const tilde = useMemo(() => tildeFor(suggested), [suggested]);

  // Asked of git, not parsed out of ~/.gitconfig — the seed that filled this
  // profile is not section-aware and does not follow `include`, so it can hold
  // a forge handle, or nothing while git answers fine. Only fills blanks the
  // reader has not touched.
  useEffect(() => {
    let live = true;
    void dispatch("git:readIdentity", undefined).then((result) => {
      if (!live || !result.ok) return;
      setIdentity(result.value);
      const fill = (field: "name" | "email") => (prev: string) =>
        prev.trim() === "" && !typed.current[field] ? result.value[field] ?? "" : prev;
      setAuthorName(fill("name"));
      setEmail(fill("email"));
    }, () => undefined);
    return () => {
      live = false;
    };
  }, []);

  const railIndex = railIndexForStep(step);
  const identityComplete = authorName.trim() !== "" && email.trim() !== "";

  const forgeSummary = useMemo(() => {
    if (forges === undefined) return null;
    const connected = forges
      .filter((f) => forgeProductState(f) === "connected")
      .map((f) => forgeProduct(f.kind).label);
    return connected.length === 0 ? "None" : connected.join(" · ");
  }, [forges]);

  const answers = useMemo(
    () => ({
      authorName: authorName.trim() === "" ? null : authorName.trim(),
      forgeSummary,
      // The rail names folders the way the sidebar groups them — by the added
      // folder's last segment — so "code" in the rail is "CODE" in the sidebar
      // rather than a full path the rail would have to ellipsise anyway.
      roots: roots.map(pathLeaf)
    }),
    [authorName, forgeSummary, roots]
  );

  /** Save the commit author and close; false when setup stays open. */
  const finish = useCallback(async (): Promise<boolean> => {
    setBusy("done");
    setFinishError(null);
    // Identity no longer blocks Continue (card 3d), so a half-filled pair is
    // not written: the start screen names what is still missing instead.
    const refusal = identityComplete
      ? await onSetIdentity(profile.id, {
          authorName: authorName.trim(),
          email: email.trim()
        }).catch((cause: unknown) => (cause instanceof Error ? cause.message : String(cause)))
      : null;
    setBusy(null);
    if (closed.current) return false;
    if (refusal !== null) {
      setFinishError(refusal);
      return false;
    }
    closed.current = true;
    onDismiss(!isReplay);
    return true;
  }, [authorName, email, identityComplete, isReplay, onDismiss, onSetIdentity, profile.id]);

  const addFolders = useCallback(async () => {
    const picked = await pickDirectories().catch(() => []);
    await saveFolders((current) => withFolders(current, picked));
  }, [pickDirectories, saveFolders]);

  const removeRoot = useCallback(
    (root: string) => saveFolders((current) => current.filter((r) => r !== root)),
    [saveFolders]
  );

  /** Go to one of step 3's answers, doing what its button promised. */
  const enterChoice = useCallback(
    (picked: RepoChoice) => {
      setChoice(picked);
      if (picked === "find") {
        goTo("repos-find");
        search.start(false);
      } else if (picked === "pick") {
        goTo("repos-pick");
        void addFolders();
      } else {
        goTo("repos-home");
      }
    },
    [addFolders, goTo, search]
  );

  const createHomeFolder = useCallback(async () => {
    setBusy("repos-home");
    setHomeError(null);
    const from = visit.current;
    const result = await createFolder(() =>
      dispatch("profile:createRoot", { profileId: profile.id, root: homeChoice })
    );
    setBusy(null);
    // The folder is the profile's either way; the step is the reader's.
    if (visit.current !== from) return;
    if (result.ok) goTo("done");
    else setHomeError(result.error.message);
  }, [createFolder, goTo, homeChoice, profile.id]);

  const advance = useCallback(() => {
    if (step === "repos-choose") {
      enterChoice(choice);
      return;
    }
    if (step === "repos-find") {
      const found = search.checkedPaths();
      goTo("repos-scan");
      void saveFolders((current) => withFolders(current, found));
      return;
    }
    if (step === "repos-home") {
      void createHomeFolder();
      return;
    }
    const next = nextStep(step, choice);
    if (next === null) {
      void finish();
      return;
    }
    goTo(next);
  }, [choice, createHomeFolder, enterChoice, finish, goTo, saveFolders, search, step]);

  const goBack = useCallback(() => {
    const prev = previousStep(step, choice);
    if (prev === null) return;
    if (step === "repos-find") search.reset();
    goTo(prev);
  }, [choice, goTo, search, step]);

  // Close and Skip are the same act. A wizard that re-fires because you closed
  // it is a wizard you close harder — so both persist completion, except on a
  // replay, which is a look rather than a run.
  const skip = useCallback(() => {
    if (closed.current) return;
    closed.current = true;
    onDismiss(!isReplay);
  }, [isReplay, onDismiss]);

  // Focus lands on the frame, not a control: Enter must not advance a wizard
  // that opened itself.
  const frameRef = useRef<HTMLDivElement | null>(null);
  const modalRef = useModal<HTMLDivElement>({ onClose: skip, initialFocusRef: frameRef });

  const noRepos = repos.length === 0 && !scanning;
  // "Continue", except where the button itself adds or creates something.
  const nextLabel =
    step === "repos-find"
      ? addFoldersLabel(search.state)
      : step === "repos-home"
        ? homeActionLabel(homeChoice, suggested)
        : step === "done"
          ? "Done"
          : "Continue";
  const nextDisabled =
    busy === step ||
    (step === "repos-find" &&
      (search.state.status !== "done" || search.state.checked.size === 0));

  return (
    <div
      ref={(el) => {
        modalRef.current = el;
        frameRef.current = el;
      }}
      className="onboarding-wizard-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="First-run setup"
      tabIndex={-1}
    >
      <div className="onboarding-wizard-overlay__scrim" />
      {/* One frame size across every step: the rail and the footer never move,
          and a long step scrolls between them. */}
      <div className="onboarding-wizard">
        <header className="onboarding-wizard__titlebar">
          <span className="onboarding-wizard__crumb">Set up PwrGit</span>
          <span className="onboarding-wizard__spacer" />
          <CloseButton label="Close setup" onClose={skip} />
        </header>

        <nav className="onboarding-wizard__rail" aria-label="Setup progress">
          {RAIL_LABELS.map((_, i) => {
            const state =
              i < railIndex ? "done" : i === railIndex ? "current" : "pending";
            return (
              <div
                key={i}
                className={`onboarding-wizard__rail-step is-${state}`}
                {...(state === "current" ? { "aria-current": "step" } : {})}
              >
                <span className="onboarding-wizard__rail-num">
                  {state === "done" ? <CheckGlyph size={9} /> : i + 1}
                </span>
                <span className="onboarding-wizard__rail-label">
                  {railLabel(i, railIndex, answers)}
                </span>
              </div>
            );
          })}
        </nav>

        {/* Keyed so each step opens at its top. */}
        <div className="onboarding-wizard__body" key={step}>
          {step === "welcome" && <WelcomeStep />}
          {step === "identity" && (
            <IdentityStep
              profileName={profile.name}
              authorName={authorName}
              email={email}
              identity={identity}
              onAuthorName={(value) => {
                typed.current.name = true;
                setAuthorName(value);
              }}
              onEmail={(value) => {
                typed.current.email = true;
                setEmail(value);
              }}
            />
          )}
          {step === "forges" && <ForgesStep forges={forges} />}
          {step === "repos-choose" && (
            <RepoChoiceStep choice={choice} onChoice={setChoice} onPick={enterChoice} />
          )}
          {step === "repos-find" && (
            <RepoSearchView
              search={search}
              onChooseMyself={() => enterChoice("pick")}
              onNoneYet={() => enterChoice("home")}
            />
          )}
          {step === "repos-pick" && (
            <FolderPickStep
              roots={roots}
              error={folders.error}
              onAdd={() => void addFolders()}
              onRemove={(r) => void removeRoot(r)}
            />
          )}
          {step === "repos-home" && (
            <HomeFolderStep
              suggested={suggested}
              tilde={tilde}
              choice={homeChoice}
              onChoice={(c) => {
                setHomeChoice(c);
                setHomeError(null);
              }}
              pickDirectories={pickDirectories}
              error={homeError}
            />
          )}
          {step === "repos-scan" && (
            <ScanResultStep
              roots={roots}
              repos={repos}
              scanning={scanning}
              error={folders.error}
              onFind={() => enterChoice("find")}
            />
          )}
          {step === "done" &&
            (noRepos ? (
              <NoRepositoriesDone
                roots={roots}
                tilde={tilde}
                {...(props.onOpenClone === undefined
                  ? {}
                  : {
                      onClone: () => {
                        void finish().then((done) => {
                          if (done) props.onOpenClone?.();
                        });
                      }
                    })}
              />
            ) : (
              <DoneStep roots={roots} repos={repos} scanning={scanning} />
            ))}
          {step === "done" && <StepError message={finishError} />}
        </div>

        <footer className="onboarding-wizard__footer">
          {step !== "done" && (
            <button
              type="button"
              className="onboarding-wizard__btn onboarding-wizard__btn--link"
              onClick={skip}
            >
              Skip setup
            </button>
          )}
          <span className="onboarding-wizard__spacer" />
          <button
            type="button"
            className="onboarding-wizard__btn onboarding-wizard__btn--ghost"
            disabled={step === "welcome"}
            onClick={goBack}
          >
            Back
          </button>
          <button
            type="button"
            className="onboarding-wizard__btn onboarding-wizard__btn--primary onboarding-wizard__next"
            disabled={nextDisabled}
            onClick={() => void advance()}
          >
            {nextLabel}
          </button>
        </footer>
      </div>
    </div>
  );
}

/** Last on its step, so it moves nothing when it appears. */
function StepError(props: { message: string | null }): ReactElement | null {
  if (props.message === null) return null;
  return (
    <p className="onboarding-wizard__hint new-root__error" role="alert">
      {props.message}
    </p>
  );
}

/** The folder itself is named beside the picker; the button says what it does. */
function homeActionLabel(choice: NewRootChoice, suggested: SuggestedRoot[] | null): string {
  if (choice.kind === "picked") return "Use folder";
  return suggested?.find((s) => s.name === choice.name)?.exists === true
    ? "Use folder"
    : "Create folder";
}

function WelcomeStep() {
  return (
    <div className="onboarding-wizard__welcome">
      <h1 className="onboarding-wizard__title">
        Welcome to Pwr<span>Git</span>
      </h1>
      <p className="onboarding-wizard__sub onboarding-wizard__sub--center">
        Set your commit author, sign in to your forges and add the folders that
        hold your repositories.
      </p>
    </div>
  );
}

function IdentityStep(props: {
  profileName: string;
  authorName: string;
  email: string;
  identity: GitIdentityRead | null;
  onAuthorName: (v: string) => void;
  onEmail: (v: string) => void;
}) {
  const { identity } = props;
  // Blank until Git answers: "Not set" is a claim, and the line keeps its place.
  const source = (value: string | null | undefined): string =>
    identity === null ? "\u00a0" : value ? "From your Git config" : "Not set in your Git config";
  return (
    <div>
      <div className="onboarding-wizard__head">
        <h1 className="onboarding-wizard__title">Commit author</h1>
        <p className="onboarding-wizard__sub">
          Git records this name and e-mail on every commit you make in PwrGit.
        </p>
      </div>
      <div className="onboarding-wizard__field-row">
        <label className="onboarding-wizard__field">
          <span className="onboarding-wizard__field-label">Author name</span>
          <input
            className="onboarding-wizard__input"
            value={props.authorName}
            placeholder="Your name"
            onChange={(e) => props.onAuthorName(e.target.value)}
          />
          <span className="onboarding-wizard__field-sub">{source(identity?.name)}</span>
        </label>
        <label className="onboarding-wizard__field">
          <span className="onboarding-wizard__field-label">Author e-mail</span>
          <input
            className="onboarding-wizard__input"
            value={props.email}
            placeholder="you@example.com"
            onChange={(e) => props.onEmail(e.target.value)}
          />
          <span className="onboarding-wizard__field-sub">{source(identity?.email)}</span>
        </label>
      </div>
      <p className="onboarding-wizard__hint">
        Saved to the profile “{props.profileName}”. Your global{" "}
        <code>~/.gitconfig</code> is not changed.
      </p>
      {identity !== null && identity.conditionalDirs.length > 0 && (
        <div className="onboarding-wizard__notice">
          <span className="onboarding-wizard__notice-icon" aria-hidden="true">
            <InfoGlyph />
          </span>
          <div>
            Commits under{" "}
            {identity.conditionalDirs.map((d, i) => (
              <span key={d}>
                {i > 0 ? ", " : ""}
                <code>{d}</code>
              </span>
            ))}{" "}
            use the identity your <code>~/.gitconfig</code> sets for them.
          </div>
        </div>
      )}
    </div>
  );
}

const CHOICES: ReadonlyArray<{
  value: RepoChoice;
  title: string;
  body: string;
}> = [
  {
    value: "find",
    title: "Search my home folder",
    body: "Looks three folders deep. You choose which folders to add."
  },
  {
    value: "pick",
    title: "Choose folders",
    body: "Add the folders you already keep code in."
  },
  {
    value: "home",
    title: "Start with a new folder",
    body: "For a computer with no repositories yet."
  }
];

/** Step 3 opens on a choice, with the search as the default (card 3a). */
function RepoChoiceStep(props: {
  choice: RepoChoice;
  onChoice: (choice: RepoChoice) => void;
  onPick: (choice: RepoChoice) => void;
}): ReactElement {
  return (
    <div>
      <div className="onboarding-wizard__head">
        <h1 className="onboarding-wizard__title">Where are your repositories?</h1>
        <p className="onboarding-wizard__sub">
          PwrGit shows every repository and worktree in the folders you add.
        </p>
      </div>
      <div className="repo-choice" role="radiogroup" aria-label="Where are your repositories?">
        {CHOICES.map((c) => (
          <label
            key={c.value}
            className={`repo-choice__card${props.choice === c.value ? " is-selected" : ""}`}
            onDoubleClick={() => props.onPick(c.value)}
          >
            <input
              type="radio"
              name="repo-choice"
              className="repo-choice__input"
              value={c.value}
              checked={props.choice === c.value}
              onChange={() => props.onChoice(c.value)}
            />
            <span className="repo-choice__title">{c.title}</span>
            <span className="repo-choice__body">{c.body}</span>
          </label>
        ))}
      </div>
      <p className="onboarding-wizard__hint">
        The search reads folder names, not files, and skips hidden folders such as{" "}
        <code>.ssh</code>.
        {currentPlatform() === "darwin" &&
          " It asks before opening Documents, Desktop or Downloads."}
      </p>
    </div>
  );
}

function FolderPickStep(props: {
  roots: string[];
  error: string | null;
  onAdd: () => void;
  onRemove: (root: string) => void;
}) {
  const tip = useViewportTooltip();
  const homeish = props.roots.some((r) => /^([A-Za-z]:)?[/\\]?Users?[/\\][^/\\]+[/\\]?$/.test(r));
  return (
    <div>
      <div className="onboarding-wizard__head">
        <h1 className="onboarding-wizard__title">Choose folders</h1>
        <p className="onboarding-wizard__sub">
          PwrGit finds repositories up to five levels inside each folder.
        </p>
      </div>
      <button
        type="button"
        className="onboarding-wizard__btn onboarding-wizard__add-folders"
        onClick={props.onAdd}
      >
        Add folders…
      </button>
      <ul className="onboarding-wizard__roots">
        {props.roots.map((root) => (
          <li key={root} className="onboarding-wizard__root">
            <span
              className="onboarding-wizard__root-path"
              {...hoverTooltip(tip, root)}
            >
              {root}
            </span>
            <button
              type="button"
              className="onboarding-wizard__root-remove"
              aria-label={`Remove ${root}`}
              onClick={() => props.onRemove(root)}
            >
              <CloseGlyph />
            </button>
          </li>
        ))}
        {props.roots.length === 0 && (
          <li className="onboarding-wizard__roots-empty">No folders added</li>
        )}
      </ul>
      {homeish && (
        <div className="onboarding-wizard__notice onboarding-wizard__notice--warn">
          <span className="onboarding-wizard__notice-icon" aria-hidden="true">
            <WarningGlyph />
          </span>
          <div>
            Every rescan walks your whole home folder. Add a folder that holds only
            code instead, such as <code>~/{SUGGESTED_ROOTS[0]}</code>.
          </div>
        </div>
      )}
      <StepError message={props.error} />
      {tip.tooltipNode}
    </div>
  );
}

/** "I do not have any": pick where they will live (card 3b). */
function HomeFolderStep(props: {
  suggested: SuggestedRoot[] | null;
  tilde: (path: string) => string;
  choice: NewRootChoice;
  onChoice: (choice: NewRootChoice) => void;
  pickDirectories: () => Promise<string[]>;
  error: string | null;
}): ReactElement {
  const { choice, suggested, tilde } = props;
  const chosen =
    choice.kind === "suggested"
      ? suggested?.find((s) => s.name === choice.name)
      : undefined;
  return (
    <div>
      <div className="onboarding-wizard__head">
        <h1 className="onboarding-wizard__title">Choose a folder for your repositories</h1>
        <p className="onboarding-wizard__sub">Clones go here by default.</p>
      </div>
      <NewRootPicker
        choice={choice}
        onChoice={props.onChoice}
        pickDirectories={props.pickDirectories}
        suggested={suggested}
        tilde={tilde}
        name="home-root"
      />
      <p className="onboarding-wizard__hint" role="status">
        {props.error !== null ? (
          <span className="new-root__error">{props.error}</span>
        ) : chosen === undefined ? (
          "\u00a0"
        ) : (
          <>
            <code>{chosen.display}</code>{" "}
            {chosen.exists ? "already exists. It will be scanned." : "will be created."}
          </>
        )}
      </p>
    </div>
  );
}

function ScanResultStep(props: {
  roots: string[];
  repos: Repo[];
  scanning: boolean;
  error: string | null;
  onFind: () => void;
}) {
  const { roots, repos, scanning } = props;
  const counts = useMemo(() => countInFolders(repos.map((r) => r.path), roots), [repos, roots]);
  const folders = `${roots.length} ${roots.length === 1 ? "folder" : "folders"}`;
  const result = scanning
    ? `Scanning ${folders}…`
    : roots.length === 0
      ? "No folders added"
      : repos.length === 0
        ? "No repositories found"
        : `Found ${repos.length} ${repos.length === 1 ? "repository" : "repositories"}`;
  return (
    <div>
      <div className="onboarding-wizard__head">
        <h1 className="onboarding-wizard__title">{result}</h1>
        {/* Beside the heading: a live role on or in it would take its name. */}
        <p className="a11y-sr-only" role="status">{result}</p>
      </div>
      <ul className="onboarding-wizard__roots">
        {roots.map((root) => {
          const count = counts.get(root) ?? 0;
          return (
            <li key={root} className="onboarding-wizard__root">
              <span className="onboarding-wizard__root-path">{root}</span>
              <span className="onboarding-wizard__root-count">
                {scanning ? "Scanning…" : `${count} ${count === 1 ? "repo" : "repos"}`}
              </span>
            </li>
          );
        })}
      </ul>
      {!scanning && repos.length === 0 && (
        <button type="button" className="onboarding-wizard__btn" onClick={props.onFind}>
          Search my home folder
        </button>
      )}
      <StepError message={props.error} />
    </div>
  );
}

/** Done, when there are no repositories: the next move, not a key to empty
 *  chips (card 3c). New repository… joins here once it exists. */
function NoRepositoriesDone(props: {
  roots: string[];
  tilde: (path: string) => string;
  onClone?: () => void;
}): ReactElement {
  const { roots } = props;
  const only = roots.length === 1 ? roots[0]! : null;
  return (
    <div>
      <div className="onboarding-wizard__head">
        <h1 className="onboarding-wizard__title">
          {only !== null ? `${props.tilde(only)} is ready` : "No repositories yet"}
        </h1>
        {roots.length > 0 && (
          <p className="onboarding-wizard__sub">
            {`Repositories in ${only !== null ? "this folder" : "your folders"} appear in the sidebar.`}
          </p>
        )}
      </div>
      {props.onClone !== undefined && (
        <div className="start-doors">
          <button type="button" className="start-door is-primary" onClick={props.onClone}>
            <span className="start-door__icon"><CloneGlyph size={15} /></span>
            <span className="start-door__title">Clone a repository…</span>
            <span className="start-door__body">From GitHub, GitLab or any URL.</span>
          </button>
        </div>
      )}
    </div>
  );
}

function DoneStep(props: { roots: string[]; repos: Repo[]; scanning: boolean }) {
  const { roots, repos, scanning } = props;
  const folders = `${roots.length} ${roots.length === 1 ? "folder" : "folders"}`;
  const worktrees = repos.reduce((n, r) => n + r.worktrees.length, 0);
  return (
    <div>
      <div className="onboarding-wizard__head">
        <h1 className="onboarding-wizard__title">Setup complete</h1>
        <p className="onboarding-wizard__sub">
          {scanning
            ? `Scanning ${folders}…`
            : `${repos.length} ${repos.length === 1 ? "repository" : "repositories"} and ${worktrees} ${worktrees === 1 ? "worktree" : "worktrees"} in ${folders}.`}
        </p>
      </div>
    </div>
  );
}
