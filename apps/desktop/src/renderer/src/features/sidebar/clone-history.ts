import {
  DEFAULT_HISTORY_PRESET,
  describeHistoryLimit,
  forgeProductFor,
  HISTORY_DAYS_HINT,
  HISTORY_DEPTH_HINT,
  HISTORY_PRESETS,
  parseHistoryDays,
  parseHistoryDepth,
  type CloneHistoryLimit,
  type CloneProtocol,
  type ForgeHost,
  type HistoryPresetId
} from "@pwrgit/shared";

/**
 * The Clone dialog's "Recent history only" row, decided outside JSX.
 *
 * Off is the default and means a full clone, exactly as before. On picks one
 * of six presets (three by age, three by commits) or Custom, and either sends
 * that `history` or blocks Clone with the reason in the row. It never quietly
 * becomes a full clone: a row that is on while its source cannot honour it
 * stays on (and can still be turned off) and says why. Design:
 * `design/Shallow Clones - UX Review.dc.html`, turn 1.
 */
export type CloneHistoryPick = HistoryPresetId | "custom";
export type CustomHistoryUnit = "days" | "commits";

export type CloneHistoryState = {
  on: boolean;
  pick: CloneHistoryPick;
  customText: string;
  customUnit: CustomHistoryUnit;
};

export const INITIAL_CLONE_HISTORY: CloneHistoryState = {
  on: false,
  pick: DEFAULT_HISTORY_PRESET,
  customText: "",
  customUnit: "commits"
};

export type CloneHistoryChoice = {
  /** What to send as `repo:clone`'s `history`, or undefined for full history. */
  history: CloneHistoryLimit | undefined;
  /** Why the option cannot apply to this source, or null when it can. */
  unavailable: string | null;
  /** The row's error line: a bad custom amount, or `unavailable` while on. */
  error: string | null;
  /** True while the row is on and the clone could not honour it. */
  blocksSubmit: boolean;
  /** The checkbox may change: always while on (so it can be turned off). */
  toggleDisabled: boolean;
  /** The row's explanation for the current state. */
  detail: string;
};

export const CLONE_HISTORY_DETAIL =
  "Download only recent history of each branch and tag instead of all of it. Faster and smaller for long-lived projects; you can fetch older history later.";

const CLONE_HISTORY_COST =
  "History and blame stop at the boundary, and a merge or rebase on an older base may need more history first. Fetch more any time from History.";

export const CLONE_HISTORY_LOCAL_NOTE =
  "From a local path this copies through Git’s file:// transport, so objects aren’t hard-linked.";

/** What the chosen limit keeps, as the row says it. */
export function historyLimitSentence(limit: CloneHistoryLimit): string {
  if (limit.kind === "commits") {
    return `Each branch and tag keeps ${describeHistoryLimit(limit)}; older ones aren’t downloaded.`;
  }
  const period = describeHistoryLimit(limit).replace(/^the last /, "");
  const article = period === "year" || period === "day" ? `a ${period}` : period;
  return `Commits older than ${article} aren’t downloaded.`;
}

function chosenLimit(state: CloneHistoryState): CloneHistoryLimit | string {
  if (state.pick !== "custom") {
    const preset = HISTORY_PRESETS.find((candidate) => candidate.id === state.pick);
    return preset?.limit ?? HISTORY_PRESETS[2].limit;
  }
  const text = state.customText.trim();
  if (text === "") return `Enter a number of ${state.customUnit}.`;
  if (state.customUnit === "days") {
    const days = parseHistoryDays(text);
    return days === null ? HISTORY_DAYS_HINT : { kind: "days", days };
  }
  const commits = parseHistoryDepth(text);
  return commits === null ? HISTORY_DEPTH_HINT : { kind: "commits", commits };
}

export function cloneHistoryChoice(
  state: CloneHistoryState,
  source: { forking: boolean; local: boolean; protocol: CloneProtocol; host: ForgeHost }
): CloneHistoryChoice {
  let unavailable: string | null = null;
  if (source.forking) {
    unavailable = "Not available when cloning your fork: it is cloned with full history.";
  } else if (!source.local && source.protocol === "cli") {
    const product = forgeProductFor(source.host);
    if (product !== null && !product.cliCloneTakesGitOptions) {
      unavailable = `Not available with the ${product.label} CLI. Choose SSH or HTTPS.`;
    }
  }
  const local = source.local ? ` ${CLONE_HISTORY_LOCAL_NOTE}` : "";
  if (!state.on) {
    return {
      history: undefined,
      unavailable,
      error: null,
      blocksSubmit: false,
      toggleDisabled: unavailable !== null,
      detail: unavailable ?? `${CLONE_HISTORY_DETAIL}${local}`
    };
  }
  if (unavailable !== null) {
    return {
      history: undefined, unavailable, error: unavailable, blocksSubmit: true, toggleDisabled: false, detail: unavailable
    };
  }
  const limit = chosenLimit(state);
  if (typeof limit === "string") {
    return { history: undefined, unavailable, error: limit, blocksSubmit: true, toggleDisabled: false, detail: limit };
  }
  return {
    history: limit,
    unavailable,
    error: null,
    blocksSubmit: false,
    toggleDisabled: false,
    detail: `${historyLimitSentence(limit)} ${CLONE_HISTORY_COST}${local}`
  };
}
