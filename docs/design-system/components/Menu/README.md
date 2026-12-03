# Menu

Menus list actions for a selection: context menus, the More button, dropdowns.

**Layout**: min 220px, `radius-lg`, `glass-fill-strong`, 4px padding, 30px items with concentric `radius-lg - 4px` corners. Separators are 0.5px `line-strong`. Shortcuts align right.

**Motion**: opens from the pointer or trigger (`--origin`, Radix gives `--radix-dropdown-menu-content-transform-origin`), scaling 0.94 → 1 with `--spring-snappy`. Item highlight changes instantly (80ms): menus are read by moving through them fast.

Destructive items go last, after a separator, in `danger`.

**Colour row** (`ContextMenuSwatches` in a context menu, `MenuSwatches` in a dropdown: a category's Colour): a heading that names the colour under the pointer (or the one picked), then "No colour" (a slashed ring) and the eight `speaker-N` circles at 18px. The picked one wears the same 2px ring as the Saved person swatches; the highlighted one grows to 1.15 with `--spring-snappy`. The circles grow in one after another (14ms apart) as the menu opens. Each is a radio item, so ↑/↓ walk through them and picking one closes the menu.
