/** The shape behind a meeting's Who spoke when chart, as SVG path data. Pure, so it can be tested. */

const n = (v: number) => Number(v.toFixed(1));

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
