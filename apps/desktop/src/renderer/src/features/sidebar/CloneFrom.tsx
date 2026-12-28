import type { CloneRepository, ForgeOwner, ForkPreflight } from "@pwrgit/shared";
import { hoverTooltip, type useViewportTooltip } from "../../lib/useViewportTooltip";
import { ownerKindLabel } from "./fork-dialog";
import { forkCardDetail, forkCardPill, viewerForkIn, type CloneFrom, type ForkCardState } from "./clone-from";

/** The fork half of the pair, or null where a fork is not on offer. */
export type CloneFromFork = {
  card: ForkCardState;
  preflight: ForkPreflight | null;
  target: ForgeOwner | null;
  targetList: ForgeOwner[] | null;
  /** Undefined where the forge cannot copy one branch. */
  defaultBranchOnly: boolean | undefined;
};

/**
 * Which repository becomes `origin`. Drawn from the first frame, with nothing
 * picked and for a repository that has no fork to offer, so a pick changes what
 * the cards say and never where the sections below them are.
 */
export function CloneFromSection({
  repository,
  forking,
  busy,
  tip,
  originalCanPush,
  fork,
  setDefaultBranchOnly,
  onSelectTarget,
  onSelectFrom
}: {
  repository: CloneRepository | null;
  forking: boolean;
  busy: boolean;
  tip: ReturnType<typeof useViewportTooltip>;
  originalCanPush: boolean | undefined;
  fork: CloneFromFork | null;
  setDefaultBranchOnly: (checked: boolean) => void;
  onSelectTarget: (owner: ForgeOwner) => void;
  onSelectFrom: (choice: CloneFrom) => void;
}) {
  return (
    <section className="clone-section">
      <div className="clone-label clone-from__label">
        <span id="clone-from-label">Clone from</span>
        {repository !== null && fork !== null && (
          <ForkChoices
            repository={repository}
            forking={forking}
            busy={busy}
            tip={tip}
            fork={fork}
            setDefaultBranchOnly={setDefaultBranchOnly}
            onSelectTarget={onSelectTarget}
          />
        )}
      </div>
      {/* Two cards that show both answers, the way the protocol cards
          below do: never one toggle that swaps its own label. */}
      <div className="clone-from" role="group" aria-labelledby="clone-from-label">
        {repository === null || fork === null ? (
          <div className="clone-from__card clone-from__card--only">
            {repository === null ? (
              <span className="clone-from__none">No repository selected</span>
            ) : (
              <>
                <code className="clone-from__slug">
                  {repository.localPath ?? repository.nameWithOwner}
                </code>
                <PushChip canPush={originalCanPush} />
              </>
            )}
          </div>
        ) : (
          <>
            <button
              type="button"
              className={`clone-from__card${forking ? "" : " is-active"}`}
              aria-pressed={!forking}
              disabled={busy}
              onClick={() => onSelectFrom("original")}
            >
              <span className="clone-from__top">
                <span className="clone-from__radio" aria-hidden="true" />
                <strong>The original</strong>
                <PushChip canPush={originalCanPush} />
              </span>
              <code className="clone-from__slug">{repository.nameWithOwner}</code>
            </button>
            <ForkCard
              repository={repository}
              forking={forking}
              busy={busy}
              tip={tip}
              fork={fork}
              onSelect={() => onSelectFrom("fork")}
            />
          </>
        )}
      </div>
    </section>
  );
}

function PushChip({ canPush }: { canPush: boolean | undefined }) {
  if (canPush === undefined) return null;
  return canPush
    ? <span className="clone-chip clone-chip--muted">can push</span>
    : <span className="clone-chip clone-chip--nopush">read-only</span>;
}

