/**
 * Lucide icons as SVG markup, for DOM that ProseMirror owns (node views, widgets) where React
 * doesn't render. Plain strings from lucide's own path data (ISC), so they draw the same
 * whenever and wherever they are made, a note's first render included. Same look as `Icon`:
 * 24px grid, round caps and joins, `currentColor`, sized by `.nt-ico` / `.nt-ico-sm`.
 */
const PATHS = {
  arrowDown: ["M12 5v14", "m19 12-7 7-7-7"],
  arrowUp: ["m5 12 7-7 7 7", "M12 19V5"],
  chevronDown: ["m6 9 6 6 6-6"],
  cornerDownLeft: ["M20 4v7a4 4 0 0 1-4 4H4", "m9 10-5 5 5 5"],
  listFilter: ["M2 5h20", "M6 12h12", "M9 19h6"],
  plus: ["M5 12h14", "M12 5v14"],
} as const;

export type DomIcon = keyof typeof PATHS;

export function iconMarkup(icon: DomIcon): string {
  const paths = PATHS[icon].map((d) => `<path d="${d}"/>`).join("");
  return `<svg class="nt-ico nt-ico-sm" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}
