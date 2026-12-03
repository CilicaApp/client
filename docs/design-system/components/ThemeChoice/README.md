# ThemeChoice

The theme picker in Settings › Appearance: a radio group of cards (`ThemeChoices`, `ThemeChoice` in `src/ui/ThemeChoice.tsx`), one per theme in `src/app/theme/themes.ts`. Picking a card applies the theme at once. Light or dark is not a card: it is the Light or dark row above the picker (Auto, Light, Dark), and every theme answers it.

**The card is the preview.** Each card is a 16:10 miniature window carrying its theme's `data-theme` and `data-look`, so every colour in it comes from that theme's own tokens: a sidebar strip on `bg-sunken` with one `accent-soft` row, a title in `ink`, three lines in `ink-4` and a small `accent` pill at the foot. A scene theme paints its scene (`SceneArt`, still, one scene pixel per CSS pixel) under the same `scene-dim` wash, veil and panel wash as the real window. Every card is painted as its theme is under the Light or dark setting, so switching that setting repaints the whole picker. Plain on Auto shows Light on the left half and Dark on the right.

**States.** Rest: a 0.5px `line-strong` edge. Hover: `shadow-sm`. Press: scale 0.97, released on `--spring-snappy`. Selected: a 2px `bg-raised` gap and a 2px `accent-text` ring, with the name in `ink`. Keyboard focus: the `--focus` ring on the preview. Names sit under the card in `label` size, sentence case.

**Shelves.** The cards sit on two shelves (`ThemeShelf`), each under an uppercase `caption` label in `ink-3` with one line on what its themes have in common: **Still** (Plain, then the landscapes that stay as they are) and **Living** (a landscape that changes with the hour, the month or your notes). Keep the shelves balanced: Plain and six landscapes still, four living today.

**Living cards.** A living theme has no tokens of its own, so its card wears the look the theme has right now (`resolveTheme`) and its scene is told the same things as the real window (`live`): this hour's sun, this season, these notes. Under the name, one `ink-3` line says what it follows ("Follows the clock"), beside a 5px dot in `scene-tint`.

**Layout.** Shelves stack with `space-5` between them; within a shelf, `repeat(auto-fill, minmax(136px, 1fr))` with `space-3` gaps, under the Theme row's description.
