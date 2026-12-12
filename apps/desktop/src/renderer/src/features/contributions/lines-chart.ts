import {
  contributionScaleCut,
  contributionTickStep,
  type ContributionBucket
} from "@pwrgit/shared";

export type ScaleCut = NonNullable<ReturnType<typeof contributionScaleCut>>;

/** Pixel heights of the diverging Lines chart. */
export const LINES_PLOT = {
  /** The linear part when nothing is cut. */
  full: 156,
  /** The linear part when either side is cut; the bands add on top. */
  linear: 108,
  gap: 18,
  upperBand: 30,
  lowerBand: 20
} as const;

export type LinesGeometry = {
  step: number;
  /** Tick steps above and below zero. */
  up: number;
  down: number;
  /** Pixels per step in the linear part. */
  px: number;
  /** Distance from the plot's bottom edge to the zero line. */
  zero: number;
  height: number;
  upCut: ScaleCut | null;
  downCut: ScaleCut | null;
  /** Height above zero for a cumulative additions value. */
  add: (value: number) => number;
  /** Depth below zero for a cumulative deletions value. */
  del: (value: number) => number;
};

/**
 * Additions rise from zero and deletions hang below it on one linear step.
 * When a side has a few giants (`contributionScaleCut`), its linear part ends
 * at the largest ordinary value, a gap marked ≈ follows, and the giants share
 * a short band above it. Values inside the gap only occur part-way up a
 * stacked giant, so they are spread across the gap, which the chart hides.
 * A cut is kept only when its giants are past the side's top tick.
 */
export function linesGeometry(
  buckets: readonly Pick<ContributionBucket, "added" | "deleted">[],
  cutScale: boolean
): LinesGeometry {
  const adds = buckets.map((bucket) => bucket.added);
  const dels = buckets.map((bucket) => bucket.deleted);
  let upCut = cutScale ? contributionScaleCut(adds) : null;
  let downCut = cutScale ? contributionScaleCut(dels) : null;
  const scale = () => {
    const upMax = upCut ? upCut.lowerMax : Math.max(0, ...adds);
    const downMax = downCut ? downCut.lowerMax : Math.max(0, ...dels);
    const step = contributionTickStep(Math.max(1, upMax, downMax));
    return {
      step,
      up: Math.max(1, Math.ceil(upMax / step)),
      down: downMax > 0 ? Math.max(1, Math.ceil(downMax / step)) : 0
    };
  };
  let { step, up, down } = scale();
  // The other side's step can be big enough that a side's giants fit under
  // its top tick; a cut there would lift them over a larger label. Dropping
  // one cut can grow the step, so check again until neither changes.
  for (;;) {
    const dropUp = upCut !== null && upCut.upperMin <= up * step;
    const dropDown = downCut !== null && downCut.upperMin <= down * step;
    if (!dropUp && !dropDown) break;
    if (dropUp) upCut = null;
    if (dropDown) downCut = null;
    ({ step, up, down } = scale());
  }
  const linear = upCut || downCut ? LINES_PLOT.linear : LINES_PLOT.full;
  const px = linear / (up + down);
  const downExtra = downCut ? LINES_PLOT.gap + LINES_PLOT.lowerBand : 0;
  const upExtra = upCut ? LINES_PLOT.gap + LINES_PLOT.upperBand : 0;
  const map =
    (cut: ScaleCut | null, steps: number, band: number) => (value: number) => {
      // The linear part runs to the top tick, past the largest ordinary value.
      const top = steps * px,
        linearMax = steps * step;
      if (!cut || value <= linearMax) return (value / step) * px;
      if (value < cut.upperMin)
        return (
          top +
          ((value - linearMax) / (cut.upperMin - linearMax)) * LINES_PLOT.gap
        );
      const range = cut.upperMax - cut.upperMin;
      return (
        top +
        LINES_PLOT.gap +
        (range ? (value - cut.upperMin) / range : 1) * band
      );
    };
  return {
    step,
    up,
    down,
    px,
    zero: downExtra + down * px,
    height: linear + upExtra + downExtra,
    upCut,
    downCut,
    add: map(upCut, up, LINES_PLOT.upperBand),
    del: map(downCut, down, LINES_PLOT.lowerBand)
  };
}

const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1
});
/** Whole numbers below 10,000, compact (`25k`, `1.2M`) above. */
export const formatLines = (value: number, short = false) =>
  short || Math.abs(value) >= 10_000
    ? compact.format(value).replace("K", "k")
    : value.toLocaleString("en-US");

/** GitHub-style five blocks: additions first, by share of churn. */
export function diffBlocks(added: number, deleted: number) {
  const churn = added + deleted;
  if (!churn) return { added: 0, deleted: 0, empty: 5 };
  const green = Math.round((5 * added) / churn);
  return { added: green, deleted: 5 - green, empty: 0 };
}
