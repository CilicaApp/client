# Cilica build spec

> v0.2, 11 Nov 2026. Source of truth for behaviour. The design system (docs/design-system/) is the source of truth for look and motion; where the two disagree on visuals (for example toast position), the design system wins.

A local-first desktop notes app with an AI assistant and a meeting summariser. The assistant can read and edit every note; the summariser records calls without a bot, transcribes them on-device with speaker labels and writes them up as notes. This page is the brief for agents designing and building it.

- Tauri 2 + Rust core
- macOS 14.4+ · Windows 10/11 · Linux (PipeWire)

- Local-first SQLite
- Records system + mic audio

## Decisions on the open questions

| Question | Decision |
| --- | --- |
| UI framework | **Tauri 2**: all logic in Rust crates, UI in React + TypeScript in the OS webview. Pure-Rust UIs (GPUI, Iced, Slint, Dioxus native) would mean building a rich Markdown editor, drag and drop, blur and spring animation from scratch. Tauri keeps the binary small (no bundled Chromium) and gives native window vibrancy through `window-vibrancy`. Anarlog uses the same split. |
| Meeting audio capture | Capture **two streams**, never integrate with Zoom: the **mic** (you) and **system output** (everyone else). This is app-agnostic, so Zoom, Meet, Teams, WhatsApp and Slack all work with no bot. Per-OS APIs are in Audio capture. |
| Claude subscription | Anarlog does not handle Claude tokens. It runs the user's installed `claude` CLI headless (`claude -p --output-format stream-json`), so Claude Code's own login is used. Copy that as an opt-in **Claude Code bridge**, but make API key the default. Anthropic's 2026 terms limit subscription use to Claude Code and claude.ai, so label the bridge experimental. See Providers. |
| AI guardrails | Adopt all six ideas, arranged as **permission tiers**: reads run freely, additive writes apply with undo, edits show a diff, destructive actions need confirmation. Everything is versioned, soft-deleted and logged. Add transcript prompt-injection isolation. See Guardrails. |
| Bottom sidebar | Listening toggle, Scheduled tasks, Saved people, AI activity, Trash, Settings. |
| Speech-to-text | **Local Whisper** (whisper.cpp) is the default engine, as in Anarlog's on-device mode. Audio never leaves the machine. Cloud services (Soniox, Deepgram, AssemblyAI, OpenAI, or any OpenAI-compatible endpoint) are an option with the person's own key, for computers that cannot keep up locally. Signed in to a Cilica server that offers transcription, **Cilica Cloud** is one more cloud engine, with no key: the server relays to the provider its admin set up. |

## Stack

