# Chip

Chips are small pills for metadata and status.

- Neutral (`fill-press`, `ink-2`): date, duration, people, model name.
- `nt-chip-accent`: category and the selected context in the composer.
- `nt-chip-rec`: Recording (with a 6px breathing dot).
- `nt-chip-success`, `nt-chip-warning`: status, always with an icon.

Interactive chips are `<button>`s and darken one step on hover. Never put more than one icon in a chip.

**Pills in a note** (`ui/pills.css`) are chips set inside a line of text: the same ground, tones and 550 12px type, but 22px tall with 12px icons and 7–8px sides so they sit in the line without crowding it. A moment (`[22:48]`) is neutral with a leading transcript icon and its time in Geist Mono at 11px, which matches Inter at 12px by eye. A due date takes the tone of its urgency: neutral with a calendar, `warning` with a clock (today, tomorrow), `danger` with an alert (overdue), `success` with a tick (done). Its prefix ("Due", "Overdue") is quieter than the date. The 10px chevron says it opens a menu and is the one allowed second glyph. On hover a pill darkens one step and lifts 1px, and its icon tips, turns or rings once; it never scales. A press settles to 97%. Selected in the editor, a pill takes an `accent-soft` wash over its ground, as a selected `[[link]]` does; it never takes a focus ring.
