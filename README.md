<div align="center">
  <img src="apps/desktop/src-tauri/icons/icon.png" alt="Cilica logo" width="160" height="160">
  <h1>Cilica</h1>
  <p><strong>Local notes app with an AI assistant and a bot-free meeting summariser</strong></p>
  <p><a href="https://github.com/CilicaApp/client/releases/latest"><strong>Download Cilica</strong></a> for macOS, Windows and Linux</p>
</div>

Cilica is a free, open-source desktop notes app with an AI assistant and a meeting summariser. You write in Markdown and organise notes into categories, and Cilica, the built-in assistant, can read and edit all of them: sort them, summarise them, tidy them up, or answer questions about them. When you're on a call, the meeting summariser records your microphone and your computer's audio, with no bot joining. It transcribes the call on your computer and turns it into a note with a summary, decisions and action items.

<p align="center">
  <img src="docs/screenshots/01-assistant.jpg" alt="A meeting note with the Cilica assistant open, having moved a note into a category with an undo button">
</p>

## Why I made it

I wanted something like Granola or Anarlog. Granola is a paid subscription, and I didn't want to pay for it. Anarlog is free, but its interface didn't appeal to me, it was missing features I wanted, and it felt unpolished. So I built the notes app I wanted to use, with meeting summaries built in: private, local-first, polished and free.

## Features

- **Markdown notes** in a rich editor, stored as plain Markdown, with full version history you can restore from
- **Note categories** to keep notes organised
- **Links and a graph.** Link notes with `[[links]]` as in Obsidian, see what links back to a note and which notes mention it, and explore everything in the graph (⌘G).
- **Images, tables and equations.** Paste or drop in images and search the text inside them. Filter, sort and sum tables. Write equations in LaTeX.
- **An assistant with read and write access.** Cilica can sort notes into categories, summarise, find action items, draft follow-ups, and rewrite or tidy notes. Every change can be undone, edits show a diff, and Cilica asks before deleting anything.
- **Meeting transcription and summaries.** Records any call app with no bot, transcribes on-device with Whisper, labels speakers, and writes a summary with decisions and action items.
- **Bring your own AI provider:** Anthropic, OpenAI, OpenRouter, or local models through Ollama or LM Studio
- **Scheduled tasks.** Cilica works through your notes on a schedule, for example a weekly digest or a notes review, and leaves suggestions for you to approve.
- **Private by default.** Notes, audio and transcripts stay on your computer, and API keys are stored in the OS keychain.
- **Search everything** with ⌘K, across notes and transcripts, or ask Cilica straight from the search bar
- **Saved people.** Cilica learns voices and suggests who is speaking in future meetings.
- **Import from 46 other apps**, including Obsidian, Notion, Apple Notes, Granola, Otter and Fireflies. Importing again skips notes you already have, and any import can be undone.
- **Tabs**, if you like working that way. Turn them on in Settings › Tabs.
- **Themes** with pixel-art scenes, each in a light and a dark version, and achievements to earn as you write and record

<table>
  <tr>
    <td><img src="docs/screenshots/02-transcript.jpg" alt="Meeting transcript with speaker labels and key quotes"></td>
    <td><img src="docs/screenshots/03-search.jpg" alt="Search across notes, with an option to ask Cilica"></td>
  </tr>
  <tr>
    <td align="center">Transcripts with speaker labels</td>
    <td align="center">Search, or ask Cilica</td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/screenshots/04-tasks.jpg" alt="Scheduled tasks: notes review and weekly digest"></td>
  </tr>
  <tr>
    <td colspan="2" align="center">Scheduled tasks</td>
  </tr>
</table>

## Platforms you can import from

Bring your notes with you. **Settings › Import** finds what's already on your computer, such as an Obsidian vault, Apple Notes, or Anarlog and Meetily meetings, and tells you how many notes it will bring in. For other apps it shows the export steps, or takes an API key for the meeting note takers that offer one. It also tells you what won't come across, like Obsidian canvases.

<p align="center">
  <img src="docs/images/import-apps.svg" alt="Apps Cilica imports from: Obsidian, Apple Notes, Notion, Evernote, Bear, Logseq, Google Keep, Google Docs, OneNote, Craft, Reflect, Joplin, Mem, Granola, Anarlog, Meetily, Fireflies, Fathom, Otter, tl;dv, Circleback, MeetGeek, Jamie, Limitless, Read AI, Grain, Sembly, Tactiq, Krisp, Bluedot, Avoma, Fellow, Supernormal, Notta, Plaud, MacWhisper, Superwhisper, Shadow, Notion AI Meeting Notes, Voice Memos, Zoom, Google Meet, Microsoft Teams, Webex, Slack huddles, Microsoft Loop">
</p>

Anything else comes in from files: Markdown, Word, text, HTML, CSV, Evernote exports, VTT and SRT transcripts, or a zip of any of these.

## Download

Get the latest version from the [releases page](https://github.com/CilicaApp/client/releases/latest). Cilica updates itself after that.

| Platform | File to download |
| --- | --- |
| macOS 14.4 or later, Apple Silicon | `Cilica_<version>_aarch64.dmg` |
| Windows 10 or 11 | `Cilica_<version>_x64_Setup.exe` |
| Linux (x86_64) | `.AppImage`, `.deb` or `.rpm` |

macOS is the main platform. Windows and Linux builds get less testing, so please [open an issue](https://github.com/CilicaApp/client/issues) if something doesn't work. On Linux, recording meetings needs PipeWire.

## Build from source

You only need this if you want to change Cilica. Requirements: Rust (stable), [bun](https://bun.sh), cmake, and the Xcode command line tools on macOS.

```bash
bun install
bun run dev
```

See [CLAUDE.md](CLAUDE.md) for commands and conventions, [docs/spec.md](docs/spec.md) for behaviour, and [docs/releasing.md](docs/releasing.md) for signed builds.

## License

The Cilica desktop app is open source under the [GNU AGPL v3](LICENSE). You can use, change and share it, including at work. If you share a changed version, or run one for other people over a network, you must publish your source under the same licence.

Versions up to and including 0.9.0 were licensed under Apache 2.0 and stay available under those terms.

The Cilica server (sync and team features) has its own licence, the [Cilica Server License](licenses/SERVER-LICENSE.md). It's free for individuals, non-profits and organisations of up to 10 people. Larger organisations need a [commercial licence](licenses/COMMERCIAL-LICENSE.md). See [docs/licensing.md](docs/licensing.md) for the whole picture.

"Cilica" and the Cilica logo are trademarks. A fork must use its own name and logo. See the [trademark policy](TRADEMARKS.md).

Contributions need a signed [contributor licence agreement](licenses/CLA.md). See [CONTRIBUTING.md](CONTRIBUTING.md).

Copyright (C) 2026 Neo Haggard.
