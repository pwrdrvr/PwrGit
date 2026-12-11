import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject
} from "react";
import { createPortal } from "react-dom";
import {
  CONTRIBUTION_RANGES,
  aggregateContributions,
  contributionCoverageGap,
  contributionCsv,
  contributionRangeDates,
  contributionRows,
  contributionWindow,
  dayStart,
  defaultContributionDates,
  localContributionDate,
  type ContributionLedger,
  type ContributionOptions,
  type ContributionRange
} from "@pwrgit/shared";
import { ChevronGlyph } from "../../lib/ChevronGlyph";
import { RefreshGlyph } from "../../lib/RefreshGlyph";
import { WarningGlyph } from "../../lib/WarningGlyph";
import { dispatch } from "../../lib/pwrgit";
import { restoreFocus, useDismissable } from "../../lib/useDismissable";
import { useModal } from "../../lib/useModal";
import { hoverTooltip, useViewportTooltip } from "../../lib/useViewportTooltip";
import { SettingsSegmented } from "../settings/SettingsLayout";
import {
  ContextMenu,
  placeContextMenu,
  type MenuItem
} from "../shell/ContextMenu";
import { ShareImageDialog } from "./ShareImageDialog";
import {
  contributionView,
  formatProgressBanner,
  formatProgressStamp,
  summarizeCollectionProgress,
  type OrgFilter
} from "./contribution-view";
import { downloadFile } from "./download";
import {
  accountRetryAt,
  useContributionAccounts
} from "./useContributionAccounts";
import "./contributions.css";

const measures = [
  { value: "merged", label: "Merged by me" },
  { value: "authored", label: "My PRs merged" }
] as const;
const breakdownModes = [
  { value: "org", label: "Org" },
  { value: "repo", label: "Repository" },
  { value: "day", label: "Day" }
] as const;
const systemZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const zones = () =>
  [
    ...new Set([systemZone(), "UTC", ...Intl.supportedValuesOf("timeZone")])
  ].sort();
const civilLabels = [
  new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric"
  }),
  new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric"
  })
] as const;
const formatDay = (day: string, year = false) =>
  civilLabels[year ? 1 : 0].format(new Date(day + "T12:00:00Z"));
const zoneLabel = (zone: string) =>
  (zone.split("/").at(-1) ?? zone).replaceAll("_", " ");
const rangeTitle = (range: ContributionRange) =>
  range === "today"
    ? "Today"
    : range === "custom"
      ? "Custom range"
      : `${CONTRIBUTION_RANGES.find((item) => item.value === range)!.label} + today`;

/**
 * Step-down ladder for the controls row. It is measured, not set at a fixed
 * width: account logins go first, then coverage chips shorten, and only after
 * that does the row wrap. Each level is tried with wrapping off, and the
 * first one whose content fits is kept. `data-fit` is set directly on the row,
 * so a measurement never re-renders.
 */
function useControlsFit(
  ref: RefObject<HTMLDivElement | null>,
  signature: string
) {
  useLayoutEffect(() => {
    const row = ref.current;
    if (!row) return;
    const fit = () => {
      row.dataset["measuring"] = "true";
      let level = 0;
      for (; level < 2; level++) {
        row.dataset["fit"] = String(level);
        if (row.scrollWidth <= row.clientWidth) break;
      }
      row.dataset["fit"] = String(level);
      delete row.dataset["measuring"];
    };
    fit();
    if (typeof ResizeObserver !== "function") return undefined;
    const observer = new ResizeObserver(fit);
    observer.observe(row);
    return () => observer.disconnect();
  }, [ref, signature]);
}

function CoveragePopover({
  label,
  button,
  children,
  className
}: {
  label: string;
  button: ReactNode;
  children: (close: () => void) => ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = () => {
    restoreFocus(trigger, surface);
    setOpen(false);
  };
  useDismissable({
    open,
    onDismiss: () => setOpen(false),
    triggerRef: trigger,
    surfaceRef: surface
  });
  useLayoutEffect(() => {
    const anchor = trigger.current;
    const panel = surface.current;
    if (!open || !anchor || !panel) return;
    const rect = anchor.getBoundingClientRect();
    const placed = placeContextMenu({
      x: rect.left,
      y: rect.bottom + 5,
      width: panel.offsetWidth,
      height: panel.offsetHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      anchored: true
    });
    panel.style.left = `${placed.left}px`;
    panel.style.top = `${placed.top}px`;
    if (placed.maxHeight !== undefined)
      panel.style.maxHeight = `${placed.maxHeight}px`;
    (panel.querySelector("button") ?? panel).focus();
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !anchor.contains(event.target) &&
        !panel.contains(event.target)
      )
        setOpen(false);
    };
    const dismiss = (event: Event) => {
      if (!(event.target instanceof Node && panel.contains(event.target)))
        setOpen(false);
    };
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [open]);
  return (
    <div className={`activity-popover ${className ?? ""}`}>
      <button
        type="button"
        className="activity-control"
        aria-label={label}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        ref={trigger}
        onClick={() => setOpen((value) => !value)}
      >
        {button}
      </button>
      {open &&
        createPortal(
          <div
            ref={surface}
            id={id}
            className="activity-popover__surface"
            role="dialog"
            aria-label={label}
            tabIndex={-1}
          >
            {children(close)}
          </div>,
          document.body
        )}
    </div>
  );
}