function ForkCard({
  repository, forking, busy, tip, fork, onSelect
}: {
  repository: CloneRepository;
  forking: boolean;
  busy: boolean;
  tip: ReturnType<typeof useViewportTooltip>;
  fork: CloneFromFork;
  onSelect: () => void;
}) {
  const pill = forkCardPill(fork.card, repository.host);
  const detail = forkCardDetail(fork.card);
  const slug = fork.preflight?.target.nameWithOwner ??
    (fork.target === null ? undefined : `${fork.target.login}/${repository.name}`);
  return (
    <button
      type="button"
      className={`clone-from__card${forking ? " is-active" : ""}`}
      aria-pressed={forking}
      disabled={busy || fork.card.kind === "unavailable"}
      onClick={onSelect}
      {...hoverTooltip(tip, detail ?? undefined)}
    >
      <span className="clone-from__top">
        <span className="clone-from__radio" aria-hidden="true" />
        <strong>Your fork</strong>
        <span
          className={
            pill.tone === "accent" ? "clone-chip" : `clone-chip clone-chip--${pill.tone}`
          }
        >
          {pill.label}
        </span>
      </span>
      {fork.card.kind === "unavailable" || slug === undefined
        ? <small>{detail}</small>
        : <code className="clone-from__slug">{slug}</code>}
    </button>
  );
}

/** The fork's own two settings, on the label's line, which they fit. Each keeps
 *  its place while the original is chosen: preflight can switch the default to
 *  an existing fork about a second after the pick. */
function ForkChoices({
  repository, forking, busy, tip, fork, setDefaultBranchOnly, onSelectTarget
}: {
  repository: CloneRepository;
  forking: boolean;
  busy: boolean;
  tip: ReturnType<typeof useViewportTooltip>;
  fork: CloneFromFork;
  setDefaultBranchOnly: (checked: boolean) => void;
  onSelectTarget: (owner: ForgeOwner) => void;
}) {
  const { targetList, target, preflight, defaultBranchOnly } = fork;
  return (
    <>
      {forking && preflight && !preflight.existing && defaultBranchOnly !== undefined && (
        <label className="clone-from__branch">
          <input
            type="checkbox"
            checked={defaultBranchOnly}
            disabled={busy}
            onChange={(event) => setDefaultBranchOnly(event.target.checked)}
          />
          Copy the default branch only
        </label>
      )}
      {/* Only where there is a choice to make. Renaming stays in Fork…, where
          the name field and its collision check live. */}
      {targetList !== null && targetList.length > 1 && (
        <span
          className={`clone-from__into${forking ? "" : " is-held"}`}
          aria-hidden={forking ? undefined : true}
          inert={!forking}
        >
          {/* A select, not a pill per account: an account in a dozen
              organizations drew a line of pills ~1,000px wide, and
              while held it was invisible but still scrolled the
              dialog sideways. */}
          <label htmlFor="clone-fork-into">Fork into</label>
          <select
            id="clone-fork-into"
            className="clone-from__select"
            disabled={busy}
            value={target?.login ?? ""}
            {...hoverTooltip(tip, target === null ? "" : ownerKindLabel(target))}
            onChange={(event) => {
              const owner = targetList.find(
                (candidate) => candidate.login === event.target.value
              );
              if (owner !== undefined) onSelectTarget(owner);
            }}
          >
            {targetList.map((owner) => (
              <option key={owner.login} value={owner.login}>
                {viewerForkIn(repository.viewerForks, owner.login) === null
                  ? owner.login
                  : `${owner.login} · has fork`}
              </option>
            ))}
          </select>
        </span>
      )}
    </>
  );
}

export function KeepUpstreamOption({
  keepUpstream, setKeepUpstream, upstreamPending, upstreamChoices, busy
}: {
  keepUpstream: boolean;
  setKeepUpstream: (checked: boolean) => void;
  upstreamPending: boolean;
  upstreamChoices: { nameWithOwner: string }[];
  busy: boolean;
}) {
  return (
    <label className={`fork-option${keepUpstream ? " is-on" : ""}`}>
      <input
        type="checkbox"
        checked={keepUpstream}
        disabled={busy}
        onChange={(event) => setKeepUpstream(event.target.checked)}
      />
      <span>
        <strong>
          Add <code>upstream</code>
          {upstreamPending ? (
            <>
              {" → "}
              {/* Same element and line box as the slug it
                  stands in for, so the answer changes words,
                  not the row's height. */}
              <code className="fork-option__target is-pending">
                checking…
              </code>
            </>
          ) : upstreamChoices.length === 1 && (
            <>
              {" → "}
              <code className="fork-option__target">
                {upstreamChoices[0]!.nameWithOwner}
              </code>
            </>
          )}
        </strong>
      </span>
    </label>
  );
}
