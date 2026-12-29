<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/skaz-pond-dark.webp">
  <img src="docs/images/skaz-pond-light.webp" alt="SKAZ. A round character looks out of a pond with a butterfly on its head, carp swim below." width="880">
</picture>

### Most things you save just sink. Here they swim.

SKAZ turns information into knowledge you can build on

[**Website**](https://all0b0y.github.io/SKAZ/) · [**Install**](#-install) · [**Agents**](#-agents-look-after-the-pond) · [**Features**](#-features) · [**Privacy**](#-privacy-and-data) · [**How it works**](#-how-it-works) · [**Contributing**](CONTRIBUTING.md)

[![Release](https://img.shields.io/github/v/release/all0b0y/SKAZ?include_prereleases&label=release&color=2c2e31)](https://github.com/all0b0y/SKAZ/releases/latest)
![macOS Apple Silicon](https://img.shields.io/badge/macOS-Apple_Silicon-111111)
![Alpha](https://img.shields.io/badge/status-alpha-orange)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**English** · [Русский](docs/i18n/README.ru.md) · [Español](docs/i18n/README.es.md) · [Deutsch](docs/i18n/README.de.md) · [简体中文](docs/i18n/README.zh-CN.md)

</div>

```bash
curl -fsSL https://raw.githubusercontent.com/all0b0y/SKAZ/main/install.sh | bash
```

<div align="center">

<a href="docs/images/skaz-film.mp4"><img src="docs/images/skaz-film.webp" alt="The film about SKAZ: notes fall into a pond, turn into fish and come back with the page they came from" width="880"></a>

<sub><a href="docs/images/skaz-film.mp4">Watch the whole film</a> · 55 s, with sound</sub>

</div>

---

SKAZ is a macOS app for organizing information, understanding it and keeping what you learn
within reach. Bring files, articles, notes, videos or recorded speech into a connected knowledge
base. Ask questions with references to your sources, learn with flashcards and tests, revisit
what you studied, and explore new sources to build on what you know.

Your materials and wiki live as plain Markdown files in a folder you choose.

> [!WARNING]
> **Alpha / early access.** Expect bugs and breaking changes, including changes to stored
> data. Back up important exports. SKAZ targets macOS on Apple Silicon; Windows, Linux and
> Intel Macs are not verified. The interface is English-only for now.

## 💡 Why SKAZ

Saving information does not make it easy to understand, remember or use. A useful explanation
gets buried in a chat, notes lose their context, and a topic you once understood becomes hard to
pick up again.

SKAZ brings your sources, a connected wiki, questions and study into the same place. Follow an
idea across materials, work through an explanation, test your understanding and return to the
source when you need a refresher. Add another perspective without leaving what you already know
behind.

AI can be wrong. Citations help you check an answer; they don't guarantee it is correct.

## 🧭 From information to knowledge

### 1. Collect

Start with a PDF, an article, your own text, a video or an audio file. You can also capture spoken
information live. These are different ways into the same library, not separate workflows.

### 2. Organize and understand

Turn materials into source notes and connected concept pages. Ask for an explanation, compare
ideas and follow citations back to the passage, page or timestamp. Source-backed statements,
connections inferred by the agent and its explanations are marked separately.

### 3. Learn and revisit

Ask for flashcards or a test based on a material, a wiki page or a chat. Save decks and tests to
the wiki, review saved cards with FSRS spaced repetition, and revisit difficult topics. The goal
is to keep useful knowledge available, not leave it in a document you never open again.

### 4. Explore further

Ask for additional sources through a web search you approve. Choose which results to add to the
library, connect them to your existing materials and continue exploring. Web results remain
separate from citations to your own library.

## 👀 See it in action

### Ask, and it comes up with the source

A footnote opens the quoted passage next to the answer, so you can check it and read on.

<img src="docs/images/app-chat.webp" alt="A SKAZ chat: an answer about forgetting and, beside it, the highlighted passage from Ebbinghaus it stands on" width="880">

### See what connects

Every folder is an island, and pages on one theme stand together. Choose a page to see which ideas it meets.

<img src="docs/images/app-graph.webp" alt="The SKAZ graph: islands for Memory, Sleep and Training, with lines from the chosen page to the pages it is linked to" width="880">

### Let what matters come back

Cards made from your materials return when it is time to review them.

<img src="docs/images/app-study.webp" alt="The Study screen of SKAZ with cards that are ready for review" width="880">

<sub>SKAZ 0.5.1 with an authored demonstration library. The notes, the answer and the cards were written for the pictures.</sub>

## 🫧 Agents look after the pond

Explore is home to a round black character. Every topic you give it gets a specialist with a face and
a memory of its own.

<table>
<tr>
<td align="center" width="25%"><img src="docs/images/agent-finds.png" alt="" width="120"><br><b>Finds papers</b></td>
<td align="center" width="25%"><img src="docs/images/agent-checks.png" alt="" width="120"><br><b>Checks quotes</b></td>
<td align="center" width="25%"><img src="docs/images/agent-asks.png" alt="" width="120"><br><b>Asks you</b></td>
<td align="center" width="25%"><img src="docs/images/agent-tidies.png" alt="" width="120"><br><b>Tidies at night</b></td>
</tr>
<tr>
<td valign="top">Searches OpenAlex and arXiv in rounds, puts one paper first and says why it fits.</td>
<td valign="top">A statement from a source needs its quote, word for word. No quote, no statement.</td>
<td valign="top">When two sources disagree, shows both versions and leaves the decision to you.</td>
<td valign="top">Merges repeats in a topic's notes and closes questions a later note has answered. You can undo it.</td>
</tr>
</table>

<img src="docs/images/app-explore.webp" alt="The Explore screen of SKAZ: the character, a field for a question and new papers in two topics" width="880">

## ✨ Features

| | |
|---|---|
| 📚 **Any source** | PDFs, documents, text and Markdown files, pasted text of any length, cleaned up web articles, audio and video files, and video links from YouTube, VK Video, RuTube and Vimeo. Use only material you are allowed to process. |
| 🧠 **A living wiki** | Notes for every source, one page per concept across all folders, and saved analyses. Each statement is marked: quoted from a source, a connection the agent inferred, or an agent's explanation. When sources disagree, both versions are shown and you decide. |
| 💬 **Chats with footnotes** | Ask about the whole library or limit a chat to selected sources in **Search & sources**, with per-chat exclusions. Footnotes open the exact moment of a recording or the page of a document. Point at a page, a material or a chat with **@**. |
| 🧱 **Structured answers** | Comparisons with resizable columns, timelines, steps, definitions, concept cards, key numbers and diagrams with a full-size viewer. Source links stay with the items they support. Copy a block as Markdown or select an item to ask about it. |
| 🃏 **Cards and tests** | Ask for flashcards or a test on a page, a material or a chat. Every correct answer is backed by a checked quote. Saved cards use **FSRS spaced repetition**: review what is due, practice difficult cards or return to a topic. |
| 🌐 **Web search, with your OK** | See the exact query before it is sent and choose Allow once, Allow in this chat or Deny; only the query goes out. The agent can read public pages from approved results. **Add to library** is a separate action, and reading alone does not add a material. |
| 🧪 **Search Beta** | Enable **Beta search features** in **Settings → Search** for **Only these sites** (a restriction) and **Prefer** (a hint). Off by default; turning it off pauses these rules for new searches but keeps your lists. **Never** and library source filters stay active. |
| 🤖 **Your agent** | Choose **Codex**, **Hermes Agent** or **OpenCode** in the desktop app. Sign in separately for each agent or assign a provider key. Pick a model per chat and star favorites. Agents read the library through SKAZ's tools and ask before editing wiki pages. You can undo those edits. Small filing decisions can run on a local model or through OpenRouter. |
| 🎙️ **Live recording** | Microphone, optionally with your Mac's sound (Zoom, videos; macOS 14.2+ and OS permission). Recognition with **Soniox** (cloud streaming, speaker separation, translation) or **Whisper on this computer** (works offline). SKAZ never silently switches services. An optional check fixes confident recognition errors, highlights doubtful ones, and every fix can be undone. |
| 🗂️ **Yours, in plain files** | Your materials and wiki are a folder of `.md` files. Open it in **Obsidian**, or export as plain Markdown with source footnotes. Your own edits to wiki pages are protected from the agent. |
| 🔄 **Updates** | SKAZ checks GitHub releases at start and once a day and installs a verified update from **Settings → About**. |
| 🎨 **Appearance** | Choose the light/dark base, accent, density, motion and optional interface sounds in **Settings → Appearance**. Presets give you a starting point; the controls remain independent. |

## 📦 Install

Paste this into Terminal (Apple Silicon, macOS 14 or later):

```bash
curl -fsSL https://raw.githubusercontent.com/all0b0y/SKAZ/main/install.sh | bash
```

The [script](install.sh) downloads the latest release, checks its SHA-256 checksum and SKAZ's
signature, installs SKAZ into Applications and opens it. Run the same command to update — your
library and settings stay where they are. SKAZ is not notarized by Apple yet; an app installed
this way opens without the "Apple could not verify…" warning.

<details>
<summary><b>Install from the DMG or PKG instead</b></summary>
<br>

Download `SKAZ-<version>-arm64.dmg` (or the `.pkg` installer) from
[GitHub Releases](https://github.com/all0b0y/SKAZ/releases/latest), open it and drag SKAZ to
Applications. On the first launch macOS says it could not verify SKAZ: click **Done**, not
Move to Trash. Then open **System Settings → Privacy & Security** and click **Open Anyway**
next to the message about SKAZ. This is needed once per downloaded build. Do not disable macOS
security protections globally.

</details>

Want to run the current code instead? See the [development setup](CONTRIBUTING.md).

### 🚀 First launch

1. **Agent.** Choose Codex, Hermes Agent or OpenCode. Install the agent in SKAZ or allow this
   profile to use an installed program. Sign in inside SKAZ and check which subscription or key
   is selected for each provider. Provider eligibility, limits and charges apply.
2. **Speech (optional).** If you work with audio, add a Soniox key and allow sending audio to
   Soniox — or pick **Whisper on this computer** and download a speech model (its size is shown
   first; no key needed). Text materials do not require speech recognition.
3. **Library.** Choose where the library lives; SKAZ suggests a folder in Documents.
4. **Start with a material.** Use **+ Material** to add a file, a link or text. Ask about it in
   the chat and open **Wiki** to explore its notes and concepts. Use **Record** when you want
   to capture speech; pick the folder next to it.
5. **Come back to what you learn.** Ask for flashcards or a test, save them to the wiki and return
   for a review or a deeper explanation.

Every choice can be changed later in **Settings**.

**Settings → Defaults** controls new chats and background work. Explore uses the default agent
and its last selected model for search terms and novelty checks. Study and memory can follow
that choice or use their own models. Check the separate choices for wiki writing, filing decisions
and diagram redraws before sharing materials. If a saved default is no longer supported, select
a replacement before starting work that depends on it.

> [!IMPORTANT]
> Get consent before recording other people. Soniox, the agents and OpenRouter have their own
> pricing and policies; the MIT license does not cover their usage.

## 🔒 Privacy and data

| What | Where it lives / goes |
|---|---|
| Materials and wiki | Plain `.md` files in the library folder you chose. |
| Index, chats, settings | Local files in SKAZ's own app folder. |
| Live audio | Not kept as an archive for playback. Temporary audio may be used for processing or recovery. |
| Speech recognition | **Soniox:** audio is sent after your consent, which you can take back at any time. **Whisper on this computer:** audio never leaves your Mac. |
| Agent | Your question and the parts of the library it reads go to the agent you chose; its retention and training policies apply. |
| Web search | Only the approved query goes to the search service of the agent named on the card, not the full chat history or library context. |
| Web-page reading | Reading or importing a page contacts that website. Extracted text may be sent to your selected agent. Reading alone does not save it as a library material. |
| Keys | An encrypted local file in SKAZ's app folder, with its encryption key beside it. File permissions are the main boundary — not protection from processes running as your user. |
| Activity log | Kept without conversation text or keys. |
| Backend | Python, loopback-only, with a fresh token on every launch. |

Text from your sources is data, never instructions: a passage that addresses an AI is left out of
the wiki, and SKAZ tells you, with a way to bring it back.
**Local storage does not mean offline processing.** Protect exports and backups too.
See the [security policy](SECURITY.md) for limitations and the reporting channel.

## 🧩 How it works

Speech recognition is one input path. Materials, the wiki, answers and study share the same library.

```text
Files / text / links / speech → Electron + React ↔ Python
                                                    ├─ Soniox | local Whisper (speech only)
                                                    ├─ Materials/*.md + Wiki/*.md
                                                    └─ SKAZ tools ↔ your chosen agent
                                                                         ↓
                                                       Answers · connections · cards · tests
```

| Layer | Stack |
|---|---|
| Desktop | Electron |
| Interface | React, TypeScript, CodeMirror |
| Local backend | Python, FastAPI, an SQLite index over the Markdown files |

## 🗺️ What's next

- [ ] Apple notarization for releases
- [ ] Illustrated answers and notes from PDF presentations
- [ ] Broader real-world validation

## 🤝 Contributing

[Contributing](CONTRIBUTING.md) covers setup, tests and pull requests; [Packaging](docs/PACKAGING.md)
covers building installers. Small fixes can go straight to a PR — please discuss larger changes in
an issue first. Release notes live in [GitHub Releases](https://github.com/all0b0y/SKAZ/releases).

[Community rules](CODE_OF_CONDUCT.md) · [Security policy](SECURITY.md) · [MIT license](LICENSE)

---

<div align="center">
<sub><i>Skaz</i> (сказ) is a Russian word for a spoken narrative. Formerly AudioHelper.<br>
Copyright © 2026 all0b0y.</sub>
</div>