function ActivityMenu({
  label,
  text,
  unavailable,
  items
}: {
  label: string;
  text?: string;
  unavailable: boolean;
  items: MenuItem[];
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  return (
    <div className="activity-popover">
      <button
        type="button"
        className="activity-control"
        ref={trigger}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        aria-disabled={unavailable}
        onClick={(event) => {
          if (unavailable) return;
          const rect = event.currentTarget.getBoundingClientRect();
          setAnchor((value) =>
            value ? null : { x: rect.right, y: rect.bottom + 5 }
          );
        }}
      >
        {text}
        <ChevronGlyph size={11} up={anchor !== null} />
      </button>
      {anchor && (
        <ContextMenu
          {...anchor}
          align="end"
          triggerRef={trigger}
          focusReturnRef={trigger}
          label={label}
          items={items}
          onClose={() => setAnchor(null)}
        />
      )}
    </div>
  );
}

function Confirmation({
  prompt,
  onClose
}: {
  prompt: {
    title: string;
    description: string;
    label: string;
    run: () => void;
  };
  onClose: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const surface = useModal<HTMLDivElement>({
    onClose,
    initialFocusRef: cancel
  });
  const id = useId();
  return (
    <div className="overlay-backdrop" onClick={onClose}>
      <div
        className="modal activity-confirm"
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        ref={surface}
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id={id}>{prompt.title}</h2>
        <p>{prompt.description}</p>
        <div className="activity-confirm__actions">
          <button
            type="button"
            className="activity-control"
            ref={cancel}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="activity-control activity-control--primary"
            onClick={() => {
              onClose();
              prompt.run();
            }}
          >
            {prompt.label}
          </button>
        </div>
      </div>
    </div>
  );
}

type ActivityData = ReturnType<typeof aggregateContributions>;
const laneColor = (index: number) => `var(--lane-${(index % 8) + 1})`;
const bareOrg = (name: string) => name.replace(/^(Org|Personal): /, "");

function ContributionChart({
  data,
  options,
  window,
  accounts,
  collect,
  clock,
  colors
}: {
  data: ActivityData;
  options: ContributionOptions;
  window: ReturnType<typeof contributionWindow>;
  accounts: ContributionLedger[];
  collect: boolean;
  clock: Intl.DateTimeFormat;
  colors: ReadonlyMap<string, string>;
}) {
  const tip = useViewportTooltip();
  const hourly = options.interval === "hour";
  const weekly = options.interval === "week";
  const max = Math.max(1, ...data.buckets.map((bucket) => bucket.total));
  const unit = Math.max(1, Math.ceil(max / 4));
  const plotMax = 4 * unit;
  const today = window.partialDay ? window.endDate : null;
  const todayStart = today ? dayStart(today, window.timezone) : null;
  const observedEnd =
    accounts
      .map((account) => account.syncedThrough ?? window.start)
      .sort()[0] ?? window.start;
  const acrossYears =
    window.startDate.slice(0, 4) !== window.endDate.slice(0, 4);
  // Hourly ticks sit on whole quarters of the day (12 AM, 6 AM, 12 PM,
  // 6 PM) plus the last hour; a DST day's 23 or 25 buckets fall back to
  // evenly spaced ticks.
  const labelIndexes = new Set(
    hourly && data.buckets.length === 24
      ? [0, 6, 12, 18, 23]
      : Array.from({ length: hourly ? 5 : 6 }, (_, index) =>
          Math.round(
            (index * (data.buckets.length - 1)) / ((hourly ? 5 : 6) - 1)
          )
        )
  );
  return (
    <div className="usage-overview__chart">
      <div className="usage-overview__chart-heading">
        <h3>
          {hourly
            ? "Hourly activity"
            : weekly
              ? "Weekly activity"
              : "Daily activity"}
        </h3>
        <small>
          {formatDay(window.startDate, acrossYears)}
          {window.startDate !== window.endDate &&
            ` – ${formatDay(window.endDate, acrossYears)}`}
        </small>
      </div>
      <div className="usage-overview__plot">
        <div className="usage-overview__scale" aria-hidden="true">
          {[4, 3, 2, 1, 0].map((tick) => (
            <span key={tick}>{tick * unit}</span>
          ))}
        </div>
        <div
          className="usage-overview__bars"
          role="group"
          aria-label="Contribution chart"
          onKeyDown={(event) => {
            const step =
              event.key === "ArrowRight"
                ? 1
                : event.key === "ArrowLeft"
                  ? -1
                  : 0;
            if (!step) return;
            const bars = [
              ...event.currentTarget.querySelectorAll<HTMLElement>(
                ".usage-overview__bar"
              )
            ];
            const index = bars.indexOf(event.target as HTMLElement);
            if (index === -1) return;
            event.preventDefault();
            bars[Math.min(bars.length - 1, Math.max(0, index + step))]?.focus();
          }}
        >
          <span className="usage-overview__grid" aria-hidden="true" />
          {data.buckets.map((bucket, index) => {
            const current =
              today !== null &&
              (hourly
                ? bucket.date <= window.end &&
                  (data.buckets[index + 1]?.date ?? "9999") > window.end
                : index === data.buckets.length - 1);
            const firstDay =
              bucket.date < window.startDate ? window.startDate : bucket.date;
            const first = hourly
              ? bucket.date
              : dayStart(firstDay, window.timezone);
            const nextBucket = data.buckets[index + 1]?.date;
            const last = hourly
              ? (nextBucket ?? window.end)
              : nextBucket
                ? dayStart(nextBucket, window.timezone)
                : window.end;
            const cutoff = hourly ? observedEnd : todayStart;
            const elapsedEnd = cutoff && cutoff < last ? cutoff : last;
            const uncovered =
              first < elapsedEnd &&
              accounts.some((account) =>
                Boolean(
                  contributionCoverageGap(account.coverage, {
                    start: first,
                    end: elapsedEnd
                  })
                )
              );
            const label = hourly
              ? clock.format(new Date(bucket.date))
              : formatDay(firstDay);
            const future = hourly && bucket.date > window.end;
            const tick = current && !hourly && !weekly ? "Today" : label;
            const detail = (
              <div className="contributions-chart-tip">
                <strong>
                  {weekly ? "Week of " : ""}
                  {label}
                  {current ? " · so far" : ""} <b>{bucket.total} PRs</b>
                </strong>
                {data.series
                  .filter((series) => bucket.values[series.key])
                  .map((series) => (
                    <span key={series.key}>
                      <i
                        style={{
                          background:
                            colors.get(series.key) ?? "var(--text-muted)"
                        }}
                      />
                      {bareOrg(series.label)} <b>{bucket.values[series.key]}</b>
                    </span>
                  ))}
                {uncovered && (
                  <small>Part of this period is outside saved coverage</small>
                )}
              </div>
            );
            return (
              <div
                key={bucket.date}
                className={`usage-overview__bar${current ? " is-current" : ""}${future ? " is-future" : ""}${uncovered || collect ? " is-uncovered" : ""}`}
                tabIndex={index === 0 || current ? 0 : -1}
                aria-label={`${label}, ${bucket.total} pull requests${current ? " so far" : ""}${uncovered ? ", partial coverage" : ""}`}
                {...hoverTooltip(tip, detail)}
              >
                <div className="usage-overview__stack">
                  {data.series.map(
                    (series) =>
                      (bucket.values[series.key] ?? 0) > 0 && (
                        <span
                          key={series.key}
                          style={{
                            height: `${(100 * bucket.values[series.key]!) / plotMax}%`,
                            backgroundColor:
                              colors.get(series.key) ?? "var(--text-muted)"
                          }}
                        />
                      )
                  )}
                </div>
                {current && (
                  <span
                    className="usage-overview__sofar"
                    style={{
                      bottom: `calc(${(100 * bucket.total) / plotMax}% + 3px)`
                    }}
                  >
                    {hourly ? "now" : "so far"}
                  </span>
                )}
                {labelIndexes.has(index) && (
                  <span
                    className={`usage-overview__tick${index === 0 ? " is-first" : ""}${index === data.buckets.length - 1 ? " is-last" : ""}${tick === "Today" ? " is-today" : ""}`}
                  >
                    {tick}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>
      {tip.tooltipNode}
    </div>
  );
}

export function ContributionScreen({ profileId }: { profileId: string }) {
  const [timezone, setTimezone] = useState(systemZone);
  const zoneOptions = useMemo(zones, []);
  const [range, setRange] = useState<ContributionRange>("30");
  const [custom, setCustom] = useState(() =>
    defaultContributionDates(timezone)
  );
  const [now, setNow] = useState(() => new Date());
  const [metric, setMetric] =
    useState<(typeof measures)[number]["value"]>("merged");
  const [mode, setMode] =
    useState<(typeof breakdownModes)[number]["value"]>("org");
  const [filters, setFilters] = useState<ReadonlyMap<string, OrgFilter>>(
    () => new Map()
  );
  const [sharing, setSharing] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [showAllOrgs, setShowAllOrgs] = useState(false);
  const [confirm, setConfirm] =
    useState<Parameters<typeof Confirmation>[0]["prompt"]>();
  const { accounts, loading, error, toggle, sync, cancel, clear, verify } =
    useContributionAccounts(profileId, timezone);
  useEffect(() => {
    const update = () => setNow(new Date());
    const timer = setInterval(update, 15_000);
    window.addEventListener("focus", update);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", update);
    };
  }, []);
  const selected = useMemo(
    () => accounts.filter((account) => account.selected),
    [accounts]
  );
  const saved = useMemo(
    () =>
      selected.flatMap((account) => (account.ledger ? [account.ledger] : [])),
    [selected]
  );
  const today = localContributionDate(now, timezone);
  const dates =
    range === "custom" ? custom : contributionRangeDates(range, timezone, now);
  const clock = useMemo(
    () =>
      new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        hour: "numeric",
        minute: "2-digit"
      }),
    [timezone]
  );
  const bounds = useMemo(() => {
    try {
      return {
        window: contributionWindow(
          dates.startDate,
          dates.endDate,
          timezone,
          now,
          range === "1y" ? 367 : 366
        )
      };
    } catch (cause) {
      return {
        error: cause instanceof Error ? cause.message : "Choose a valid range."
      };
    }
  }, [dates.startDate, dates.endDate, timezone, now, range]);
  const todayWindow = useMemo(
    () => contributionWindow(today, today, timezone, now),
    [today, timezone, now]
  );
  const interval =
    range === "today"
      ? "hour"
      : range === "6m" ||
          range === "1y" ||
          (range === "custom" &&
            bounds.window &&
            dates.startDate <=
              contributionRangeDates(
                "6m",
                timezone,
                new Date(dates.endDate + "T23:00:00Z")
              ).startDate)
        ? "week"
        : "day";
  const options = useMemo(
    () => ({ metric, interval, topN: 8 }) satisfies ContributionOptions,
    [metric, interval]
  );
  const viewWindow = bounds.window ?? todayWindow;
  const view = useMemo(
    () => contributionView(saved, viewWindow, todayWindow, filters, options),
    [saved, viewWindow, todayWindow, filters, options]
  );
  const colors = useMemo(
    () => new Map(view.orgs.map((org, index) => [org.id, laneColor(index)])),
    [view.orgs]
  );
  const repos = useMemo(
    () =>
      mode === "repo"
        ? aggregateContributions(view.filtered, view.identity.id, viewWindow, {
            ...options,
            group: "repo"
          }).totals
        : [],
    [mode, view, viewWindow, options]
  );
  const busy = selected.some((account) => account.busy);
  const checking = loading || selected.some((account) => account.checking);
  const connected = selected.some((account) => account.verified);
  const initialCollection =
    busy && saved.every((ledger) => !ledger.coveredFrom);
  const oldestSync =
    saved.length && saved.every((account) => account.syncedThrough)
      ? saved.map((account) => account.syncedThrough!).sort()[0]
      : undefined;
  const retryAt = selected
    .map(accountRetryAt)
    .filter((value): value is string =>
      Boolean(value && Date.parse(value) > +now)
    )
    .sort()
    .at(-1);
  const canRefresh = selected.some(
    (account) =>
      account.verified && !(Date.parse(accountRetryAt(account) ?? "") > +now)
  );
  const problems = selected.flatMap((account) =>
    account.error
      ? [account.error]
      : (account.ledger?.issues.map((issue) => issue.message) ?? [])
  );
  const unavailable =
    !busy &&
    (Boolean(retryAt) ||
      problems.length > 0 ||
      (saved.length > 0 && !connected));
  const blocked = [
    ...new Set(
      saved.flatMap((ledger) =>
        ledger.blockedOrganizations.map(
          (org) =>
            org.login ??
            (org.id ? `Organization ID ${org.id}` : "Unidentified organization")
        )
      )
    )
  ];
  const lostRepoCount = saved.reduce(
    (total, ledger) => total + (ledger.lostRepoCount ?? 0),
    0
  );
  const blockedRepos = saved.reduce(
    (sum, ledger) => sum + ledger.blockedRepoIds.length,
    0
  );
  const historicalEnd =
    viewWindow.end < todayWindow.start ? viewWindow.end : todayWindow.start;
  const gapBounds = { start: viewWindow.start, end: historicalEnd };
  const gap = saved
    .filter((ledger) => ledger.syncedThrough)
    .map((ledger) =>
      contributionCoverageGap(ledger.coverage, {
        start: gapBounds.start,
        end:
          ledger.syncedThrough! < gapBounds.end
            ? ledger.syncedThrough!
            : gapBounds.end
      })
    )
    .filter((value) => value !== null)
    .filter((value) => value.start < value.end)
    .sort((a, b) => a.start.localeCompare(b.start))[0];
  const showCoverage = Boolean(
    saved.length < selected.length ||
      gap ||
      blocked.length ||
      blockedRepos ||
      problems.length ||
      saved.some((account) => account.status !== "complete")
  );
  const idleResume =
    !busy &&
    saved.some((account) => !account.accessibleComplete) &&
    selected.some((account) => account.verified);
  const syncText = oldestSync ? clock.format(new Date(oldestSync)) : null;
  const beforeToday = viewWindow.partialDay
    ? "today excluded"
    : "complete days";
  const coverageText =
    view.stats.completeDays > 0
      ? `${view.stats.completeDays} ${gap ? "collected days" : "complete days"}${viewWindow.partialDay ? " · today excluded" : ""}`
      : "No complete days collected";
  const statusText = checking
    ? "Checking account"
    : busy
      ? initialCollection
        ? "Collecting…"
        : "Refreshing…"
      : unavailable && syncText
        ? `Saved ${syncText}`
        : syncText
          ? `Synced ${syncText}`
          : "Not synced";
  const onOrg = (id: string) => {
    setFilters((previous) => {
      const next = new Map(previous);
      const old = next.get(id);
      if (old === "exclude") next.delete(id);
      else next.set(id, old === "include" ? "exclude" : "include");
      return next;
    });
  };
  const pickRange = (value: ContributionRange) => {
    setRange(value);
    setShowAll(false);
    if (value === "custom" && range !== "custom") setCustom(dates);
  };
  const changeZone = (zone: string) => {
    const localToday = localContributionDate(now, zone);
    setTimezone(zone);
    if (range === "custom" && custom.endDate > localToday)
      setCustom((previous) => ({
        ...previous,
        endDate: localToday,
        startDate:
          previous.startDate > localToday ? localToday : previous.startDate
      }));
  };
  const exportData = (format: "csv" | "json" | "flow") => {
    if (!bounds.window) return;
    const metadata = {
      timezone,
      range: dates,
      measure: metric,
      interval,
      coverage: saved.map((ledger) => ({
        host: ledger.identity.host,
        syncedThrough: ledger.syncedThrough,
        ranges: ledger.coverage,
        blockedOrganizations: ledger.blockedOrganizations,
        status: ledger.status
      }))
    };
    const name = `contributions-${dates.startDate}-${dates.endDate}`;
    if (format === "json") {
      const records = contributionRows(
        view.filtered,
        view.identity.id,
        viewWindow,
        options
      );
      downloadFile(
        `${name}.json`,
        JSON.stringify(
          {
            ...metadata,
            ...view.data,
            records,
            authoredFlow: view.flowComplete ? view.flow : null
          },
          null,
          2
        ),
        "application/json"
      );
    } else if (format === "flow") {
      if (!view.flowComplete) return;
      downloadFile(
        `${name}-authored-flow.csv`,
        contributionCsv(
          [
            "Day",
            "Timezone",
            "Created",
            "Merged",
            "Closed unmerged",
            "Reopened",
            "Open at end"
          ],
          view.flow.days.map((day) => [
            day.date,
            timezone,
            day.created,
            day.merged,
            day.closedUnmerged,
            day.reopened,
            day.open
          ])
        ),
        "text/csv"
      );
    } else {
      const csv = contributionCsv(
        [
          "Period",
          "Timezone",
          "Measure",
          "Coverage",
          "Total",
          ...view.data.series.map((series) => bareOrg(series.label))
        ],
        view.data.buckets.map((bucket) => [
          bucket.date,
          timezone,
          metric,
          showCoverage ? "partial" : "complete",
          bucket.total,
          ...view.data.series.map((series) => bucket.values[series.key] ?? 0)
        ])
      );
      downloadFile(`${name}.csv`, csv, "text/csv");
    }
  };
  const allTableRows =
    mode === "day"
      ? [...view.data.days].reverse().map((day) => ({
          key: day.date,
          label: formatDay(day.date, true),
          total: day.total
        }))
      : mode === "repo"
        ? repos
        : view.data.totals.map((org) => ({
            ...org,
            label: bareOrg(org.label)
          }));
  const tableRows = showAll ? allTableRows : allTableRows.slice(0, 8);
  // Avg / day uses complete days only, like the stats strip: take today's
  // merges back out of each row before dividing.
  const todayByRow = new Map<string, number>();
  if (viewWindow.partialDay && mode !== "day") {
    const named = new Set(allTableRows.map((row) => row.key));
    for (const record of view.todayRecords) {
      const id = mode === "repo" ? record.repo.id : record.repo.ownerId;
      const key = named.has(id) ? id : "__other";
      todayByRow.set(key, (todayByRow.get(key) ?? 0) + 1);
    }
  }
  const rowAverage = (row: { key: string; total: number }) =>
    mode === "day" || !view.stats.completeDays
      ? "—"
      : (
          (row.total - (todayByRow.get(row.key) ?? 0)) /
          view.stats.completeDays
        ).toFixed(2);
  const orgTotal = view.orgs.reduce((total, row) => total + row.total, 0);
  const orgRows = showAllOrgs ? view.orgs : view.orgs.slice(0, 6);
  const flowValues: [string, number | string][] = [
    ["Created", view.created],
    ["Merged (by anyone)", view.authoredMerges],
    [
      viewWindow.partialDay ? "Open now" : "Open at range end",
      view.flowComplete ? view.flow.ending : "—"
    ],
    ["Closed unmerged", view.flowComplete ? view.flow.closedUnmerged : "—"]
  ];
  const activeProgress = busy ? summarizeCollectionProgress(saved) : null;
  const localThrough = gap
    ? localContributionDate(new Date(Date.parse(gap.end) - 1), timezone)
    : today;
  const localFrom = gap
    ? localContributionDate(new Date(gap.start), timezone)
    : today;
  const controlsRef = useRef<HTMLDivElement>(null);
  useControlsFit(
    controlsRef,
    [
      accounts
        .map((account) => `${account.row.host}/${account.identity?.login ?? ""}`)
        .join(),
      blocked.length,
      lostRepoCount,
      timezone,
      statusText
    ].join("|")
  );

  return (
    <main className="contributions" aria-label="Contributions">
      <div className="activity-controls" ref={controlsRef}>
        <div className="activity-controls__accounts" aria-label="Accounts">
          {accounts.map((account) => (
            <button
              type="button"
              key={account.row.host}
              className="activity-control activity-account"
              title={
                account.verified
                  ? `${account.row.host} · ${account.identity?.login}`
                  : "Connect or verify this account"
              }
              aria-pressed={account.selected}
              aria-busy={account.checking || undefined}
              onClick={() => {
                if (account.selected && !account.verified) void verify(account);
                else {
                  toggle(account);
                  setFilters(new Map());
                }
              }}
            >
              <i data-online={account.verified} />
              {account.row.host}
              <span className="activity-account__login">
                {account.identity?.login ?? account.row.account ?? "Connect…"}
              </span>
            </button>
          ))}
          {!accounts.length && !checking && (
            <button
              className="activity-control"
              type="button"
              onClick={() => void dispatch("settings:open", { page: "forges" })}
            >
              Connect GitHub…
            </button>
          )}
          {lostRepoCount > 0 && (
            <CoveragePopover
              label="Changed repository access"
              className="activity-coverage"
              button={
                <>
                  <span className="activity-coverage__long">
                    {lostRepoCount} no longer visible
                  </span>
                  <span className="activity-coverage__short">
                    {lostRepoCount} hidden
                  </span>
                </>
              }
            >
              {() => (
                <>
                  <strong>Repository access changed</strong>
                  <p>
                    Saved activity remains visible for {lostRepoCount}{" "}
                    {lostRepoCount === 1 ? "repository" : "repositories"}{" "}
                    outside the current inventory.
                  </p>
                </>
              )}
            </CoveragePopover>
          )}
          {blocked.length > 0 && (
            <CoveragePopover
              label="Partial coverage"
              className="activity-coverage"
              button={
                <>
                  <WarningGlyph size={12} />
                  <span className="activity-coverage__long">
                    {blocked.length} {blocked.length === 1 ? "org" : "orgs"}{" "}
                    not covered
                  </span>
                  <span className="activity-coverage__short">
                    {blocked.length} {blocked.length === 1 ? "org" : "orgs"}
                  </span>
                </>
              }
            >
              {(close) => (
                <>
                  <strong>Organizations need SSO authorization</strong>
                  <p>
                    {blocked.join(", ")}
                    {blockedRepos
                      ? ` · ${blockedRepos} ${blockedRepos === 1 ? "repository" : "repositories"} skipped`
                      : ""}
                  </p>
                  <p>
                    Authorize the GitHub CLI token for these organizations, then
                    retry coverage.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      if (canRefresh) {
                        close();
                        sync("retry-sso");
                      }
                    }}
                    aria-disabled={!canRefresh}
                  >
                    Retry these orgs
                  </button>
                </>
              )}
            </CoveragePopover>
          )}
        </div>
        <div className="activity-controls__view">
          <div className="usage-segmented activity-controls__range">
            <SettingsSegmented
              aria-label="Range"
              options={[...CONTRIBUTION_RANGES]}
              value={range}
              onChange={pickRange}
            />
            <select
              className="activity-control activity-range-select"
              aria-label="Range"
              value={range}
              onChange={(event) =>
                pickRange(event.target.value as ContributionRange)
              }
            >
              {CONTRIBUTION_RANGES.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </div>
          <div className="activity-controls__sync">
            <select
              className="activity-control activity-zone"
              aria-label="Time zone"
              title={timezone}
              value={timezone}
              onChange={(event) => changeZone(event.target.value)}
            >
              {zoneOptions.map((zone) => (
                <option key={zone} value={zone}>
                  {zoneLabel(zone)}
                </option>
              ))}
            </select>
            <div
              className="activity-stamp"
              data-stale={unavailable}
              role="status"
            >
              <span>
                <i />
                {statusText}
              </span>
              <small>
                {retryAt
                  ? `Resets ${clock.format(new Date(retryAt))}`
                  : activeProgress
                    ? formatProgressStamp(activeProgress)
                    : initialCollection
                      ? "Finding repos…"
                      : unavailable
                        ? "Updates paused"
                        : "Auto-updates while open"}
              </small>
            </div>
            {!connected && !checking && !retryAt ? (
              <button
                type="button"
                className="activity-control"
                onClick={() => {
                  if (
                    selected.length &&
                    selected.some((account) => account.row.enabled)
                  )
                    selected.forEach((account) => void verify(account));
                  else void dispatch("settings:open", { page: "forges" });
                }}
              >
                {saved.length ? "Reconnect" : "Connect…"}
              </button>
            ) : (
              <div className="activity-split">
                <button
                  className="activity-control activity-refresh"
                  type="button"
                  aria-busy={busy || undefined}
                  aria-disabled={busy || !canRefresh}
                  onClick={() => {
                    if (!busy && canRefresh) sync("refresh");
                  }}
                >
                  <RefreshGlyph size={13} />
                  {idleResume ? "Resume" : "Refresh"}
                </button>
                <ActivityMenu
                  label="Refresh options"
                  unavailable={!busy && !canRefresh}
                  items={busy ? [
                    {
                      type: "item",
                      label: "Stop this pass",
                      hint: "Keep what was read; the next sync resumes it",
                      onSelect: () => void cancel()
                    }
                  ] : [
                    {
                      type: "item",
                      label: "Refresh today",
                      hint: "Read changes since the last sync",
                      onSelect: () => sync("refresh")
                    },
                    {
                      type: "item",
                      label: "Re-check the last 7 days",
                      hint: "Re-read the recent days for late activity",
                      onSelect: () => sync("recheck")
                    },
                    { type: "sep" },
                    {
                      type: "item",
                      label: "Rebuild everything…",
                      hint: "Collect the saved range from scratch",
                      onSelect: () =>
                        setConfirm({
                          title: "Rebuild contributions?",
                          description:
                            "Collect the saved range again for the selected accounts. This can take several minutes.",
                          label: "Rebuild",
                          run: () => sync("rebuild")
                        })
                    }
                  ]}
                />
              </div>
            )}
          </div>
        </div>
        {range === "custom" && (
          <div className="activity-controls__custom">
            <label>
              From
              <input
                type="date"
                className="activity-control"
                max={today}
                value={custom.startDate}
                onChange={(event) =>
                  setCustom({ ...custom, startDate: event.target.value })
                }
              />
            </label>
            <label>
              To
              <input
                type="date"
                className="activity-control"
                max={today}
                value={custom.endDate}
                onChange={(event) =>
                  setCustom({ ...custom, endDate: event.target.value })
                }
              />
            </label>
          </div>
        )}
      </div>

      {bounds.error && (
        <div role="alert" className="activity-banner">
          {bounds.error}
        </div>
      )}
      {initialCollection && (
        <div
          className="activity-banner activity-banner--collecting"
          role="status"
        >
          <div>
            <strong>Collecting your last 90 days.</strong>{" "}
            {activeProgress
              ? formatProgressBanner(activeProgress)
              : "Activity appears as it arrives."}
          </div>
          {activeProgress &&
          activeProgress.total !== null &&
          activeProgress.total > 0 ? (
            <progress
              value={activeProgress.completed}
              max={activeProgress.total}
              aria-label={formatProgressBanner(activeProgress)}
            />
          ) : (
            <progress aria-label="Collecting contributions" />
          )}
        </div>
      )}
      {gap && !initialCollection && (
        <div className="activity-banner" role="status">
          <div>
            <strong>Saved history is incomplete.</strong> Fill in{" "}
            {formatDay(localFrom, true)} – {formatDay(localThrough, true)}?
          </div>
          <button
            type="button"
            className="activity-control activity-control--primary"
            aria-disabled={!canRefresh}
            onClick={() => {
              // During a top-up the backfill queues behind it.
              if (!canRefresh) return;
              setConfirm({
                title: "Backfill this range?",
                description: `Collect missing activity for ${formatDay(localFrom, true)} – ${formatDay(localThrough, true)}.`,
                label: "Backfill",
                run: () => sync("backfill", gapBounds)
              });
            }}
          >
            Backfill
          </button>
        </div>
      )}
      {(error || unavailable) && (
        <div className="activity-banner" role="status">
          <div>
            <strong>
              {error
                ? "Accounts unavailable"
                : retryAt
                  ? "Rate limited"
                  : "Sync unavailable"}
            </strong>
            {error
              ? ` · ${error}`
              : retryAt
                ? ` · Auto-refresh resumes after ${clock.format(new Date(retryAt))}.`
                : saved.length
                  ? " · Showing saved activity."
                  : " · Check your connection and CLI sign-in."}
          </div>
          {problems.length > 0 && (
            <details>
              <summary>Details</summary>
              <p>{problems[0]}</p>
            </details>
          )}
        </div>
      )}

      {bounds.window && (
        <section
          className="activity-section usage-overview"
          aria-labelledby="contributions-overview"
        >
          <div className="activity-section__header">
            <h2 id="contributions-overview">Overview</h2>
            <div className="usage-overview__filters">
              {[...filters].map(([id, filter]) => (
                <button
                  type="button"
                  className="activity-control activity-filter"
                  key={id}
                  onClick={() =>
                    setFilters((previous) => {
                      const next = new Map(previous);
                      next.delete(id);
                      return next;
                    })
                  }
                >
                  {filter === "include" ? "Include" : "Exclude"}{" "}
                  {view.orgs.find((org) => org.id === id)?.name ?? "org"}{" "}
                  <span aria-hidden="true">×</span>
                </button>
              ))}
              {filters.size > 1 && (
                <button
                  type="button"
                  className="activity-link"
                  onClick={() => setFilters(new Map())}
                >
                  Clear filters
                </button>
              )}
            </div>
            <div className="usage-segmented activity-measures">
              <SettingsSegmented
                aria-label="Measure"
                options={[...measures]}
                value={metric}
                onChange={setMetric}
              />
            </div>
          </div>
          <div className="usage-overview__body">
            <div className="usage-overview__summary">
              <div className="usage-overview__figure">
                <strong>{view.data.total.toLocaleString()}</strong>
                <span>
                  {metric === "merged" ? "merged by me" : "my PRs merged"} ·{" "}
                  {rangeTitle(range)}
                  {showCoverage && <em> · partial</em>}
                </span>
              </div>
              {orgRows.map((org) => (
                <button
                  className="usage-overview__org"
                  type="button"
                  key={org.id}
                  data-filter={filters.get(org.id)}
                  aria-label={`${org.name}, ${org.total} PRs, ${filters.get(org.id) ?? "unfiltered"}. Click to ${filters.get(org.id) === "include" ? "exclude" : filters.get(org.id) === "exclude" ? "reset" : "include"}.`}
                  onClick={() => onOrg(org.id)}
                >
                  <i style={{ background: colors.get(org.id) }} />
                  <span className="usage-overview__org-name" title={org.name}>
                    {org.name} <small>{org.kind}</small>
                  </span>
                  <b>{org.total.toLocaleString()}</b>
                  <span className="usage-overview__org-share">
                    <span className="activity-track">
                      <i
                        style={{
                          width: `${(org.total / Math.max(1, orgTotal)) * 100}%`,
                          background: colors.get(org.id)
                        }}
                      />
                    </span>
                    <small>
                      {Math.round((org.total / Math.max(1, orgTotal)) * 100)}%
                    </small>
                  </span>
                </button>
              ))}
              {view.orgs.length > 6 && (
                <button
                  type="button"
                  className="activity-link"
                  onClick={() => setShowAllOrgs((value) => !value)}
                >
                  {showAllOrgs
                    ? "Show fewer organizations"
                    : `Show all ${view.orgs.length} organizations`}
                </button>
              )}
              {!orgRows.length && (
                <p className="activity-empty">
                  {initialCollection || checking
                    ? "Waiting for activity…"
                    : !selected.length
                      ? "Select an account to see its activity."
                      : saved.length
                        ? "No matching activity in this range."
                        : "Connect an account to collect activity."}
                </p>
              )}
            </div>
            <ContributionChart
              data={view.data}
              window={viewWindow}
              accounts={saved}
              options={options}
              collect={initialCollection || checking}
              clock={clock}
              colors={colors}
            />
          </div>
          <div
            className="usage-overview__stats"
            aria-label="Activity statistics"
          >
            <button
              type="button"
              className="usage-overview__stat usage-overview__stat--today"
              onClick={() => pickRange("today")}
            >
              <span>Today so far</span>
              <strong>{view.todayRecords.length}</strong>
              <small>
                {syncText
                  ? `${unavailable ? "as of" : "by"} ${syncText} · `
                  : ""}
                Typical by now {view.typical?.toFixed(1) ?? "—"}
              </small>
            </button>
            <div className="usage-overview__stat">
              <span>Avg / day</span>
              <strong>{view.stats.average?.toFixed(1) ?? "—"}</strong>
              <small>{coverageText}</small>
            </div>
            <div className="usage-overview__stat">
              <span>Active days</span>
              <strong>
                {view.stats.active}
                <em> / {view.stats.completeDays}</em>
              </strong>
              <small>{beforeToday}</small>
            </div>
            <div className="usage-overview__stat">
              <span>Busiest day</span>
              <strong>{view.stats.busiest?.total ?? "—"}</strong>
              <small>
                {view.stats.busiest
                  ? `${formatDay(view.stats.busiest.date)} · ${beforeToday}`
                  : "No complete day with activity"}
              </small>
            </div>
            <div className="usage-overview__stat">
              <span>Best streak</span>
              <strong>
                {view.stats.longest}{" "}
                <em>{view.stats.longest === 1 ? "day" : "days"}</em>
              </strong>
              <small>
                {view.stats.streakEnd
                  ? `Ended ${formatDay(view.stats.streakEnd)} · ${beforeToday}`
                  : beforeToday}
              </small>
            </div>
          </div>
        </section>
      )}

      {bounds.window && (
        <section
          className="activity-section"
          aria-labelledby="contributions-breakdown"
        >
          <div className="activity-section__header">
            <h2 id="contributions-breakdown">
              {range === "today" ? "Today’s activity" : "Breakdown"}
            </h2>
            <div className="activity-section__actions">
              {range !== "today" && (
                <SettingsSegmented
                  aria-label="Breakdown"
                  options={[...breakdownModes]}
                  value={mode}
                  onChange={(mode) => {
                    setMode(mode);
                    setShowAll(false);
                  }}
                />
              )}
              <ActivityMenu
                label="Share"
                text="Share…"
                unavailable={!saved.length}
                items={[
                  {
                    type: "item",
                    label: "Share image…",
                    onSelect: () => setSharing(true)
                  },
                  {
                    type: "item",
                    label: "Export CSV",
                    onSelect: () => exportData("csv")
                  },
                  {
                    type: "item",
                    label: "Export JSON",
                    onSelect: () => exportData("json")
                  },
                  ...(view.flowComplete
                    ? [
                        {
                          type: "item" as const,
                          label: "Export author flow CSV",
                          onSelect: () => exportData("flow")
                        }
                      ]
                    : [])
                ]}
              />
            </div>
          </div>
          {range === "today" ? (
            view.todayRecords.length ? (
              <ol className="activity-feed">
                {[...view.todayRecords]
                  .sort(
                    (a, b) => Date.parse(b.mergedAt!) - Date.parse(a.mergedAt!)
                  )
                  .map((record) => (
                    <li key={`${record.repo.id}/${record.id}`}>
                      <time dateTime={record.mergedAt!}>
                        {clock.format(new Date(record.mergedAt!))}
                      </time>
                      <i
                        style={{ background: colors.get(record.repo.ownerId) }}
                      />
                      <span>
                        <b>{record.repo.path}</b>{" "}
                        <small>#{record.number}</small>
                      </span>
                      <small>
                        {record.author === view.identity.id
                          ? "My PR merged"
                          : "Merged by me"}
                      </small>
                    </li>
                  ))}
              </ol>
            ) : (
              <p className="activity-empty">No matching merges today.</p>
            )
          ) : (
            <>
              <table className="activity-breakdown">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>
                      {mode === "org"
                        ? "Namespace"
                        : mode === "repo"
                          ? "Repository"
                          : "Day"}
                    </th>
                    <th>PRs</th>
                    {mode !== "day" && <th>Avg / day</th>}
                    <th>Share</th>
                  </tr>
                </thead>
                <tbody>
                  {tableRows.map((row, index) => (
                    <tr key={row.key}>
                      <td>{index + 1}</td>
                      <th scope="row">
                        {row.label}
                        <span className="activity-track">
                          <i
                            style={{
                              width: `${(row.total / Math.max(1, view.data.total)) * 100}%`,
                              background: colors.get(row.key) ?? "var(--accent)"
                            }}
                          />
                        </span>
                      </th>
                      <td>{row.total.toLocaleString()}</td>
                      {mode !== "day" && <td>{rowAverage(row)}</td>}
                      <td>
                        {Math.round(
                          (row.total / Math.max(1, view.data.total)) * 100
                        )}
                        %
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!tableRows.length && (
                <p className="activity-empty">
                  No matching activity in this range.
                </p>
              )}
              {allTableRows.length > 8 && (
                <button
                  type="button"
                  className="activity-link"
                  onClick={() => setShowAll((value) => !value)}
                >
                  {showAll ? "Show fewer" : `Show all ${allTableRows.length}`}
                </button>
              )}
            </>
          )}
        </section>
      )}

      <section className="activity-section activity-flow">
        <div className="activity-section__header">
          <h2>Authored flow</h2>
          <small>Your PRs · {rangeTitle(range)}</small>
        </div>
        <dl>
          {flowValues.map(([name, value]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{value.toLocaleString()}</dd>
            </div>
          ))}
        </dl>
        {!view.flowComplete && (
          <p className="activity-empty">
            Open and closed totals need complete PR histories.
          </p>
        )}
        <details className="activity-about">
          <summary>
            About these numbers{" "}
            <small>Coverage, attribution, and saved data</small>
          </summary>
          <p>
            Merge activity uses GitHub’s recorded merge actor and time for
            repositories visible to your account. Authored activity uses the
            verified author ID, including PRs merged by other people. Days and
            hourly activity use the selected time zone.
          </p>
          <p>
            Today counts toward the total. Averages, active days, busiest day,
            and streaks use collected, complete days. Typical by now uses the
            last 30 complete days with coverage and compares activity up to the
            same local time.
          </p>
          <p>
            The local ledger keeps 400 days of PR metadata. Author flow also
            uses older open and closed PRs for its starting balance. Incomplete
            histories can show observed creations and merges while leaving stock
            totals unavailable.
          </p>
          {saved.map((ledger) => (
            <p key={ledger.identity.host}>
              {ledger.identity.host} · {ledger.records.length.toLocaleString()}{" "}
              saved PRs
              {ledger.coveredFrom
                ? ` · coverage from ${formatDay(localContributionDate(new Date(ledger.coveredFrom), timezone), true)}`
                : ""}
            </p>
          ))}
          <button
            type="button"
            className="activity-control"
            aria-disabled={!saved.length || busy}
            onClick={() => {
              if (!saved.length || busy) return;
              setConfirm({
                title: "Clear saved contributions?",
                description:
                  "Remove the local contribution history for the selected accounts.",
                label: "Clear saved data",
                run: () => void clear()
              });
            }}
          >
            Clear saved data…
          </button>
        </details>
      </section>
      {sharing && bounds.window && (
        <ShareImageDialog
          profileId={profileId}
          snapshot={{
            identity: view.identity,
            records: view.filtered,
            window: bounds.window
          }}
          options={options}
          partialCoverage={showCoverage}
          onClose={() => setSharing(false)}
        />
      )}
      {confirm && (
        <Confirmation prompt={confirm} onClose={() => setConfirm(undefined)} />
      )}
    </main>
  );
}