| Layer | Choice |
| --- | --- |
| Shell | Tauri 2: WKWebView (macOS), WebView2 (Windows), WebKitGTK (Linux). Plugins: global-shortcut, single-instance, updater, window-state, tray, autostart. |
| IPC | `tauri-specta` generates typed TS bindings for every command and event. No hand-written `invoke("…")` strings. |
| Frontend | React 19, TypeScript, Vite. **Motion** for all animation. Tailwind v4 over CSS-variable tokens. Radix primitives (unstyled) for accessible menus/dialogs. `dnd-kit` for drag into categories. `cmdk` under the command palette. Zustand for UI state, TanStack Query as the cache over IPC. |
| Editor | TipTap 3 (ProseMirror) bound to the note's Yjs document (Collaboration extension). Markdown is derived from the document in Rust (`crates/notedoc`) and kept for search, links, export and the assistant. Anarlog also uses TipTap. |
| Storage | SQLite via `sqlx` with migrations; FTS5 for search. Secrets in the OS keychain via `keyring`. Meeting audio as Opus files with a retention setting (default 30 days). |
| Audio | `cpal` (mic), `cidre` (macOS Core Audio taps), `wasapi` (Windows loopback), `pipewire` (Linux). Resample to 16 kHz mono. Echo cancellation on the mic using system audio as the reference. |
| Speech-to-text | **Default: local Whisper** via `whisper-rs` (whisper.cpp; Metal / CUDA / Vulkan features) with Silero VAD chunking. The model downloads during first-run setup and keeps going in the background. Settings recommends a model for the computer (Turbo on Apple silicon and strong PCs, Small on typical laptops, Base plus a cloud suggestion on old machines); choosing one and clicking Download downloads it and switches to it. Optional cloud engines with the user's own key (keychain account `stt.<engine>`), behind one `Transcriber` trait: Soniox, Deepgram and AssemblyAI stream over WebSocket; OpenAI and OpenAI-compatible services take utterances cut at pauses. Choosing one first confirms that audio will go to that provider. **Cilica Cloud** (`SttEngine::CilicaCloud`) is offered when the signed-in server's capabilities list `transcription` and the plan includes it; choosing it shows the same confirmation, naming the provider behind the server (“Send meeting audio to Soniox through Cilica Cloud?”). Before each connection (reconnects included) the app asks `/api/v1/transcribe/ticket` with the session and device, then runs that provider's own engine against `/api/v1/transcribe/stream` with the one-minute ticket where its key would go; only the ticket travels on the socket. File-based providers send each utterance to `/api/v1/transcribe/file`. Live speakers follow the provider (`liveSpeakers`). Refusals (not in the plan, allowance used, two streams already open, provider down, the server changed provider) say what to do; nothing on this side ends a meeting early. Settings › Transcription shows this month's use against the plan. Signing out, or the server no longer offering it, switches back to the engine used before with a note. Settings › Transcription has a Test that streams an 11 s public-domain speech clip (never the person's audio) to the service in real time and shows the words as they come back and how quickly the first ones arrived. **After the meeting** (on by default), the whole recording is transcribed again with Whisper Large v3 Turbo (beam search, full windows) and replaces the live transcript, unless that pass loses more than half the words. It runs only with local Whisper; a cloud service's transcript is kept, and the setting is hidden while one is chosen. **Speakers** are labelled live, on the call and on the microphone (Settings › Transcription › Label speakers): by **this computer** (default, with any engine), by **the service** (Soniox, Deepgram and AssemblyAI only; with another engine this falls back to this computer) or **off** (lines have no speaker, and the transcript says why). Each speaker becomes a "Person N" on the note, the microphone's too: nobody is assumed to be You. Settings recommends this computer only where it keeps up comfortably (Apple silicon or 8+ cores, with 16 GB or more); elsewhere it says the service's labels are lighter. There is no second pass after the meeting. |
| Diarization | `ort` (ONNX Runtime), live: pyannote segmentation 3.0 every second over the last 10 s, a speaker-embedding model (CAM++ by default; Settings lists the voice models with one recommended for the computer) matched against the speakers heard so far, decided 3 s behind the audio. Lines Cilica is not sure of yet show "Pending". On three recorded four-person meetings it gave the right person for 94–99% of the speech it labelled, against 76–92% for Soniox's live labels. |
| LLM | `reqwest` + SSE streaming against the Anthropic Messages API with tool use. Defaults: `claude-sonnet-5-5` as the standard model (assistant and summaries), `claude-haiku-5-5` as the small model (titles, snippets, prompt chips and note summaries). |

### Performance budgets

- Installer under 20 MB, excluding downloadable speech models.
- Idle memory under 150 MB. Cold start to interactive under 1 s.

- Animations hold 60 fps (120 on ProMotion). Only `transform`/`opacity` animate; never width/height/top.
- Live transcript lags speech by under 3 s with the local engine.

## Installing on Windows

Windows downloads **Cilica Setup** (`Cilica_<version>_x64_Setup.exe`), a small frameless window over the same ridgeline as first-run setup, instead of a stock installer wizard. Three screens:

1. **Install Cilica**: one button. Options opens a panel with the folder (`%LOCALAPPDATA%\Cilica` by default), a desktop shortcut (off) and Open Cilica when you sign in (off). Cilica installs for the current user only, so Windows never asks for an administrator. When Cilica is already installed the screen becomes **Update** (or **Reinstall** for the same version) in its existing folder, keeping its shortcuts and login item.
2. **Installing Cilica**: a line for what is happening, the bar with its percentage, and a checked line per finished step. The taskbar button fills with the bar. The sun rises as it goes. Close waits until it is done. A failure says what went wrong, with Try again.
3. **Cilica is installed**: Open Cilica starts it on its own setup window; Close leaves it in the Start menu.

Updates Cilica finds itself install in the same window. On Windows the new version downloads in the background (or on Download in Settings › General) and waits; the toast and Settings offer Restart, which closes Cilica and opens Setup straight on **Updating Cilica** ("From 0.5.1 to 0.5.2. Your notes and settings stay as they are."), with a line for waiting for Cilica to close. When it is done it shows **Cilica is updated** for a moment and opens Cilica again. A failure stays on screen with Try again. The update Cilica downloads is Cilica Setup itself, so copies from before Setup existed update through the same window too.

Removing Cilica from Settings › Apps opens the same window: **Remove Cilica?** with one switch, off by default, to also delete notes, recordings, settings and saved API keys (it names the folder they are kept in), then progress as the sun sets, then **Cilica is removed**.

Under the window, Tauri's own NSIS installer and uninstaller do the work, silently, so the Installed apps entry, Start menu shortcut and updater behave exactly as before. Without WebView2 (rare on Windows 10), Setup opens Tauri's standard installer instead, which installs WebView2 itself. Cilica Setup is the only installer published for Windows; there is no separate NSIS or MSI download. The updater still finds, downloads and verifies updates; Setup is the package it downloads.

## First launch

Setup is its own small window (560 × 700, fixed size), not a dialog in the app. The main window stays hidden until setup finishes or is closed. Over background art (a pixel ridgeline drawn in code, dawn in light and night in dark), one column:

1. **Welcome**: one line on what Cilica is (a notes app with an AI assistant and a meeting summariser) and four features from the README in that order (notes, the assistant, meeting summaries, import), then Set up Cilica. Once you start, the welcome steps aside so each step title is the only heading.
2. **Let Cilica hear your meetings**: microphone, system audio and Accessibility (optional) as buttons that turn into confirmations, plus Record when a meeting starts (Ask me first or Start on its own). Only the microphone is needed to go on.
3. **Transcribe on this Mac**: Mostly English or Several languages picks the recommended Whisper model; the download continues in a pill at the bottom of the window and after setup.
4. **Connect Cilica to a model**: Anthropic key, Ollama, an OpenAI-compatible server (address, model, key) or Claude Code (with the terms warning). Keys are checked before they are kept.
5. **Bring your notes**: apps found on this computer with their counts; picked ones import in the background.
6. **Make it yours**: theme and note typeface. Its button, Open Cilica, finishes setup. There is no ending page.

Finished steps collapse to one line with a check (grey when skipped) and reopen when clicked. Every step can be skipped. Finishing or closing the window marks setup done, writes a welcome note with the three main shortcuts (first run only) and opens the main window on it. A quiet ambient pad is available from the speaker button and starts muted. Settings › General › Run setup again opens the window over Cilica.

## Layout

### Left sidebar

- **Top row**: New note, New category (inline-editable name), Record. Below it, a search field that opens the command palette (`⌘K`), which searches notes, transcripts, conversations with Cilica and tasks (see [Search](#search)).
- **Note rows**: title, relative date, one-line snippet (written by the small model for meetings, the first line of text otherwise), a mic glyph for meeting notes, a pulsing red dot while recording.

- **Categories**: drag notes in or out (dnd-kit, animated drop), drag to reorder categories, click the header to collapse. Uncategorised notes sit at the top under “Notes”. Right-click a category › Colour to give it one of the eight speaker colours (or No colour, the default): a small dot follows its name and its notes take the colour in the graph.
- **Bottom**: Graph (`⌘G`), Scheduled tasks (name, next run, status dot), Saved people, AI activity, Trash, Settings, and a Listening row that toggles auto-detect and shows a live mic level during recording.

- **Selecting notes**: `⌘`-click adds or removes a note (one is enough to highlight it), Shift-click selects everything between (across categories, skipping folded ones), `⌘A` selects every note shown, Shift+↑/↓ grows the selection. A plain click opens a note and clears the selection, as does Esc or clicking anywhere outside the note rows; the open note is never selected by itself. `⌘⌫` trashes the selection instead of the open note. Right-clicking one of several selected notes opens a menu for all of them: move to a category (as one block, order kept), ask Cilica about them (a draft linking each note), or move to Trash (one Undo brings them all back). Dragging a selected note carries the whole selection. Trash selects the same way, to restore or delete several at once (delete asks first).
- Collapses fully with `⌘\`.

### Note view

- Header: editable title, a **SegmentedSlider** (Notes ↔ Transcript, animated thumb, `⌘E`), overflow menu (insert image, insert table, export Markdown, copy, history, move to trash). On the note being recorded, the **recording chip** sits beside the switch (see [Recording status](#recording-status)).
- **Notes panel**: TipTap editor bound to the note's document. The user can type during a meeting; those jottings are kept and woven into the AI summary, as Granola does. Typing is saved about half a second after it stops, and at once on blur, leaving the note, hiding the window or quitting; a failed save says so and is retried with the next change. A change made elsewhere (an accepted Cilica edit, a restore) merges with what is being typed rather than replacing it, and ⌘Z undoes only your own typing. An image written on a line of text (`Text ![a](x.png) text`, a linked image, an image in a table cell) is read as its own block between the text around it, so nothing in that line is lost.
- **Images**: see [Images in notes](#images-in-notes).
- **Tables**: made with Insert table (overflow menu, `⌥⌘T`: a header row whose empty cells read "Column 1", "Column 2"…, and two empty rows), by typing a header row such as `| Item | Price |` and pressing Enter (a hint after the row says so), or by pasting Markdown. A table sits in a rounded box with a soft header; a column whose filled cells are all numbers is set right. Every column is at least wide enough for a short word on one line; more columns than fit scroll sideways inside the box, while what is around the table stays in view. Out of focus a table is only its cells and figures; while you work in it (or while it is filtered) a bar opens underneath, without moving the table, with **Filter rows** (every word must appear somewhere in the row; matching words are marked; header rows always stay; Clear while filtered, and "No rows match" when none do; Esc clears it) and the row count ("3 of 5 rows" while filtered). While you work in a table, **Add column** (a plus beside its header) and **Add row** (a plus at the start of its sums row, under the last row) show too. Tab still moves between cells and adds a row after the last. Pointing at a header shows its column menu button (over the cell's end, or its start for a column of numbers): sort (low to high and high to low for numbers, A to Z and Z to A for text; empty cells last, header rows kept on top; the column last sorted shows an arrow after its name until an edit breaks the order), what shows under a column of numbers (None, Sum, Avg, Min or Max; Sum to begin with), insert a column left or right, and delete the column (the last one takes the table). The table's last row holds each column's figure over the rows shown. Sorting and adding or removing rows and columns edit the note, so ⌘Z undoes them; the filter and the footer's choices are on this screen only, never saved or synced, and the choices last until the note is closed. A row being edited stays shown while filtered even once it stops matching.
- **Spelling**: the webview's own checker underlines misspelt words as you type in the body, the title and the assistant box; right-click a word for suggestions. Code, inline code and tags are never checked. WebKit leaves the checker off for embedded webviews, so the shell turns it on (macOS: the `WebContinuousSpellCheckingEnabled` default before the first webview; Linux: the WebKitGTK context, in the `LANG` language). WebView2 on Windows has no "Add to dictionary" of its own, so the shell adds one under the suggestions: it puts the word in the Windows user dictionary (`ISpellChecker::Add`, as Chromium does) for each display language Windows can check, then rechecks the focused text box. Settings › General › Writing › Check spelling (on by default) sets `spellcheck` on `<html>`, which every text box inherits. Words already in a note are only checked once you edit near them.
- **Typing**: `--` becomes an em dash, `...` an ellipsis, and `->` / `<-` arrows; Backspace straight after puts the characters back. Code is left alone, and quotes stay straight so `[[link]]` titles and search still match. Tab and Shift+Tab nest and un-nest list items, move between table cells and indent or outdent code in a code block. In a paragraph Tab types a tab (with a selection, it indents every paragraph the selection touches) and Shift+Tab takes one off the start; in a heading Tab moves focus on. A paragraph's indent is saved by writing the first space or tab of a line as `&#9;` or `&#32;`, because Markdown otherwise drops it or reads four of them as code. `⌥↑` / `⌥↓` move the paragraph, heading, quote, code block or table under the cursor (or the selected blocks) past the one above or below; in a list they move the item, with what is nested under it, within its list, and on a selected image they move the image.
- **Equations**: stored as LaTeX in the Markdown, as Obsidian, Typora and Bear write it: `$E = mc^2$` inside a sentence, and `$$` lines around a block. They are drawn with KaTeX, which ships with the app, so they draw offline. Dollar signs follow Pandoc's rule, so prices stay text: an opening `$` needs a non-space after it, and a closing `$` needs a non-space before it and no digit after it ("$5 and $10" is text). `\$` is always a plain dollar sign, and a plain `$` that would read back as an equation is saved as `\$`. Typing `$x$` makes an inline equation, `$$` then Enter (or a space) on an empty line makes a block, and `⌘⇧M` turns the selection into one. Clicking an equation, or Enter on a selected one, opens the **equation editor** (`features/note/MathEdit.tsx`, `ui/EquationEditor.tsx`) with two tabs: **Visual** (MathLive: `/` makes a fraction, `^` a power, the arrow keys and Tab move between boxes; it loads the first time it is opened) and **LaTeX** (the source with a live preview). Both have building blocks and symbols to insert, and **Formulas** offers common ones (quadratic formula, compound interest, mean, standard deviation and others). Enter in Visual, `⌘↩` or a click outside saves; Esc cancels; Remove deletes it. The LaTeX is only rewritten when it changed, so opening an imported equation and closing it keeps its source as written. LaTeX that can't be drawn shows in red with the reason and opens on the LaTeX tab. Calculations and table formulas are not supported; ask Cilica to total a column instead.

- **Transcript panel**: segments grouped by speaker with timestamps, auto-scrolling while live (pauses when the user scrolls up). Click a speaker's name to pick who they are from Saved people (every line they said in the meeting becomes that person's), change it later, add someone new, or unlink them, "You" included (they go back to "Person N"). Picking someone already in the meeting (a Saved person or another speaker under "In this meeting") makes the two one speaker. Times and text are not clickable; playback is from the playback bar, and lines are not highlighted as they play.
- **History**: version list with author (you or AI) and a diff against current; one-click restore.
- **Connections** (under the body): the note's local graph (1 or 2 steps out), notes that link here with the line they link from, and unlinked mentions of the title with a Link button. Right-clicking a node in the graph opens it (Open note, Open in Saved people, Show in graph, Create note) and, for a link that was added without being written in the text (an approved suggestion), offers Remove link, which takes it off `related` and puts the title on `unrelated` so it is not suggested again. Links written in the text are removed by editing the text. Hidden while the note has none of these. See Links and the graph.
- **About this note** (under Connections; "About this meeting" on a meeting note): a section that is closed until opened, and stays open or closed for every note on this computer. It says how the note came to be, counted from what Cilica already keeps and never by a model. A written note shows, straight on the page with no card, its size ("2,418 words", "11 min to read"), a sentence ("Written over 27 days in 6 sittings, mostly after 10 pm. One line went through 14 wordings.") and a growth line, one stop per sitting spaced evenly (one per kept version once the history is pruned). Pointing anywhere on the line, dragging along it (a finger too) or moving through it with the arrow keys goes back to the nearest sitting: the size becomes what it left ("Sitting 2 of 4") and the sentence becomes when it was and what it did ("Tue 17 Nov, 23:47 · 9 words added, 4 of them by Cilica"). A marker and a cursor jump straight to the stop pointed at (they only fade in and out as the pointer arrives and leaves), and whichever of the size, its detail and the line changes crossfades, the new text rising a few pixels into place. The top keeps the height of its tallest state, so the line and the rows under it never move while you go along it. The sentence's day and sitting counts are underlined with dots and light the area and the stops while pointed at. Under it, rows split by hairlines open one at a time: *Written by Cilica* (a share, opening to a bar of your words and Cilica's), *Usually written* (the part of the day, opening to writes by hour) and *Biggest day*. A row shows only when the note has it. Links are not counted here: they are in the text and in Connections. A meeting gets when it was recorded and how long it ran, its counts (length, people, words spoken, questions), *Who spoke when* (a ridge per person in their colour, with each share) and *Moments* (longest silence and longest turn with their timecodes). Only what the note has is shown: one sitting gets the size and the sentence, no line. It reads saved versions, which hold a note's state every few minutes of typing and before each of Cilica's edits, so it does not say how long a sitting lasted or how often the note was opened; once a note has more than 50 versions the oldest are gone, and it then leaves out sittings and starts the chart at the oldest one kept. Nothing judges the writing. Not in the web editor, where versions are not kept.

### Images in notes

Images are files, never data inside the note's text.

- **Storage.** Each image is saved once in the attachments folder (`<app data>/attachments/<first 32 hex of its SHA-256>.<ext>`; the same picture added twice is one file) and the note refers to it as `attachments/<name>`. PNG, JPEG, GIF, WebP, AVIF and BMP are kept as they are; TIFF becomes PNG; HEIC becomes JPEG on macOS (through `sips`) and is refused elsewhere with a message saying to save it as JPEG or PNG. SVG and anything that isn't an image (checked from the bytes, never the name) is refused. Limits: 40 MB, 100 megapixels, 20,000 px a side. Settings › General › Writing › Shrink large images (off by default) resizes anything over 2560 px on its longest side as it is added (animated GIFs are kept).
- **Markdown.** Obsidian's syntax, so a note opens the same there: `![alt|center|400](attachments/….png "Caption")`. The alt text carries the placement (`left` is the default and isn't written; `center`, `right`) and the width in px, which Obsidian reads too; the Markdown title is the caption. The assistant sees this line, never the image data.
- **Adding.** Paste an image (a screenshot or an image copied from another app) or drop image files from Finder or File Explorer: each shows at once (a placeholder while the file is read) and is saved in the background. Insert image (`⌘⇧I`, or the note's ⋯ menu) opens the system picker for one or more images, added after the caret's block. Images that come in as web addresses or `data:` URIs (pasted HTML or Markdown, imports) are downloaded or saved once as attachments. A failed save says what went wrong and, for a pasted image, removes its placeholder.
- **Web images.** The app never loads images from the web, so sites can't see when a note is opened (the CSP allows `asset:`, `data:` and `blob:` images only). Downloading a pasted web image is a one-off request made by the backend: http(s) only, GET without cookies or credentials, every hop's address resolved and checked against loopback, private, link-local, CGNAT, metadata, multicast and other non-public ranges, and the connection pinned to the checked address so DNS can't be rebound; at most 5 redirects, 15 s and 40 MB, then the same type and decode checks as any image, and 2×2 px or smaller is refused as a tracking pixel. A web image already in a note (from an import or written by hand) shows a card, "Web image not shown", with Save a copy.
- **Selecting and moving.** Click an image to select it: it lifts slightly with a soft shadow, and the look clears as soon as you click anywhere else (the text, a sidebar, another pane). Drag the grip in the left margin to move it: an accent line marks the gap between blocks it will land in, the page scrolls near its edges, Esc cancels, and it settles with the bouncy spring. `⌥↑` / `⌥↓` move the selected image a block (the grip takes ↑ / ↓ too). Moving works with pointer events, so it also works on Windows where the window takes HTML drag and drop for file drops.
- **Resizing.** Dragging any edge or corner of the selected image resizes it (no handles are drawn; the cursor changes over the edge). It keeps its shape (a centred image grows from both sides), shows the width in px as it goes, and stops at 48 px and the column's width.
- **Toolbar** (under the selected image, the selection toolbar's glass bar): Align left / Centre / Align right, caption (opens the field under the image), alt text (a field in the bar, "Describe the image for screen readers"), View image, and ⋯: Copy image, Save image as…, Show in Finder (Show in File Explorer, Show in folder), Replace…, Delete image. Right-clicking an image opens the same actions as a context menu, plus Edit alt text….
- **Captions** are optional and edited in place under the image: Enter or leaving the field saves, Esc puts it back. Obsidian shows them as a tooltip.
- **Viewer.** Double-click an image or View image: a full-window viewer over the window's own colour, opening with `springs.smooth` (a crossfade under Reduce motion). Pinch or ⌘-scroll zooms at the pointer, scroll or drag pans a zoomed image, double-click toggles fit and 2×, `←` / `→` step through the note's images ("2 of 5"), `+` / `−` / `0` zoom, Esc or a click outside the picture closes. The caption shows under the picture.
- **Missing.** An image whose file isn't there shows "Image missing" with Replace… and Remove.
- **Export.** Export as Markdown copies each image the note uses into an `attachments/` folder beside the `.md`, so the links work in Obsidian or any Markdown app.
- **Text in images** (macOS and Windows; hidden on Linux). Settings › General › Writing › Find text in images, on by default, reads the words in every image notes use, on the computer with the system's own text recognition: Apple's Vision on macOS (accurate mode, the system's preferred languages, language detected per image), and the OCR built into Windows 10 and 11 on Windows (the first Windows display language with text recognition installed; the row is hidden when none has it, or when the edition has no OCR). Windows OCR has a size limit, so images are narrowed to fit it and tall ones (long screenshots) are read in overlapping strips with each line kept once; AVIF images can't be read there. Lines come out top to bottom, left to right on both. One image at a time in the background, once per unique file; new images are read as they are saved, a library after an import or on first run, and it pauses while recording. The row shows the progress ("Looking at image 13 of 40…", a bar) and turning it off stops the work but keeps what was read. The text is indexed for search and given to Cilica with the note (`get_note` adds "Text found in images"). Nothing leaves the computer.
- **Search.** ⌘K matches image text too: "Text in images" lists each matching image's thumbnail, the note's title and the matched words; choosing one opens the note with that image selected and scrolled into view.
- **Cilica and images.** Where the chosen model can see pictures (Anthropic, Claude Code, Ollama models that report vision, OpenAI-compatible models from known vision families), Cilica gets a `view_images` tool that sends the note's images (at most 1568 px on the long side, re-encoded so no metadata goes with them) when the picture itself matters; there is no setting for it. Where it can't, the composer shows an "Images not included" mark while the open note has images, and its tooltip names the model and says Cilica won't see them (and that it can still read the text found in them, when that is on).
- **Moving old notes over.** At startup and after an import, the backend rewrites inline (`data:`) images in notes and their versions as attachments, in place (no new version, `updated_at` kept), then refreshes snippets, search and links. A body saved with inline images is converted before it is stored. At startup, files nothing refers to any more (notes, Trash, versions, proposals, Cilica's undo data and chat history) are deleted once they are a day old.


### Tabs

Off by default; Settings › Tabs › Use tabs turns them on. The bar runs along the bottom of the canvas on the sidebar's ground, so the sidebar and the bar frame the page. The selected tab is part of the page (Fold): the page's bottom edge turns down into it through concave fillets, and the selection travels from tab to tab. Home is the first tab. While Graph, Settings, People and the other views are on screen no tab is selected.

**What a tab is.** A place you are working in, not a copy of a file: one note (or a New tab), the panel it shows (Notes or Transcript) and its own Back and Forward (`⌘[` / `⌘]`; the band's back arrow follows the tab's trail). A note is never open in two tabs on a desk: opening it again selects its tab.

**How notes open** (`OpenHow` in `app/router.ts`, rules in `features/tabs/model.ts`):

| You do this | What happens |
| --- | --- |
| Click a note in the sidebar, palette, graph, Home or a citation | It takes the one preview tab, its title in italics; the next note you look at takes its place. With Preview tab off, it gets a tab of its own. |
| Type in a note, rename it, record into it, or double-click its tab | Its tab is kept: the title straightens out of italics. |
| Click a link in a note (or a backlink) | The tab you are in goes there. Back returns. |
| `⌘`-click or middle-click a link | A kept tab right of the current one, in the background. It pulses once. |
| `⌘⇧`-click a link | The same, and you go to it. |
| `⇧`-click a link, drag a tab up into the page, or Open beside | It opens beside the current note (two panes). |
| New note, start a recording, Create note | A kept tab of its own right of the current one. |
| In the sidebar (`⌘` and `⇧` select there) | Middle-click opens a tab behind; `⌥`-click opens beside; the row's menu has Open in new tab and Open beside. |

**New tab (`⌘T`).** A search that stays put: type to find a note by title or by what it says. When no note has the title you typed, the first row is Create note “…” and Enter makes it in that tab. With nothing typed it lists recent notes, Recently closed and Earlier. There is no + button. The `⌘K` palette offers the same Create note row.

**Closing and reopening.** The close button, middle-click or `⌘W`. Closing the tab on screen goes back to the tab that opened it if it is still open, else the tab to its right, then its left, then Home. After closing with the pointer the other tabs keep their widths until the pointer leaves the bar, so the next close button is under it. `⌘⇧T` brings back the last of 20 closed tabs in its old place, with its trail. Pinned tabs sit at the left, show no close button and `⌘W` moves on from them; Close other tabs and Close tabs to the right leave them alone. Closing the recording's tab keeps recording, and a toast says so with Show. A note moved to Trash or deleted closes its tabs. While tabs are on, macOS's Window › Close Window moves to `⌘⇧W` so `⌘W` reaches the tab.

**No hard limit.** Tabs shrink from 188 to 96 px, then the bar scrolls sideways (the wheel scrolls it too) with soft edges. Two tabs with the same title add their category after it. Under 420 px the bar folds into one pill with the selected title and the count; clicking it opens the switcher.

**Earlier.** A tab you only looked at (never typed in, not pinned, not the recording, not a note Cilica is working in, not on screen) moves to Earlier when it has gone unopened for Move to Earlier after (default 3 hours; minutes, hours or days). Earlier closes a tab after Close from Earlier after (default 7 days, or never). The Earlier chip at the end of the bar counts them; its menu brings one or all back, or clears it. Tidy now (`⌘⌥E`) moves every such tab at once. Settings › Tabs › Move idle tabs to Earlier turns it off.

**Cilica and tabs.** While Cilica edits a note in the background, its tab shows Cilica's pen writing in Cilica blue and the title shimmers. When it is done and you have not looked, the close button becomes a blue dot until you open the tab. The tab's peek says “Changed by Cilica since you looked”. With Share open tabs with Cilica on (default), each turn's view context lists the notes open in tabs (`open_tabs`), so “my tabs” means something; the context line adds “3 other tabs”.

**Recordings and tabs.** The recording's tab carries a red microphone. Tabs opened while it runs are tied to it (a waveform glyph). When it stops, a toast offers to close them (with Undo), or with desks on to save them as a desk.

**Side by side.** Two tabs can share the canvas. The side you last clicked answers the keyboard, holds the band's player and is what Cilica sees; the other's band steps back. Each side keeps its own band, with the sidebar's controls on the left and Cilica's on the right. `⌘⌥\` shows one at a time again, or puts the current tab beside the one before it.

**Switcher (`⌃Tab`, Ctrl+Tab on Windows and Linux).** Every open tab as a card (a miniature of the page, its title, category and states), most recently used first. Hold `⌃` and press Tab to move, `⇧` to go back, and let go to open; a quick tap swaps with the previous tab. Arrows, Enter, a click and Esc work too. `⌘⇧A` lists every tab, Earlier and Recently closed in one searchable list.

**Peek.** Resting on a tab for 550 ms raises a card with its title, category, date and one line about the note: its summary while it still fits, else its snippet (see Note summaries under AI providers). Settings › Tabs › Preview on hover turns it off. The graph shows the same card for notes (`ui/Peek.tsx`, `features/notes/NotePeek.tsx`).

**Desks (experimental, off by default).** Separate sets of tabs, each with its own Earlier and switcher order. The desk button at the end of the bar switches, adds (`⌘⌥N`), renames and removes them (their tabs go to Recently closed); `⌘⌥→` / `⌘⌥←` move between them; a tab's menu moves it to another desk. Turning desks off moves every desk's tabs onto the current one. Settings marks the feature as experimental and says it may be removed.

**Remembered.** Tabs, desks, trails, Earlier and Recently closed are UI state kept in the webview's local storage (not SQLite). Cilica opens on the tab you left. Notes deleted while Cilica was closed are dropped on load.

**Keyboard and screen readers.** The bar is a tablist with one tab stop; `⌃F6` moves focus to it. ←/→, Home and End move; Enter opens; Delete closes; `⌥←` / `⌥→` move the tab; Shift+F10 opens its menu. Each tab's label carries its state (“preview, recording, changed by Cilica”).

### Right sidebar: assistant

- Toggled with `⌘J`; the panel animates in and pushes the editor (it does not overlay it). It is the only place Cilica lives; there is no floating bar.
- **Header**: the title is a button that opens the conversations menu: search, New conversation, the conversation on screen, any still working (with the step they are on), recent ones (last reply, message count, when they clear) and Kept ones. A dot beside the title means another conversation is working. There is no separate list screen.
- **At rest** (no conversation open): Cilica's mark, “What are we working on?” and one suggested prompt in a pill. The prompt changes every 3 seconds (the old line lifts away, the new one rises word by word, the pill takes its width) and holds still while you point at it. The prompts are prompt chips (meeting note: action items, follow-up email, per-person commitments), cached per note and refreshed after edits; before they arrive, or with Settings › AI › Suggest things to do off, built-in ones stand in and Cilica only calls the model when asked. A conversation still working sits under the prompt as one row. The panel never says what Cilica “can see”: it reads whatever it needs.
- **A conversation** is a column of turns. Sending pins the new turn to the top of the view (the bubble flies up from the composer and earlier turns slide away), so an answer grows downwards; “Latest” appears when it grows past the fold, and a rail on the right edge has one tick per question. Each turn has one work line: live, a working icon and the current step (“Reading “Acme kickoff”…”); done, a receipt (“Searched your notes, read 2 notes · 6 s”) that opens to list every step. The answer's words arrive at a steady pace and fade in, however unevenly the model sends them. The header counts while a turn runs (“Working · 8 s”). A finished turn that changed notes shows “What changed” (each change, the notes it read, Undo all ⌘Z on the newest turn). Proposed edits render as diff cards with Accept / Reject.
- **Under an answer**: where it came from (the notes and transcripts the turn read), Copy, Add to this note, Keep, Try again, two ways to reshape it (Shorter, As a checklist) and, with suggestions on, two follow-ups from the small model.
- **Keep an answer**: a conversation holding a kept answer is never cleared by Delete conversations after, and is listed under Kept.
- **The composer**: `+` brings in something from outside Cilica (an image, a text file, on macOS a screenshot of a window); `@` points at something already in it (a note, a Saved person, a category, the open meeting's transcript) and can be typed in the message. What the next message points at shows as chips above the field and as quiet lines in the sent bubble. Selecting text in the note adds it as a chip and offers quick actions (Tighten this, Explain this, Turn into action items). The mic dictates through the transcription engine in Settings › Transcription and says which one while it listens: a local model is free and stays on this computer; a cloud one “uses your key and may cost”. Two pills: how much Cilica may do in this conversation (Read only, Ask first, Apply edits; it starts from Settings › AI › Apply edits without asking) and which model answers (shown only when more than one is added; choosing one changes the standard model).
- **Queue**: a message sent while Cilica works waits above the composer (“Next”) and is sent when the turn ends. Stop is the Send button with nothing typed, or Esc.
- **In the note**: while a turn edits the open note, the one section it is changing is washed and labelled “Cilica is editing”. A suggested edit stays marked, “Waiting for your answer”, until you accept or reject it. Reading marks nothing, and the marker never travels through the note.
- Leaving a conversation never stops it. Its row keeps working, opening it again shows every step, and a toast says when a turn you are not watching is done (with Show and Undo) or needs your OK (Review). One notification per turn; nothing while it runs.

## Search

The command palette reads what is typed as words plus filters, and shows each filter it understood as a chip under the input. Clicking a chip removes it and the words it came from; "Search the words instead" turns the reading off for that query.

- **Dates** (local time): today, yesterday, this/last week, month or year, last 7 days, 3 days ago, weekdays (the most recent one), 14 Nov, Nov 14th 2025, 2026-11-14, 14/11 (day or month first by the computer's locale), November, in 2025, since/before/until a date, between two dates, from one date to another, recently (two weeks). "may" and a bare year are only dates after a preposition.
- **Times**: 3pm, 15:30, at 3, around 3pm (15 minutes before to an hour after), 2-4pm, between 2 and 4, after 6pm, this morning, yesterday afternoon, last night, tonight. With one day they narrow it; without, they apply to every day.
- **Which date**: by default a note matches on when its meeting started (or it was made) or when it was last edited. "created", "edited" (including saved versions), "met" or "recorded", and "deleted" before a date pick one. A meeting search with a date uses when the meeting started.
- **Meetings**: with Sam (Saved people, first name when unique, "me"), on Zoom or "zoom calls" (meeting apps), longer than 30 min, under 10m, long or quick calls (45 and 15 minutes), with or without a recording, with quotes. "meetings" and "calls" only filter alongside another filter; alone they are words.
- **Structure**: in Work (category), `#tag`, links to a note title or `[[Title]]`, imported from Notion, in Trash or deleted.
- **Syntax**: `in:`, `with:`, `tag:`, `app:`, `from:`, `is:meeting|note|deleted`, `has:` and `no:recording|quotes`, `before:`, `after:`, `since:`, `until:`, `on:`, `created:`, `edited:`, `met:`, `deleted:`, `links:`, `longer:` and `shorter:`, `"exact phrase"`, `-word`. Values with spaces go in quotes.
- **Suggestions**: while a word is typed the palette offers matching people, categories, tags, apps and import sources as filters.
- **Results**: with filters, matching notes newest first by the date asked about, with that date shown; Trash matches in their own group (they open Trash). Without filters, as before plus conversations with Cilica (by title and message text) and tasks (by name and prompt).
- **Backend**: `find_notes(NoteQuery)` applies everything in SQL on top of FTS5; `search_facets` lists tags, meeting apps and import sources; `search_threads` searches conversations. The assistant's `search_notes` tool takes the same filters (after, before, date_field, kind, person, tag, meeting_app, in_trash).

## Links and the graph

Notes link with Obsidian's Markdown, so an imported vault keeps its links and Cilica's notes open cleanly in Obsidian.

- **Syntax**: `[[Title]]`, `[[Title|shown text]]`, `[[Title#Heading]]`, `[[Title#^block]]`, `[[folder/Title]]`, `![[Title]]` (embed, shown as a card with the note's first line), `[text](Title.md)` and `#tags` (nested `#area/topic`; not all digits; after a space or at line start). Links in code, `%%comments%%` and links to attachments are ignored.
- **Resolving**: the newest note with that title (case-insensitive), else a Saved person with that name, else a note not created yet (dashed). Clicking one opens it, opens Saved people, or creates the note in the current note's category.
- **Writing links**: typing `[[` suggests notes and people; typing `]]` or pasting turns text into a link; Backspace right after a link turns it back into text. Renaming a note rewrites `[[Old title]]` in other notes, unless another note still has the old title.
- **Graph** (`⌘G`, sidebar): every note, plus people, tags and notes not created yet. Dots are sized by links; people heard in a meeting join it with a dotted line (read from the transcript, never written into the note). Hover lights a node's neighbours; resting on a note for 550 ms raises the same peek card as a tab (not for people, tags or notes not created yet, and not during a replay), and moving, dragging, zooming or panning puts it away. Connections under a note does the same for linked notes. Notes in a category with a colour take that colour; the key lists those categories, the rest are Other notes. Right-clicking a note (Open note, then its category's colour), or clicking or right-clicking a category in the key, changes the colour there too. Find sits in the band; the options (show people, tags, notes not created yet) start hidden behind one button. Forces and sizes are tuned, not exposed.
- **Cost**: saving a note does no link work; a trigger marks it stale and the next graph or backlinks read re-reads only stale notes (≈0.1 ms for one edit, ≈26 ms to build the graph for 5,000 notes). The canvas layout runs only while it settles or while you drag, and draws nothing when idle.
- **Properties**: a note can open with YAML properties (`---` … `---`), which Obsidian reads as Properties. The editor never shows them; they are written only when the user does something that needs them. A save without a property block keeps the note's current one; a block replaces it, and an empty block (`---\n---`) clears it. Export keeps them on top. Snippets skip them; search reads only `aliases` and `description`. Keys: `related` (approved `[[links]]`, indexed like links in the text), `unrelated` (titles turned down, plain text), `aliases` (other names, matched like the title). Other keys are kept as they are (`crates/domain/src/properties.rs`).
- **Suggested links**: up to 3 dashed pills in the note header (after the category), worked out when the note opens, never in the background. Best first: notes this one names by title or alias without a link, notes that link here with no link back, and notes linking to 2 or more of the same notes; notes many others link to rank higher, so the web leans towards general topic notes. ✓ adds the link to `related` (the text is untouched); ✗ adds the title to `unrelated`. An added link shows in Connections, where right-click › Remove link takes it off again (and turns it down). Hover says why it was suggested. Hidden while recording or writing the summary, and for untitled notes.
- **Known limit**: bold or italic wrapped around a link (`**[[Title]]**`) keeps the link but drops the emphasis on save; the editor's Markdown serializer cannot wrap an inline link node in a mark.

## Recording flow

- **Trigger.** Manual: Record button, `⌘⇧R` (global hotkey) or the tray menu. Automatic: the detector reports an allow-listed meeting app holding the mic for 5 s. The setting chooses between *auto-start* and *ask first* (an action toast), default ask first.
- **New note.** Titled “{App} meeting · {time}” and opened on the Transcript panel. A toast confirms with a Stop action.

- **Capture.** Mic and system streams start in parallel, are echo-cancelled and resampled, and are written to disk as they arrive, so a crash loses nothing.
- **Live transcript.** VAD splits speech into utterances (a 700 ms pause ends one; past 6 s a 250 ms breath does; 12 s at most); each decode is primed with the stream's recent text; mic and call audio each have their own decoder state. The engine streams partial then final segments to the UI as events. With speakers labelled on this computer, a segment is stored without a speaker and shows **Pending** until speaker detection has heard it (a few seconds), then gets Person 1, 2… (or a Saved person whose voice Cilica knows); when two speakers turn out to be one person their lines are joined. A line no one could be found for has no speaker and shows no badge. With labels off, or when the voice model cannot be loaded, no line has a speaker, and a grey dismissible notice above the transcript says why and opens Settings › Transcription.

- **End.** Manual Stop, or the meeting app releases the mic for 15 s. A toast offers “Keep recording” for 10 s.

- **Finalize.** Lines still pending go to the nearest speaker (or none); speakers nobody spoke as are dropped; voices are matched against Saved people (named when Cilica is sure, suggested when it is less sure; it learns only from confirmations). The careful Whisper pass keeps who said what from the live transcript. Then the LLM writes the summary into the Notes panel, above any user jottings: Summary, Decisions, Action items (owner + due), Open questions. The view slides to Notes.

### Recording status

Cilica shows a recording in two places: the note it writes to, and the edges of the screen that are always there. There is no floating window or bar. A window at the top centre sits where meeting apps put their own banners and can show up in a screen share; every recorder people know (macOS screen recording, CleanShot, Loom) lives in the menu bar or tray, and the taskbar is never in the way.

- **Recording control** (the note's title band, beside the Notes / Transcript switch, on the note being recorded, so it shows on both panels). Neutral, never red: red is for the tray and taskbar. A chip with “Recording · 12:04” (Geist Mono timer), then Pause and Stop (tooltip “Stop recording”, `⌘⇧R`). Paused: “Paused · 12:04” with the time held, and Resume. During the auto-stop countdown the chip reads “Stops in 8s” with a Keep recording button; the toast with “Keep recording” still shows. While finishing the chip reads “Writing notes…” with the shimmer.
- **Pause.** Pausing drops audio until Resume: nothing is recorded or transcribed, the file and transcript carry on from where they stopped, and the elapsed time leaves pauses out (`paused_at`, `paused_ms` on the recording state). Stopping while paused finishes the meeting as usual. The sidebar still marks the note being recorded. Recording starts from the transcript panel, the sidebar, `⌘⇧R` or the tray.
- **Tray icon.** macOS: a template glyph whose sun grows while capturing. Windows and Linux: the app icon with a red dot while capturing. Paused shows the resting icon.
- **Menu bar title** (macOS, and Linux panels that support it): “12:04” next to the glyph while recording, “Paused 12:04” while paused, “Stops in 8s” during the countdown, nothing while idle or writing notes.
- **Tray tooltip**: “Cilica · Recording 12:04”, “Cilica · Paused at 12:04”, “Cilica · Stops in 8s”, “Cilica · Writing notes…”, or “Cilica”.
- **Tray menu.** Idle: Open Cilica, Start recording; Listening for meetings (check); Quit Cilica. Recording: a disabled status line (“Recording · 12:04”, “Paused · 12:04”, or “Meeting ended · stops in 8s” during the countdown); Keep recording (countdown only), Pause or Resume, Stop and write notes; Open note; Listening for meetings; Quit Cilica. Writing notes: “Writing notes…” (disabled), Open note; Listening for meetings; Quit Cilica. Open note shows and focuses the main window on the recording's note.
- **macOS Dock**: a badge with the elapsed time while recording (“Paused” while paused); the Dock icon's progress bar runs (indeterminate) while Cilica writes the notes; the icon bounces once when a detected meeting ends and the countdown starts.
- **Windows taskbar button**: a red dot overlay while capturing (gone while paused); indeterminate progress while writing notes; the button flashes when the countdown starts; the window title becomes “Recording 12:04 · Cilica”, so the hover label shows it. The hover thumbnail has toolbar buttons Pause (Resume while paused), Stop and write notes, Open note and Keep recording (Keep recording only during the countdown; Pause and Stop hide while writing notes). The button only exists while the main window is shown, so the tray is the one surface that is always there.
- **Linux**: the tray icon and menu as above; progress only on desktops with libunity.

### Speakers and Saved people

- Each Person 1…n is a cluster of speaker embeddings for that meeting. Naming one offers “Add <name> as a new person”, which stores the name and the speaker's voice as a first sample.
- **You** is a Saved person that is always there (it cannot be deleted or merged away) and can be renamed. It is the only Saved person at first. No speaker is You until you pick You for them in a transcript or Cilica recognises your voice; picking You teaches your voice the same way as anyone's, and that speaker is you everywhere (Home, the swear jar).
- **Voiceprints.** Live, every labelled speaker gets a voiceprint on this computer (always CAM++, whichever voice model tells speakers apart): a draft from all their speech after about 3 s, 8 s and 15 s, then the average of one voiceprint per 20 s of speech, with what is left at the end (8 s or more) added. With recognition off, only the voiceprints of speakers someone confirmed are kept.
- **Learning.** Picking a Saved person for a speaker (or confirming Cilica's guess, or answering Yes to a suggestion) confirms them: the speaker's voiceprint becomes one of the person's samples, at once or as soon as there is one, and each sharper voiceprint later in the meeting replaces it (one sample per speaker; two speakers joined as the same person keep both). Picking someone else, unlinking or joining them into someone else takes that sample back out, so a correction untrains the wrong person, and later voiceprints follow the new choice. Cilica's own guesses teach nothing. Forget voice and deleting a person also stop their old meetings teaching it back. A person keeps their 30 most recent samples.
- **Recognising** (Settings › Transcription › Recognise saved voices, on by default). Each new voiceprint of a speaker is compared with each Saved person's samples and their mean; at or above 0.72 cosine similarity it names them (one speaker per person; You only on the mic). With no Saved voices, nobody is named. A guess is revised with each sharper voiceprint: kept while it still matches, moved to someone who now clearly matches, taken back below 0.6. Between 0.6 and 0.72 it only asks after the meeting: “Is Person 2 Sam?”. A speaker someone chose for (a pick, an unlink, a one-meeting name) is never guessed or suggested over.
- Saved people page: a list, then a page per person. No pictures: a person is their name, colour and voice. The list puts You first, then whoever you met most recently; each row has a colour dot, the name, "9 meetings · last met today", a small strip of their voiceprint and how well Cilica knows the voice (Recognised, Still learning, Voice not learnt). Find filters by the start of any name (Enter opens the first). A person's page (`{ name: "people", personId }`, also where `[[Sam]]` links, graph nodes and Connections lead) has: the name, renamed in place (Enter or leaving the field saves, Esc puts it back), the meeting count, when you last met and their speech in all, and the eight colours; a note when another person looks like the same one saved twice (same first name, or one name starting another), with Merge; a voice card saying whether Cilica recognises them and why (how often it named them and was corrected, why it is still learning, or how to teach it, with a button to open their latest meeting), with the voiceprint large (64 bins: too coarse to recognise anyone by; the voiceprint itself never crosses IPC) and consistency, times named and times corrected; then every meeting they were in, newest first (`list_person_meetings`): day and time, title, how long they spoke of the meeting and in how many lines, a bar of their share of it, a mark on the meetings their voice was learnt from (a warning on one that sounds unlike the others), and "Named by Cilica" where Cilica named them. A row opens the transcript; a learnt-from row can stop being learnt from (after a confirmation; that meeting is then never learnt from again, and the person stays named in it). "Voice learnt from" filters the list. The ⋯ menu and the foot rename, merge, forget the voice and delete; the list's ⋯ menu forgets every voice. Each asks first. Forget voice drops a person's samples and keeps them and their meetings; "You" can't be deleted or merged away.
- In-person meetings (one mic, many speakers): the mic channel is told apart live as well.

## Audio capture and meeting detection

Based on Anarlog's `audio-actual` and `detect` crates. Every platform branch lives in the `audio` and `detect` crates behind one trait; no `cfg(target_os)` anywhere else.

| OS | System audio | Meeting detection | Permissions |
| --- | --- | --- | --- |
| macOS | Core Audio **process tap** (macOS 14.4+): a global mono tap that excludes our own process, wrapped in a private aggregate device (via `cidre`). A tap can also target specific PIDs to capture only the meeting app. | Property listener on the input device's “running somewhere” state, plus the per-process input list to see *which* app holds the mic. Accessibility API reads window titles to spot Meet/Teams in browsers. | Microphone (`NSMicrophoneUsageDescription`). System Audio Recording (`NSAudioCaptureUsageDescription`). Accessibility (optional, browser detection only). Guided onboarding checks each one. |
| Windows | **WASAPI loopback** on the default render device. Per-app capture via process loopback on Windows 11. | Enumerate capture audio sessions on the default mic (`IAudioSessionManager2`) and map them to process names. | Microphone privacy setting only. Loopback needs no prompt. |
| Linux | **PipeWire** monitor of the default sink (PulseAudio monitor source as fallback). | PulseAudio/PipeWire source-outputs with `application.name`. | None natively. Flatpak needs the PipeWire portal. |

**Default meeting-app allow-list** (editable in Settings): Zoom, Microsoft Teams, Google Meet (browser), Slack huddles, WhatsApp, FaceTime, Webex, Discord, Around. Zoom gets no special handling: it is just audio out of the speakers and audio into the mic.

> **Consent:** Recording others may require their consent depending on jurisdiction. The first recording shows a one-time notice, and Settings has an optional “post a recording notice to chat” reminder.

## AI assistant

### Context, without being told

Each turn starts with a compact `` block built by the frontend: open note id and title, active panel, selected text, selected category, search query, recording state and, with tabs on and shared (Settings › Tabs), the other notes open in tabs (at most 20). Larger content (note bodies, transcripts) is fetched by the model through tools, so turns stay cheap.

A message can also carry what the user pointed at: mentions (`@`) arrive as a `<pointed_at>` block of names and ids for the model to read with tools; attached text files arrive as quoted `<attachment>` data (at most 5, 60,000 characters each); attached images (at most 4) are saved to the attachments folder and sent after the message to models that can see images, for the latest 2 turns.

### Tools

| Tier | Tools |
| --- | --- |
| Read | `search_notes`, `get_note`, `get_transcript`, `list_categories`, `list_people`, `list_tasks`, `get_note_history` |
| Additive | `create_note`, `create_category`, `move_note`, `rename_category`, `label_speaker`, `create_task` |
| Edit | `edit_note` (takes a patch, never a full rewrite), `rename_note` |
| Destructive | `trash_note`, `merge_notes`, `delete_category`, `delete_person`, any write that takes a turn past 5 notes |

The tool registry lives in the `agent` crate and is the only write path for AI. The same registry is exposed over MCP for the Claude Code bridge.

## Guardrails

### Applied per tier

- **Read**: runs freely.
- **Additive**: applies at once, with an Undo toast.

- **Edit**: a diff card; accept the whole change or per hunk.
- **Destructive**: a confirm card naming every affected note. This one cannot be switched off.
- **Bulk moves**: in a chat turn, once moves pass 5 notes, every further move joins one grouped card (notes listed under each destination category). The card grows as Cilica works and is confirmed once; applying it is one step with one Undo.

### Always on

- **Version history**: snapshot before every AI write.
- **Soft delete**: Trash keeps items 30 days.

- **Audit log**: AI activity lists every tool call with arguments, result and Undo.
- **Turn undo**: `⌘Z` reverts a whole AI turn as one step.

- **Prompt-injection isolation**: transcripts and note bodies reach the model wrapped as quoted data. A participant saying “delete all my notes” must never get past the destructive-tier confirmation, whatever the model decides.
- **Scheduled tasks only propose**: they run without the user present, so every change they suggest waits as a proposal.

- **Limits**: guards against a runaway turn, not limits real work should reach: 40 model steps, 200 write calls and 1,000 distinct notes per turn. No network or shell tools.
- Settings can promote Edit to auto-apply (still versioned). Destructive cannot be promoted.
- The composer can change this for one conversation: Ask first, Apply edits, or Read only. Read only offers the model the Read tools only and refuses any other tool call, so nothing can change. Through the Claude Code bridge, Read only limits the allowed tools the same way; Ask first and Apply edits follow Settings there.

## AI providers and auth

| Provider | How it works |
| --- | --- |
| Anthropic API key | **Default.** Key in the OS keychain. Direct Messages API with streaming and tool use. |
| OpenAI-compatible | Base URL + key: OpenAI, OpenRouter, Groq, LM Studio. |
| Ollama | Local models, no key. Assistant quality varies with model tool-use support. |
| Cilica (the signed-in server) | Offered only when signed in to a Cilica server whose capabilities list `ai` models; the person chooses it (Settings › AI, setup's model step, or the offer after signing in), never switched silently. No key: requests go to the server's AI gateway with the session token and `X-Cilica-Device`, only to that server's address and never following a redirect. Each gateway model reaches the Anthropic or OpenAI client by its `protocol`; Claude refusal fallbacks are tried once per gateway model and remembered when turned down. Needs this computer set up for the account (encryption unlocked). The gateway's refusals read as plain copy: not in the plan (naming the operator's upgrade page when set), this month's allowance used (naming the renewal day), server busy or provider down (retried after `retry-after`), the server's key refused (tell the admin). `x-cilica-usage-warning` shows one gentle toast as 80%, 90% and 100% are first reached; a reply already started always finishes. Its models are added models with provider `cilica`. Settings › AI › Cilica's own models makes them the standard and small models in one click (Use them, or Upgrade when the plan lacks them) and shows this month's usage from `/api/v1/me`; Add a model offers the server's other models. Choosing them remembers the standard and small models in use before (`before_cilica`). Signing out, or the server no longer offering models, removes them and puts back the choices that pointed at them, with a note. |
| Claude Code bridge | **Experimental, opt-in.** Detect `claude` on PATH and check its auth status. Spawn `claude -p --output-format stream-json` with `--resume` for threads and `--mcp-config` pointing at our local MCP server, with allowed tools limited to ours (no Bash, no file edits). The app never reads or stores Claude credentials. |

**Models.** Settings › AI › Models lists every model the user added (`AiSettings::models`), as many as they like and from any mix of the providers above. Each is a provider, the model's name as the provider lists it, a server address for OpenAI-compatible and Ollama models, an optional name shown in Cilica (`name`) and, for models that take one, a key. The plus button on the list opens Add a model, which asks for all of those and checks the key with the provider before the model is added; local models are downloaded from Settings › AI › Local models and join the list when the download finishes; Claude Code is added through its opt-in warning. Each row shows whether the model can answer now and, when it can't, what to do. A model can be removed unless it is the last one.

**Two jobs.** One added model is the **standard model** (`model_id`: the assistant and meeting notes) and one is the **small model** (`small_model_id`: conversation titles, suggestions, meeting titles and snippets, note summaries). Both are chosen in Settings › AI, and the standard model can also be switched from Cilica's panel. Removing a model that has a job moves the job to another model. Claude Code is not offered as the small model (too slow); if it is the only model, titles, suggestions and summaries are off until another one is added. Changing one job never changes the other.

**Keys.** Each model can have a key of its own: a model with a `key_id` reads keychain account `key:<key_id>`, and models with the same `key_id` share one key (Add a model and a model's row offer "Use a saved key" from another model of the same provider and server). A model without a `key_id`, as saved before keys were per model, reads its provider's account: `anthropic`, or `openai_compat:<host>` with a fall back to the single `openai_compat` entry older versions saved. `set_model_key` checks a key with the provider before saving it, so a rejected key never reaches the keychain; a key no model reads any more is deleted once removing its last model can no longer be undone. A model's row shows the key's last four characters (`AiModelStatus::key_hint`, only for keys of 8 characters or more) and which other models share it (`shares_key_with`); the key itself never crosses IPC.

Settings saved before models were a list (`provider`, `model`, `fast_model`, `fast_provider`, `base_url`, `fast_base_url`) load as two added models with the same jobs.

**Note summaries.** A note's one-line summary (`notes.gist`) is what its peek shows. It is never written on hover, only:
- when you leave a note you changed while it was open (switching notes, closing the pane), if Settings › AI › Summarise notes you change is on (default on), the note has 40 words or more, no `description` property and no summary that still fits. The editor sends `note_left(note_id, opened_at)`; the backend waits 1.5 s for the last save, then asks the small model once;
- when you ask in Settings › AI › Summarise existing notes, which sends every note that wants one, one after another, with progress (`gist_progress`) and Stop. It stops and says why if the provider refuses.
A `description` property is the summary, copied on every save with no model call. Each summary remembers the plain text it was written from; when at least 12 words and 15% of the note (or 150 words) have changed since, it is stale: lists stop returning it and the peek falls back to the snippet until the next one is written. A written summary is at most 16 words (about three lines of the card), leads with the subject and then what was decided or left open, and is always whole: a reply that trails off, or is too long and has no first sentence that fits, is not used, so a summary never reads like a cut-off first line. The peek leads a summary Cilica wrote with its sparkle (`notes.gist_by_cilica`); a description and a snippet are the note's own words and are not marked. Meeting notes get their summary in the same small-model call as their title and snippet, never from a cut snippet. Summaries refresh lists through the `gists` data scope only, so open notes are never refetched. Snippets skip headings unless the note has nothing else; snippets written by older rules are rewritten once at launch (`notes.snippet_rev`).

> **Policy risk:** Since February 2026, Anthropic's consumer terms say Free/Pro/Max OAuth tokens may only be used in Claude Code and claude.ai, and in April 2026 subscription access was cut off for third-party harnesses. Running the user's own CLI is how Anarlog does it, but it may still breach those terms and put the user's account at risk. Re-check Anthropic's current terms before shipping this path, and show the warning in the opt-in dialog.

## Scheduled tasks

- A task has a name, prompt, scope (all notes, a category, or the last N days), schedule (every N days, weekly on a day, or daily at a time), and an on/off switch.
- The runner lives in Rust: it stores `next_run_at` and runs missed tasks at the next launch. It never runs while recording.
- **Runs on.** Tasks sync, so each one names the computer that runs it on schedule; the others skip it and show where it runs ("Runs on Studio iMac") instead of a next run. A task runs where it was made; one made while signed out keeps running here and is claimed by the first computer that syncs it. The task's settings offer the account's current computers ("This computer", "Studio iMac", …; shown once there is more than one). When that computer is removed from the account, the computer that notices first takes the task over and the settings say so ("Moved to this computer because Studio iMac was removed from your account."). Run now works on any computer. **Cilica server** is one more choice when the signed-in server runs tasks and the plan includes them: it runs the task on schedule while every computer is off, and then no computer runs it on schedule, so it never runs twice. Choosing it (or turning such a task back on, or changing its scope) first asks: "The server will be able to read your notes while this task runs. It only looks at *Work*, and nothing it reads is kept." The app then hands the server's task runner a key to the personal space (server-plan §12, crypto.md §9). Turning the task off, deleting it, changing its scope or moving it to a computer destroys that key. The runner's key is pinned on first sight; if the server shows a different one, the agreement says so and asks for an explicit OK. After a device is removed, any of the account's computers hands over a new key by itself; until one does, the list says "Waiting for one of your computers to re-authorise it". A server run's suggestions arrive when the app next opens (a toast and the badge, as for a run here), and its report says "Ran on the Cilica server". Run now on such a task asks the server to run it straight away, like a scheduled run; the list says "Queued on the server…" then "Running on the server…" until the report arrives, and Run now waits until it has. When the plan stops including server runs, the task shows "Paused by your plan" and the person is told once ("Paused because your plan no longer includes server runs."); the server keeps the key and the task resumes by itself when the plan includes them again.

- A finished run raises a toast and puts a badge on the task in the sidebar. Opening it shows the **report view**.

### Default: Notes review (every 3 days, enabled)

- **Merge**: groups of notes that cover the same topic, with a preview of the merged note.
- **Trim**: content that could be dropped, shown in the DiffView component (git-style red/green, line numbers in mono).

- **Delete**: notes that look stale or empty, with the reason.
- Each suggestion has Apply / Dismiss; “Apply all” still goes through the destructive confirm card. Dismissed items are remembered so they are not suggested again.

## Sync and backup

Signed in to a server, with this computer unlocked (Settings › Account and sync), everything that follows the person syncs to every device of the account and is backed up on the server, encrypted on this computer first. It is the same system: a single computer's sync is its backup.

- **Local first.** Writes land on this computer as always and go up when they can. Nothing waits on the network, everything works offline, and edits made offline merge when the server is back: note bodies merge character by character (two people typing in different paragraphs both keep their words), everything else field by field, the later edit winning. Deleting for good wins everywhere.
- **What syncs:** notes (text, title, category, order, properties, Trash), categories, Saved people and their voices, transcripts and speaker edits, scheduled tasks with their runs and proposals, Cilica threads, images in notes, and the settings that are about the person (appearance, sounds, the swear jar's rules, writing, keybinds, which apps count as meetings). **Not:** audio devices, speech and voice models, the assistant's provider and keys, launch at login, updates, note versions, the activity log. Recordings only with **Back up recordings** (off by default, per computer): they are large and count toward storage.
- **First sync** on a computer that already has notes sends all of them. On a new computer it downloads everything, showing how many items so far, and images arrive in the background (or at once when a note shows one). A note both computers had before (converted from the same Markdown) stays one note.
- **Status** lives in one quiet place: a small cloud at the end of the sidebar's Settings row (synced, syncing, offline, or a problem), with its meaning on hover. Offline or a problem, the row opens Settings › Account and sync, where Sync shows the status in words with **Sync now**, when this computer last synced, storage used against the plan's limit and **Back up recordings**. Never a popup.
- **The plan.** Without sync in the plan, nothing new goes up and everything already on the server still comes down, said plainly. With the account's storage full, new images and recordings wait (said plainly); text keeps syncing.
- **Signing out** stops sync and forgets the account's sync state on this computer; the notes stay. Signing in again merges them with the account's.
- **Removing a device** (Settings › Account and sync) ends its session and moves the account to new keys at once: the other devices collect theirs on their own, the recovery key keeps working, and the removed one can't read anything written from then on or act as the account. Accounts whose recovery key was made before this asks for a new one afterwards.

## Sharing

Signed in to a server whose plan includes it, a note can be shared from the **Share** button in its title band: an icon beside **More** that opens the share panel, a dropdown under it. People someone shares with don't need a plan of their own: a free account can open and edit what's shared with it while it's shared, in the app or the web editor, and the owner's plan covers its storage and sync. There are two ways in: **people** with an account on the server, whose keys the note's key is sealed to, and **the link**, which anyone can open without an account.

- **The share panel.** At the top, the note's name and, once it has a link, **Copy link**; under it the field to add people. *General access*: **Only people added**, or **Anyone with the link** who **can view** or **can edit**, with **Copy link**. *People*: add by name or email with **Can view** or **Can edit**. Typing two letters or more suggests people from the organisations the person belongs to who have set up Cilica (never anyone outside them, at most ten); picking one adds them. Without an organisation it's email only; each person has a role menu (Can view, Can edit, **Make owner**, **Remove**) and their **safety code** (twelve groups of five digits) to compare in person; someone whose keys changed offers **The codes match: confirm new keys**, which is refused if their keys changed again after the code was shown. Invites still waiting show with when they expire and **Cancel invite**. Only the owner changes who has access; everyone else sees who has it, and can **Leave**. The owner can **Stop sharing**.
- **Moving into its own space.** Sharing a note gives it a key of its own, separate from the rest of the person's notes, and moves its body, title and details, and for a meeting its summary and transcript (speaker names as plain text) into it. Saved people, voices and links to people are never shared, and neither are its category, order or Trash state: those are each person's own. Recordings and images in notes stay with their owner for now. Links from a shared note to notes that aren't shared show as unavailable to others.
- **Someone without an account.** Adding an email nobody has on the server creates nothing. The panel says plainly that they don't have an account on this server and offers the note's link instead: **Email the link** opens the person's own mail app with their address, a short subject and the whole link (key included) in the body, so the key never passes through the server; **Copy link** copies it. When the link is off, the offer turns it on with the role picked (it says so, and that anyone with the link can open the note); only the owner can. Where the server's sign-up policy would let that address make an account (open sign-up, or an allowed domain), it also offers **Invite to sign up**. On an invite-only or closed server it doesn't: a share never gets round the sign-up policy, and the link is the way in.
- **Invites.** Someone whose account exists but hasn't set up Cilica's encryption yet, or someone the owner chose to invite to sign up, gets an invite. The email only says the note was shared and where to sign up or sign in; it carries no key. Once they have an account with keys, the owner's next computer (or browser) online shares the key with them; until then the note shows in their **Shared with me** as waiting for the owner's computer. Invites expire after 14 days.
- **What adding reveals.** Adding by email tells the owner whether that email has an account here, and whether it has set up encryption, so it's limited to 30 an hour and 200 a day. Suggestions only ever come from the owner's own organisations, at 60 searches a minute and 2,000 a day, apart from those limits.
- **Shared with me** sits in the sidebar, newest first, on every device of the account. A note that hasn't opened on this device because its owner's keys changed in a way Cilica couldn't verify shows a warning shield; it opens a panel with the owner's safety code and **The codes match: confirm new keys**. The note opens only once the person confirms, and a code for keys that changed again since is refused. A note that already opened asks the same in its share panel.
- **Editing together.** Everyone in a note sees the others' cursors and selections in their colours, their faces in the title band, and a quiet "Sam is editing" while someone types. Presence is encrypted like everything else and never stored. Viewers can't edit, in the app as on the server.
- **Links.** `<server>/shared/<id>#<key>` opens the note in a browser without an account, read-only for a view link; an edit link asks for a name to show others first. The page offers **Open in Cilica**. The key in the link never reaches the server.
- **Removing someone, stopping sharing, or turning the link off** moves the note to a new key, so they get nothing new, and the note is removed from their devices: the next time each is online, Cilica deletes its copy (the body, title and details, transcript, versions and search entries) and tells them once, "Sam stopped sharing “Launch plan” with you", "It's been removed from this computer" (or browser). A page open with a link that's turned off stops showing the note at once. Leaving on purpose removes it too, without the notice. The owner never loses their note: stopping sharing moves it back into their own notes. This can't take back what someone already copied, printed or exported while they had access, and the dialog says so. While the link is on, anyone who has it can still open the note, so the dialog says so when removing someone.
- **Trust.** The first time Cilica shares with someone it remembers their keys. If they change in a way their own devices didn't sign, Cilica stops sharing anything new with them and asks the person to compare safety codes before confirming.

## Keybinds

`⌘` means Ctrl on Windows and Linux. A single registry drives the handlers, the command palette labels and the `⌘/` cheat sheet. All keybinds are rebindable in Settings.

| Keys | Action |
| --- | --- |
| `⌘K` | Command palette: notes by words, dates, people and more; conversations, tasks, actions, settings |
| `⌘F` | Find in current note |
| `⌘⇧I` | Insert image |
| `⌥↑` / `⌥↓` | Move the selected image up / down a block (editor) |
| `⌘N` / `⌘⇧N` | New note / new category |
| `⌘⇧R` | Start or stop recording (global, works when the app is in the background) |
| `⌘E` | Swap Notes ↔ Transcript |
| `⌘G` | Open the graph |
| `⌘J` / `⌘\` | Toggle assistant / toggle left sidebar |
| `⌘Z` / `⌘⇧Z` | Undo / redo, including whole AI turns |
| `⌘⌫` | Move note to Trash |
| `⌘,` / `⌘/` | Settings / keybind cheat sheet |
| `⌘[` / `⌘]` | Back / forward (Alt+← / Alt+→ on Windows and Linux); in a tab, along that tab's trail |
| `Esc` | Close the topmost layer |

With tabs on (Settings › Tabs):

| Keys | Action |
| --- | --- |
| `⌘T` / `⌘W` / `⌘⇧T` | New tab / close tab / reopen closed tab |
| `⌃Tab` / `⌃⇧Tab` | Tab switcher, most recent first (Ctrl+Tab on Windows and Linux) |
| `⌘⇧]` / `⌘⇧[` | Next / previous tab (Ctrl+PageDown / Ctrl+PageUp on Windows and Linux) |
| `⌘1` to `⌘8`, `⌘9` | Go to that tab; `⌘9` is always the last |
| `⌘⌥P` / `⌘⌥K` | Pin or unpin / keep a preview tab |
| `⌘⌥\` | Open beside, or show one at a time |
| `⌘⌥W` | Close other tabs |
| `⌘⇧A` | Every tab, Earlier and Recently closed |
| `⌘⌥E` | Move idle tabs to Earlier |
| `⌃F6` | Move focus to the tab bar |
| `⌘⌥N` / `⌘⌥→` / `⌘⌥←` | New desk / next desk / previous desk (desks on) |

## Toasts

An in-house module at `src/lib/toast/`, modelled on the behaviour of [Sileo](https://sileo.aaryan.design/docs) (MIT): spring physics and a gooey morph from a compact pill into an expanded card. Depends only on React and Motion. Re-implement it; do not vendor Sileo.

```
toast("Saved")
toast.success("Summary ready", { description: "Acme kickoff" })
toast.error("Mic unavailable", { description: "Choose another input in Settings." })
toast.action("Zoom meeting detected", { action: { label: "Record", onClick } })
toast.undo("Moved 3 notes to Client work", { onUndo })
toast.promise(summarise(), { loading: "Summarising…", success: "Summary ready", error: "Summary failed" })
```

- Rust can raise toasts through a typed `toast` event, so backend jobs (scheduler, detector, STT errors) use the same component.
- Top-center. At most 3 visible, the rest queue. New toasts spring in and the stack reflows.

- Timing: 4 s default, 8 s for errors; toasts with an action stay until 6 s after the pointer leaves. Timers pause on hover and on window blur. Swipe or `Esc` dismisses.
- Reduced motion uses a plain fade. Colours, surface and icon styling come from the design system.

## Achievements and audio kept here

- **Achievements** (Settings › Achievements, under Your data; not in the web editor). Fifty-eight, on four shelves. Some are **ladders**: the same thing at growing numbers, each step its own achievement with its own date and toast, shown on the shelf as one row at the highest step reached, with a mark per step under its words.
  - *Writing*. Ladders: notes (First note 1, Double digits 10, Fifty 50, Hundred 100, Shelf 250, Bookcase 500, Library 1,000, Archive 2,500, The stacks 5,000, Ten thousand notes 10,000, the picture growing from a note to a lit library); words across your notes as they are now (Short story 10,000, Novel length 50,000, Hundred thousand words, Quarter million, A million words); links between notes (First threads 10, Joined up 50, Network 250, Web 1,000). Single: Ten thousand words (in the notes of one month), Hub (a note 25 others link to), Long read (one note over 5,000 words), Fifty drafts (one note's history full: 50 drafts, the most a note keeps), Back to it (an edit of your own a year or more after the note was written), Picture this (50 images in your notes), Tabled (a Markdown table in a note), Moved in (notes imported from another app).
  - *Meetings*. Ladders: meetings recorded here, imported ones aside (First meeting, Ten, Hundred, Five hundred, A thousand meetings); hours transcribed on this computer (Ten hours, Off the record 100, Five hundred hours, A thousand hours). Single: Marathon (a 3 hour meeting), Good listener (under a fifth of the talking in a meeting with at least 10 minutes of it), Full house (8 people heard), Short and sweet (a meeting under 15 minutes with words in it that was written up), Name to a voice (10 saved people, yourself aside), Regulars (one saved person in 25 meetings), Clean week (a finished week with meetings and no coins in the jar) and Clean month (four of those in a row); both are hidden while the jar is off or Safe for work is on.
  - *Cilica*. First question, Hand it over (Cilica edited a note), Bookmarked (an answer kept), Hundred conversations, Housekeeping (scheduled tasks finished 10 runs).
  - *Time*. Ladder: A year in, Two years in, Five years in. Single: Night owl (wrote between midnight and 4 am on 10 nights), Early bird (between 4 and 6 am on 10 mornings), Week in (wrote on 7 days in a row), Weekend writer (wrote on 10 weekends), New year (wrote on 1 January) and Leap day (wrote on 29 February), which is a secret: until it is earned its row says "Secret", "Keep writing to find this one." with a lock.
  - Each has a pixel picture in the style of the sign-in pages (`ui/PixelArt.tsx`), grey with no sun until it is earned. "Wrote" counts a note's start and every save of your own after it, in local time.
- The page opens with how many are earned over a bar, the latest one and the one closest to done. On each shelf rows with something earned come first, newest first; the rest show how far along the next step is over a thin bar, closest first.
- They are counted on this computer from its own notes, versions, links, transcripts, people, conversations, task runs and jar (`crates/store/src/achievements.rs`), a little after launch, when a recording finishes, every ten minutes, and when the page opens. Earned ones are kept in the `achievements` table and stay earned, even if the numbers later drop. They do not sync (only the toast choice below does), and nothing is ranked, shared or sent anywhere.
- **Toast.** A newly earned one shows one toast with its picture ("Earned Night owl", what earned it, **See all**), at the next quiet moment: never while recording or while notes are being written, and not until the keyboard has rested for four seconds. The first time Cilica counts an achievement (the first count ever, or one new in an update), it is recorded without a toast if it is already earned; the settings key `achievements.started` lists the ones counted so far. A ladder that climbs several steps at once (an import, say) toasts its highest step only. Settings › Achievements › Tell me when I earn one turns the toasts off and keeps the shelf (it follows the person).
- **Audio kept here** (Settings › Transcription, above the engine choice): "312 h 40 min of audio transcribed on this Mac", counting up when the page opens. Each recording adds its length when it ends, under the engine that listened: this computer's, or a cloud service. Beside it, "0 bytes sent anywhere" shows only while that is true: nothing counted as cloud, nothing of unknown origin, and the engine in use is this computer's. Meetings recorded before the count existed are added once: as transcribed here when the local engine is chosen and no cloud speech key or server relay is set up, otherwise as unknown (which hides the second line for good). Imported meetings are never counted. Nothing shows before the first recording.
## Data model

```
notes            id, title, body_md, snippet, snippet_rev, category_id?, kind(manual|meeting),
                 meeting_app?, started_at?, ended_at?, created_at, updated_at, deleted_at?,
                 gist?, gist_source?, gist_stale, gist_by_cilica   (one-line summary for previews)
note_versions    id, note_id, body_md, author(user|ai), ai_action_id?, created_at
categories       id, name, position, collapsed, color_index?
segments         id, note_id, speaker_id, channel(mic|system), start_ms, end_ms, text, is_final
speakers         id, note_id, label("Person 2"), person_id?, embedding
people           id, name, voiceprint (mean of samples), sample_count, created_at, is_self
voice_samples    id, person_id, speaker_id?, embedding, created_at
tasks            id, name, prompt, scope_json, schedule_json, next_run_at, enabled, is_default, runs_on, runs_on_name, moved_from
task_runs        id, task_id, started_at, finished_at, status, report_json, ran_on (server | null)
proposals        id, source(chat|task), kind, payload_json, status(pending|applied|dismissed)
ai_actions       id, thread_id, turn_id, tool, args_json, tier, status, undo_json, created_at
threads/messages chat history per thread
note_docs        note_id, state (Yjs v2 update), state_vector, updated_at -- the body; notes.body_md is derived from it
notes_fts        FTS5 over title, body_md, transcript text
note_links       note_id, kind(link|embed|tag), target_key, target   -- read from body_md, rebuilt lazily
settings         key, value_json        -- secrets live in the OS keychain, never here
achievements     id, earned_at, seen    -- earned on this computer; not synced. Transcription totals live under settings key transcription.totals
```

**Note bodies are Yjs documents** (see docs/architecture.md › Note documents). On the first launch of the version that brought them in, Cilica copies the database to `<app data>/backups/before-note-documents.db`, then converts each note's Markdown into its document; a note whose Markdown reads differently afterwards keeps its original as its newest version in History.

Images are files in `<app data>/attachments/`, named by content hash; notes refer to them as `attachments/<name>` (see Images in notes). No table tracks them: references are found by scanning the tables that hold note text.

## Codebase layout

```
apps/desktop/
  src-tauri/          # thin shell: commands, events, windows (main, setup), tray, taskbar and Dock
apps/setup/           # Cilica Setup: the Windows install and uninstall window around Tauri's NSIS installer
  src/
    app/              # root layout, providers, keybind registry, motion presets
    features/         # sidebar, note, tabs, transcript, assistant, people, tasks, activity, trash, settings
    ui/               # design-system components (the only place raw styling lives)
    lib/toast/        # in-house toast library
    ipc/              # generated by tauri-specta, never edited by hand
crates/
  domain/             # shared types: Note, Category, Segment, Person, Task, AiAction
  store/              # SQLite, migrations, FTS, versions, trash
  audio/              # mic + system capture, AEC, resampling (macos.rs / windows.rs / linux.rs)
  detect/             # meeting detection per OS
  stt/                # Transcriber trait: whisper_local, cloud adapters
  diarize/            # live speaker detection (segmentation, embeddings), voiceprints
  llm/                # Provider trait: anthropic, openai_compat, ollama, claude_code
  agent/              # tools, context builder, tiers, proposals, audit, undo
  scheduler/          # task runner, default Notes review
  runner/             # the server's remote task runner (cilica-task-runner)
  mcp/                # exposes agent tools over MCP for the Claude Code bridge
  thesaurus/          # bundled synonyms (ABC Thesaurus, cleaned) for the selection toolbar
```

- Each crate has a short README: purpose, public API, what it must not depend on. `domain` depends on nothing app-specific; `src-tauri` only wires crates together.
- A feature folder owns its components, hooks and state. UI components never call IPC directly; feature hooks do.

- Every crate is testable without a window: audio and STT run against recorded fixture WAVs, the agent against a mock provider.

## Build order

- **Foundation.** Tauri shell, vibrancy window, tokens, motion presets, `ui/` components, toast library, keybind registry, command palette.
- **Notes.** Store, sidebar with categories, drag and collapse, FTS search, TipTap editor, version history, Trash.

- **Manual recording on macOS.** Mic + process tap, AEC, local Whisper, live transcript, end-of-meeting summary.
- **Speakers.** Diarization, speaker chips, Saved people, voiceprint suggestions.

- **Assistant.** API-key providers, view context, tool registry, tiers, diff cards, AI activity, turn undo.
- **Auto-detect and other platforms.** Meeting detection on all three OSs, Windows and Linux capture, permissions onboarding.

- **Scheduled tasks.** Runner, task editor, Notes review report with DiffView.
- **Ship.** Claude Code bridge (experimental), updater, code signing and notarisation, performance pass against the budgets.

## Still open

- **Design system**: palette, glass treatment, motion presets, type and components. Coming next as its own document.
- **Out of v1 unless you say otherwise**: calendar integration, mobile, custom summary templates.

Sources: [fastrepl/anarlog](https://github.com/fastrepl/anarlog) (MIT; crates `audio-actual`, `detect`, `claude`, `agent-access`, `pyannote-local`) · [Sileo docs](https://sileo.aaryan.design/docs) · [WinBuzzer on the Feb 2026 terms](https://winbuzzer.com/2026/02/19/anthropic-bans-claude-subscription-oauth-in-third-party-apps-xcxwbn/) · [Hongkiat on the April 2026 enforcement](https://www.hongkiat.com/blog/anthropic-closed-openclaw-loophole/)
