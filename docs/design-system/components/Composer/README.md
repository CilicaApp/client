# Composer

The composer is the assistant's input box.

**Anatomy**, top to bottom:

1. **Chips** for what the next message points at: the selected text (`cilica-glow-soft`), mentions and attachments. Each has a small remove button. The row is absent when there are none.
2. **The field**: multiline, grows to 8 lines.
3. **A status line**, only while dictating: moving bars in `cilica-glow` and the model that is listening. A cloud model adds "Uses your key and may cost." in `warning`.
4. **The tool row**: attach (+), mention (@), dictate (mic), then two pills (what Cilica may do in this conversation; the model, only when more than one is set up), then the round Send (`accent`).

`+` is for things from outside Cilica (an image, a text file, a screenshot of a window). `@` is for things already in it (a note, a person, a category, this transcript); typing `@` in the field opens the same menu above the box and the field keeps focus (↑ ↓ to move, ↩ or Tab to pick, Esc to close).

**Send** has three states: idle (35% opacity, nothing typed), ready, and Stop (`ink` fill, square glyph) while Cilica works with nothing typed. On send the arrow flies up and comes back. With words typed while Cilica works, Send queues them: they wait above the box as "Next" and go when the turn ends.

**Working**: a short light travels around the composer edge (conic gradient in `cilica-glow`, 2.4s per lap). Esc stops.

**Above the box**: quick actions for the selected text (ghost chips that spring in, `bouncy`, 30ms apart) and the queue.

↩ sends, ⇧↩ adds a line, ⌘J focuses the composer from anywhere.
