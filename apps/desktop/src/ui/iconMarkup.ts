/**
 * Lucide icons as SVG markup, for DOM that ProseMirror owns (node views, widgets) where React
 * doesn't render. Plain strings from lucide's own path data (ISC), so they draw the same
 * whenever and wherever they are made, a note's first render included. Same look as `Icon`:
 * 24px grid, round caps and joins, `currentColor`, sized by `.nt-ico` / `.nt-ico-sm`.
 */
const PATHS = {
  arrowDown: ["M12 5v14", "m19 12-7 7-7-7"],
  arrowUp: ["m5 12 7-7 7 7", "M12 19V5"],
  calendar: [
    "M8 2v4",
    "M16 2v4",
    "M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z",
    "M3 10h18",
  ],
  captions: [
    "M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z",
    "M7 15h4M15 15h2M7 11h2M13 11h4",
  ],
  check: ["M20 6 9 17l-5-5"],
  chevronDown: ["m6 9 6 6 6-6"],
  circleAlert: ["M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20z", "M12 8v4", "M12 16h.01"],
  clock: ["M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20z", "M12 6v6l4 2"],
  cornerDownLeft: ["M20 4v7a4 4 0 0 1-4 4H4", "m9 10-5 5 5 5"],
  listFilter: ["M2 5h20", "M6 12h12", "M9 19h6"],
  plus: ["M5 12h14", "M12 5v14"],
} as const;

export type DomIcon = keyof typeof PATHS;

/** The icon's SVG. `className` adds classes, such as a hover motion (`nt-i-tip`). */
export function iconMarkup(icon: DomIcon, className?: string): string {
  const paths = PATHS[icon].map((d) => `<path d="${d}"/>`).join("");
  return `<svg class="nt-ico nt-ico-sm${className ? ` ${className}` : ""}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
}
