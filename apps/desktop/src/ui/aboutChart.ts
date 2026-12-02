/** The shapes behind About this note's two charts, as SVG path data. Pure, so they can be tested. */

/** A note's size at one moment: `at` in ms, and the two layers stacked on each other. */
export interface GrowthSample {
  at: number;
  lower: number;
  upper: number;
}

export interface GrowthShape {
  /** The lower layer, from the baseline up. */
  lowerArea: string;
  /** The upper layer, sitting on the lower one. Empty when it never has anything. */
  upperArea: string;
  /** The top edge of both layers together. */
  outline: string;
  /** Where a moment falls along the chart, and how high the top edge is there. */
  place(at: number): { x: number; y: number };
}

const n = (v: number) => Number(v.toFixed(1));

/**
 * A stacked area over time. X follows the clock from the first sample to the last, so a week of
 * nothing is a flat stretch; Y runs from 0 to the tallest total, with `headroom` kept clear above.
 */
export function growthShape(
  samples: readonly GrowthSample[],
  width: number,
  height: number,
  headroom = 8,
): GrowthShape {
  const first = samples[0]?.at ?? 0;
  const last = samples[samples.length - 1]?.at ?? first;
  const span = Math.max(1, last - first);
  const tallest = Math.max(1, ...samples.map((s) => s.lower + s.upper));
  const x = (at: number) => n(((Math.min(Math.max(at, first), last) - first) / span) * width);
  const y = (v: number) => n(height - (v / tallest) * (height - headroom));

  const lower = samples.map((s) => `${n(x(s.at))} ${y(s.lower)}`);
  const top = samples.map((s) => `${n(x(s.at))} ${y(s.lower + s.upper)}`);
  const anyUpper = samples.some((s) => s.upper > 0);

  const place = (at: number) => {
    // The top edge at `at`, between the two samples around it
    let before = samples[0];
    let after = samples[samples.length - 1];
    for (const s of samples) {
      if (s.at <= at) before = s;
      if (s.at >= at) {
        after = s;
        break;
      }
    }
    if (!before || !after) return { x: 0, y: height };
    const gap = after.at - before.at;
    const t = gap > 0 ? (at - before.at) / gap : 1;
    const total = (s: GrowthSample) => s.lower + s.upper;
    return { x: n(x(at)), y: y(total(before) + (total(after) - total(before)) * t) };
  };

  if (samples.length === 0) return { lowerArea: "", upperArea: "", outline: "", place };
  return {
    lowerArea: `M0 ${height} L${lower.join(" L")} L${width} ${height}Z`,
    upperArea: anyUpper ? `M${top.join(" L")} L${[...lower].reverse().join(" L")}Z` : "",
    outline: `M${top.join(" L")}`,
    place,
  };
}

/**
 * One speaker's share of a meeting as a filled ridge: their speaking time per slice, lightly
 * smoothed so a single short line doesn't spike, scaled against `tallest` (the busiest slice of
 * anyone, after smoothing).
 */
export function ridgePath(
  bins: readonly number[],
  tallest: number,
  width: number,
  height: number,
): string {
  const smooth = smoothed(bins);
  if (smooth.length === 0) return "";
  const top = Math.max(1, tallest);
  const y = (v: number) => n(height - (v / top) * (height - 4));
  const step = width / smooth.length;
  const points = smooth.map((v, i) => `${n((i + 0.5) * step)} ${y(v)}`);
  return `M0 ${height} L0 ${y(smooth[0] ?? 0)} L${points.join(" L")} L${width} ${y(smooth[smooth.length - 1] ?? 0)} L${width} ${height}Z`;
}

/** Each value averaged with its neighbours (a quarter each side). */
export function smoothed(bins: readonly number[]): number[] {
  return bins.map((v, i) => {
    const before = bins[i - 1] ?? v;
    const after = bins[i + 1] ?? v;
    return before * 0.25 + v * 0.5 + after * 0.25;
  });
}
