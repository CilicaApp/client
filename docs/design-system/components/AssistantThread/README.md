# AssistantThread

The assistant thread shows the conversation in the right panel as a column of turns.

- **Your turns** are `fill-press` bubbles, right-aligned, max 85% width, with a tight bottom-right corner. What the message pointed at (selected text, mentions, attachments) sits above its words as quiet `ink-3` lines with a left rule.
- **Cilica's replies** are plain text on the panel, no bubble, no avatar. Citations link to the note and timecode they came from.
- **The work line**: one per turn. Live, it is a working icon and a shimmering label that changes with each step ("Reading “Q3 planning sync”…", "Thinking…", "Writing…"). Done, it folds into a receipt ("Searched your notes, read 2 notes · 6 s") with a tick; pressing it lists every step, and a step opens to its details.
- **Under an answer**: "From" chips for the notes it read, a row of icon buttons (Copy, Add to this note, Keep, Try again), ghost chips that reshape it (Shorter, As a checklist) and up to two follow-ups.
- **Turn rail**: one 2px tick per question on the right edge; the tick for the turn in view is longer and `ink`. Hovering a tick shows the question on strong glass; pressing it goes there.
- **Latest**: the glass jump chip, shown when the answer has grown past the fold.

## Working icons

Seven small drawings (`WorkingIcon`): thinking (the ridgeline, Cilica's mark), reading, searching, writing, transcript, people, sorting. Still, they take `currentColor` at 1.75 stroke like any icon. Live, they turn `cilica-glow` and loop. They are the only place besides the composer's edge where the glow colour appears. The ridgeline also sits in the panel's title and animates while Cilica works.

## Sending and streaming

- **Send**: the new turn is pinned to the top of the view. The bubble flies up from the composer to its place and the earlier turns slide away, both on `smooth`. The answer then grows downwards into empty space; the page does not scroll under you.
- **Paced fade**: an answer's words arrive at a steady pace (about one every 34ms, faster when the model runs far ahead) and each fades in over 480ms where it lands. No rise, no bounce: you are reading it.
- **Reduce motion**: no flight, no slide; words appear as they arrive.

## While Cilica works

- A running step names what it is touching ("Reading “Q3 planning sync”").
- A soft halo (`nt-cilica-glow`) breathes under the composer and a light laps its edge. Neither sits behind thread text; the halo is off under Reduce transparency.
- Citations with a time render as a receipt: the title opens the note, the time chip opens the transcript at that moment. The chip only appears when the note still has that part of its transcript.
- In the note, the one section being edited is washed `cilica-glow-soft` and labelled "Cilica is editing", then "Waiting for your answer" while a suggestion waits (`CilicaMarker`). Reading marks nothing.

## Conversations menu

The panel's title is a button; it opens a strong-glass menu the width of the panel: a search field, New conversation, then sections (This conversation, Working now, Recent, Kept). A row is a title, when it was last active, its last reply on one line and a quiet line under that ("6 messages · clears in 4 days", `warning` on the last day). Delete shows on hover or focus and takes the place of the time.

## At rest

Cilica's mark at 36px, "What are we working on?" in the serif, and one suggested prompt in a ghost pill. Every 3 seconds the line lifts away (170ms) and the next rises word by word (30ms apart, `smooth`) while the pill springs to its width. It holds still under the pointer. Dots under it show which prompt is up.
