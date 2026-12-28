# SKAZ r052 interface

The local branch `codex/052-interface` starts at `spec/052-ui-contracts` (`5b4ad244`). No changes were pushed.
The 78 commits below cover implementation and verification through `aa2a7fe8`. They use the local identity `Codex <codex@localhost>`.

## Targeted Playwright and Oxlint follow-up

At `d76f9355` all **37 selected cases passed in one 4.9 minute run** on Linux under Xvfb, with one worker, no retries and reference recording off. The code matched the Git archive. `npm run lint` reported zero warnings and zero errors across 986 files in the clean checkout. TypeScript, the BB build and the application build passed. Vite still warned about large renderer chunks. The separate working directory containing the external mockup and Playwright cache also exposed generated JavaScript to Oxlint, so the clean run kept both outside the checkout.

The [replay list](r052-playwright-recheck.txt) contains the 37 failures from the December run, across 24 files. Only the reduced-motion case changed its title. The 105 passing cases, two skips and 132 cases that never ran are outside this replay.

| Cases | What changed | Commits |
| ---: | --- | --- |
| 6 | Milk now has the mockup’s continuous frame and sheet. The full tour has legible hints, the pane checks measure a 44 px title bar, and cited claims keep readable status and source columns. Vite warms the drag harness before pointer timing starts. | `89e09c7d`, `9ecfb2ce`, `87c539f9`, `995a525f` |
| 9 | Chat cards keep their size and flip geometry. The checks follow the current chat scale, focus summary, account and model settings, catalog navigation and static loading tree under reduced motion. | `5d30b8d0`, `56a1c4d2` |
| 6 | Electron tests follow the current onboarding sequence, ME Graph controls, recording catalog and native drop targets. The tray test checks both the persisted hint and the system case where notifications are unavailable. | `7b0d82da`, `ae61962e`, `d76f9355` |
| 16 | Tools checks cover the required source check before adding a tool, cancellation, restart, chat fallback, previews, keyboard navigation, motion and the offline r052 visual reference. Linux verifies the BB process group with the system `lsof` and prepares its policy database with networking blocked. | `b573ab6b`, `78e01923`, `02869ee9`, `2b9ee2ae` |

During an earlier combined replay, external npm lookups outlived Electron and the ME Graph and native intake cases timed out. The affected tests now isolate provider discovery in a temporary home with offline npm settings. The original deadlines remain in place.

The visual samples come from the offline r052 HTML with Milk selected. The chat dialog reference uses Export, which shares the dialog frame with the file preview. The test checks the actual width, height bounds, colours, radius and shadow before sampling the edge. Both surfaces use a neutral background and a 310 px minimum height during that sample to avoid a Chromium tile boundary. The 64 × 38 sample, four-pixel tolerance and negative control with the shadow removed remain in place. The product checks still measure tab motion in both directions and mid-flight reversal.

The 46 Oxlint errors affected ten files and were fixed in `bcccf70d`, `53170a74` and `f6cfa4cd`. Changes include runtime checks for browser commands and snapshots, typed permission callbacks, explicit grant serialization, awaited dispatch tests and validation of the product lint counts. The lint rules and zero baseline are unchanged.

For a Linux replay, use a clean checkout with the locked dependencies, Playwright Chromium, Electron, Xvfb, `lsof`, Python 3 and `libseccomp.so.2` (libseccomp2, LGPL-2.1). Point `SKAZ_MOCKUP_SRC` at the external `r052-paper/src/js` directory. Keep the temporary directory outside hidden directories so the real file importer can read the test files.

```sh
export TMPDIR=/tmp
(cd backend && uv sync --locked --extra local-asr)
npm run build:bb
npm run build
xvfb-run -a node_modules/.bin/playwright test --test-list docs/r052-playwright-recheck.txt
```

## December review follow-up

The original checks below describe one run at `aa2a7fe8`. The December review reproduced two intermittent backend failures on both the reviewed revision and `5b4ad244`. It also found four differences from the mockup that the original tests missed. The follow-up uses the wiki audit fixes through `3e6f342f` and keeps the same route register.

| Commit | Change |
| --- | --- |
| `a7e95549` | Share the figures request across reader pages and cache page layouts by verified document digest and model version |
| `d3047283` | Check the exported chart against original paths or scan pixels and independent printed values |
| `10c1cda7` | Signal a pause before waiting for a potentially slow status read |
| `ae9020b9` | Use the configured Notes agent for editable reader drafts and prevent duplicate starts under React StrictMode |
| `a94b7386` | Rebuild derived page layouts with the file index and hold the shared request in a React ref |
| `375fac49` | Verify fresh Markdown by digest when file size and timestamps could hide an edit |
| `f88e3da9` | Generate structured cards with the configured agent and bind creation to the reviewed preview |
| `b9e3551d` | Enable the five [review regressions](../backend/tests/knowledge/test_r052_review_bugs.py) as ordinary tests |
| `3169b704` | Verify the preview tag and created page ID through the Electron request handler |
| `b0f4ed8f` | Keep retired claims and uncited agent explanations out of the card evidence |
| `75f97e85` | Enforce the model budget while a structured deck response streams |

### Behaviour and limits

- **Reader notes.** The initial specification contained G01–G12. In a later instruction the owner named the draft and save workflow G13, asked to preserve the immediate publishing job and put it on the owner list if unused. The implementation used the G13 label in `39977fe0`. No committed revision of `gaps.ts` recorded G13. The draft now uses the Notes writer over all readable, corrected, allowed fragments, including highlights and comments. Long materials are split into parts. The material can be outside the wiki. Discard cancels outstanding work and drops the temporary draft. Each Save creates a separate user-authored note.
- **Decks.** The agent receives the allowed passages and returns `skaz_study_deck`. With `count: null` it chooses the number of useful cards up to 60. Explicit counts must be 1–60. The preview shows the accepted cards after citation and kind checks. A valid quote demonstrates that the passage exists. These checks cannot prove that every phrasing or inference is correct. Review remains important. Missed questions use the finished test's checked answers.
- **Saving a preview.** Renaming preserves the cards. The UI returns the preview's ETag as If-Match. A mismatch, an evicted preview or a server restart requires review again. The job's Location identifies the new page even if the title was taken. Direct API creation without a previous preview remains supported. The JSON contracts are unchanged.
- **Scan cost.** A synthetic 300-page PDF with a repeated full-page image took 47.945 s for the first listing, 0.027 s for the next and 0.016 s after closing and reopening the library in the same process. Counters across the three calls showed 300 renders and 300 layout runs in total. These are single WSL measurements with the bundled model. The first request still processes the entire document.
- **Redrawn.** The [overlay check](../backend/tests/knowledge/test_figures_overlay.py) projects the exported table using the renderer's axis mapping and compares it with original PDF paths or scan ink. Unmatched geometry or conflicting printed values block the redraw. The tolerances remain 0.5 pt and 2 px respectively. Older stored charts without a verified overlay retain their table as a draft. In a Tesseract check on the original image, WebP and greyscale variants, a printed 30 over a bar measuring 20 failed in all three.
- **Intermittent failures.** The reviewer saw the pause failure in 4 of 8 runs and the interrupted rescan failure in 10 of 12. Both tests passed 24 times each here before the fixes. A delayed status read and identical file timestamps reproduced the two causes in controlled tests. The updated scanner keeps a temporary digest for fresh files and releases it after a stable verification. Later scans can reuse the file identity alone.

### Follow-up verification

The final implementation is `75f97e85`. The frontend and Electron files are identical to the tested snapshot `3169b704`. The last two changes cover Python evidence selection and the streaming budget. Tests used isolated Git snapshots under Linux in WSL. No real provider credentials or paid model calls were used. The API tests exercise the actual jobs, source readers, prompts, validation and persistence with scripted model responses.

| Check | Result |
| --- | --- |
| TypeScript, Ruff, generated API type check | Passed |
| Full pytest with the locked local speech dependencies and TypeScript installed | 4,271 passed, 5 skipped because the macOS PDF rasterizer `sips` was unavailable, 2 deprecation warnings |
| Full pytest on disk without optional `faster-whisper` | 4,270 passed, 6 skipped including the silence detector, 2 deprecation warnings |
| Standard Vitest, four workers | 2,509 passed and 4 skipped across 323 files |
| Full Vitest with `SPEC_GATE=1`, four workers | 2,511 passed, 1 platform skip and 1 expected failure for the [59 unplaced routes](#routes-awaiting-the-owner) |
| Build | Passed with Vite's renderer chunk-size warning |
| Electron shell under Xvfb | Both tests in [smoke.spec.ts](../scripts/smoke.spec.ts) passed against the real backend with an isolated user profile |
| Oxlint | 46 errors. The count per file and rule exactly matched the `5b4ad244` log. All changed TypeScript files passed |
| Additional full Playwright suite | 105 passed, 37 failed, 2 skipped, 132 did not run after earlier failures in the suites |

Both full runs used `uv run --locked pytest -q -p no:cacheprovider`. The pause and rescan tests passed in both. The warnings concern Starlette's HTTPX test client and the AnyIO BlockingPortal alias. No skip or expected-failure marker was added.

The wider Playwright run covers older designs and platform integration. Failures included differences in text size, panel contrast, pane dimensions, onboarding and settings controls, the tray fixture, and five checks requiring the absent `.dev/docs/0.4.1/tools-skills-files/refs/tools/index.html`. Of the 37 failing scenarios, 36 also failed when replayed on the pre-review snapshot `3e6f342f`. This comparison matches test names. The reduced-motion test stopped at different assertions. The remaining material drag test timed out loading the harness before the drag and passed in isolation on the final renderer with the original timeout.

This was the last full Playwright run before the targeted follow-up above. The built development shell was tested on Linux. The installed macOS DMG and live model providers remain unverified.

## Original checks through `aa2a7fe8`

The checks ran against Git snapshots in Linux under WSL. The mockup action test used a byte-checked local copy of `r052-paper/src/js` via `SKAZ_MOCKUP_SRC`.

| Check | Result |
| --- | --- |
| `npm run typecheck` | Passed for renderer and Electron |
| `npm test` | 2,502 passed in 320 files. The three conditional gates and one macOS-only test were skipped in the standard run. |
| `npm run build` | Passed. Vite warned about renderer chunk size. |
| `uv run --locked pytest -q -p no:cacheprovider` | 4,205 passed, 8 skipped, 2 deprecation warnings |
| `uv run --locked ruff check .` | Passed |
| `backend/.venv/bin/python scripts/gen-kb-types.py --check` | Passed |
| `SPEC_GATE=1` | 2,504 passed, 1 macOS-only skip, 1 failure in the full run with five workers. Only “no route waits for a place in the interface” failed. |
| Additional `npm run lint` | 46 errors, matching the base by file and rule. This separate Oxlint check is outside the CI workflow. |

All 56 features have tagged tests. The [gap register](../frontend/src/spec/gaps.ts) is empty. The product lint baseline has zero allowances. The [contract tests](../backend/tests/knowledge/test_ui_gaps.py) run without expected-failure markers.

I used four Vitest workers for the standard run. The original Windows checkout had platform-sensitive test failures, including timing and filesystem issues. The table reports Linux results. Windows also passed typecheck and reproduced just the expected failure in the spec suite. No time limits or test exclusions were added.

## Original decisions and verification limits

- At this revision, the deck dialog generated cards with local rules. The December follow-up replaced these rules and tied creation to the preview.
- Imports still accept DOCX and report importer errors. Speech and OCR remain local or use the previously configured service under its existing consent settings.
- Branching takes no request body. Export renders linked Markdown, text or linked quotes on the backend. New chat focus settings are saved with the first question. Web time windows are included in the search query and checked against known publication dates. Undated web results depend on provider filtering.
- At this revision, the reader selected sentences locally. The December follow-up connected the draft to the configured Notes agent.
- Local audio and video stay at their original paths. Linked media plays through the source. The default provider policy denies linked stills. Frame retention requires an authorized provider with permissions for both retrieval and storage. Local stills stay disabled. Live third-party playback and provider sign-in were not verified.
- Native tool setup uses explicit validation and consent. The custom OpenAI-compatible provider uses provider-owned setup. No direct renderer installation requests were enabled.
- The original chart check fitted the axes and converted measured marks to values and back. It could miss lost or contradictory marks. The December follow-up added an independent comparison with the original geometry. Generative vision remains outside this implementation.
- The bundled [PP-DocLayout-S](https://huggingface.co/PaddlePaddle/PP-DocLayout-S) model and its [ONNX export](https://huggingface.co/stefanj0/PP-DocLayout-S-ONNX/tree/7e851b9e5ad66613d7318a3213ab3336ebe0a514) are Apache-2.0. See the [notice and checksum](../backend/src/skaz/knowledge/sources/layout/NOTICE). No npm or Python dependency was added.
- Visual checks used the real renderer in the browser test harness with test data, including widths from 380 to 1,360 pixels. Local OCR checks used Tesseract on images, a mixed text and image PDF, and a four-bar chart. This did not cover every mockup state or a packaged desktop session.

## Slices in commit order

| Commit | Work |
| --- | --- |
| `c6a2f1ae` | Wrap 67 overlong backend lines without changing prompt or schema text |
| `9775bdba` | G12 · keep page and fragment bookmarks with the material and reopen them in the reader |
| `c452d052` | Add searchable chat archives, restore controls and a read-only archive dock (G09) |
| `0dbda9cc` | G07 · retain wiki revisions, compare authors and restore individual changes |
| `b7f8973a` | G11 · choose which events ring the bell and keep decisions in the notification feed |
| `f440b808` | Play imported media at its source and reconnect moved originals (G03) |
| `bad20410` | Branch through a selected message into an adjacent chat tab without sending (G10) |
| `efba4f02` | Show wiki fixes in the answer and share review decisions with the page |
| `ff776337` | G08 · preview and create source-backed decks with automatic or explicit counts |
| `5399c743` | G01 · highlight and underline passages, comment, filter, undo and ask with page references |
| `ab2812a7` | Open find from the chat header and menu with a paper search strip |
| `b3b9d446` | Browse a paged wiki catalogue and inspect the sources behind each claim |
| `f2246718` | G04 · render verified paper pages, book spreads and slides with speaker notes using reader preferences |
| `9f46d3a4` | Save and replay permitted moments, slides, figures and selected areas (G02) |
| `7e462d8a` | Copy or download chat exports as linked Markdown, plain text or cited quotes |
| `f7ce8949` | Name the chat before permanent deletion and explain which library items stay |
| `df735644` | Display measured context usage along the composer edge with expandable token counts |
| `95853f5e` | Edit personal notes below the page without changing agent blocks |
| `0ffbea62` | Preview lost history, links and retained sources before deleting a page |
| `e4969464` | Review a proposed sentence on the wiki page and apply it through the checked chat edit |
| `5f494d17` | Review five cards, reveal hints and record explicit grades in the live study queue |
| `e491e829` | Locate picture and page text for the rotating image reader and selected areas (G05) |
| `8dc3a576` | Browse skills in the message field, review instructions and insert available commands |
| `dd2b8044` | Queue message drafts per chat and deliver in order across tab changes |
| `964a07ee` | Skip and review test questions, then preview and keep cards from misses |
| `c88bb735` | Browse a searchable paper catalog and inspect selections on the shelf or table |
| `d2ec01f1` | Ask, inspect originals, recheck, retry, make cards and remove from material details |
| `b7b99c00` | Read and verify figure data from drawings and scans with PP-DocLayout-S ONNX (Apache-2.0) (G06) |
| `4026a486` | Set questions as headings and edit them in the reading column with retry and stop feedback |
| `e42ec3d9` | Copy questions, answers and source passages or ask about a cited passage from the reader |
| `0ae65af3` | Navigate chats from the overview and step through cited passages without losing tab focus or drafts |
| `921760ae` | Collect files and links in one intake surface and track background imports |
| `f89610d3` | Manage recording destinations and transport from the title bar |
| `31918048` | Guide first launch through sign-in, sources, speech and daily study |
| `8eae844a` | Present live preferences on a paper settings sheet with theme previews and study limits |
| `ca3b8818` | Rebuild the material key and search label indexes alongside their source rows |
| `5706c7f8` | Count hidden sites once across approved and current web search rules |
| `c043f828` | Filter @ references by kind and remove linked mentions in the draft |
| `10767875` | Refresh corrected live transcripts and leave folder headings text-only |
| `4d5f8569` | Set paper surfaces, tone-selected navigation, readable titles and reduced startup motion |
| `692c6453` | Capture pending study responses before background checks can finish |
| `f0a8a77a` | Open ME Graph entries in place for evidence, corrections and history |
| `4ea95687` | Review Explore findings by publication year, keep papers and ask about them |
| `c7db5a8c` | Add staged attachments, multi-select references and live slash commands to the message field |
| `39977fe0` | Draft from the full material and highlights, discard in memory and publish separate user notes (G13) |
| `4ba8aab0` | Check and install MCP sources and skills with desktop consent and a bounded stdio session |
| `19163c55` | Search or ask from the title bar with a two-pane palette, recent searches and shortcuts |
| `7fffbef9` | Read missing text in scanned pages locally and index it without renumbering citations |
| `edd1cdd7` | Align scoped permission requests with the paper chat and respond from focused controls |
| `56a11fb0` | Draw the home sheet with six selectable animal patterns and idle-safe motion |
| `ff83359b` | Enforce chat focus, source modes, revocable web access, time windows and new-chat defaults |
| `4377eae0` | Manage connected agents, default choice and installed provider models from each settings row |
| `18abb052` | Start a scoped chat from Home with a live folder or topic, answer mode and suggested questions |
| `5cdd51b0` | Choose agents, models and reasoning in a paper picker and apply real agent updates |
| `e806b5cc` | Search the paper chat sidebar across recent, pinned and archived conversations |
| `a990474b` | Open a full Wiki catalogue and Study overview from the rail while retaining chat drafts |
| `be903fb7` | Search providers and models, save picker visibility and open provider-owned custom server setup |
| `c8562867` | Open the material catalog from the rail and browse by title, folder and status |
| `c92d71ec` | Describe saved video stills only when the source allows them |
| `05d9622e` | Keep creation order for materials written in the same millisecond |
| `7e004bd3` | Draft reader notes from corrected allowed passages and escape source markup before review |
| `43efd4bb` | Isolate tick labels in raster charts and enforce source-specific overlay units |
| `e1de552b` | Read text inside pictures alongside native PDF captions and wait for it before asking |
| `68a7eb39` | Keep short cited facts, unspaced definitions and long source passages in deck previews |
| `ddf71c89` | Refine the chat paper, show real focus counts and find folders beyond the sidebar |
| `df463116` | Release the pending chat event feed on completion in the queue test |
| `e0094a16` | Open a presentation at the cited slide and highlight its source passage |
| `0efab9cd` | Reconnect moved local audio and video before explicitly retrying a failed import |
| `68608f90` | Group decisions above the notification log and review doubtful words with timed playback |
| `ddd4050c` | Fit title bar actions and the Home sheet into narrow windows |
| `66afc85f` | Validate collection access in home, search and renderer tests and type empty gap maps |
| `20b5d418` | Hold the first-message transition through DOM sampling and verify its finished state |
| `bebf6b6e` | Render the Explore paper, chart and waiting counts over a shared browser and component fake |
| `20db5f0c` | Tighten media protocol and player parsing and align reader and catalog with lint checks |
| `9907e6cd` | Validate tool responses and narrow renderer types and event handlers |
| `205fcac9` | Resolve chat, composer, focus and Explore lint findings without suppressions |
| `daca4236` | Keep reply headings text-only through streaming, nested Markdown, selection and copying |
| `aa2a7fe8` | Sort gap IDs explicitly when the register becomes empty |

## Tagged tests by feature

| Feature | Test files |
| --- | --- |
| `shell.nav` | [shell.test.tsx](../frontend/src/kb/shell/shell.test.tsx) |
| `shell.palette` | [search.test.tsx](../frontend/src/kb/search/search.test.tsx) |
| `home.start` | [HomeSheet.test.tsx](../frontend/src/kb/home/HomeSheet.test.tsx) |
| `home.animals` | [Animals.test.tsx](../frontend/src/kb/home/Animals.test.tsx) |
| `chat.send` | [skills.test.tsx](../frontend/src/kb/chat/skills.test.tsx), [composer.test.tsx](../frontend/src/kb/composer/composer.test.tsx) |
| `chat.mention` | [composer.test.tsx](../frontend/src/kb/composer/composer.test.tsx) |
| `chat.queue` | [queue.test.tsx](../frontend/src/kb/chat/queue.test.tsx) |
| `chat.edit` | [chat.test.tsx](../frontend/src/kb/chat/chat.test.tsx), [userActions.test.tsx](../frontend/src/kb/chat/userActions.test.tsx) |
| `chat.branch` | [branch.test.tsx](../frontend/src/kb/chat/branch.test.tsx) |
| `chat.copy` | [userActions.test.tsx](../frontend/src/kb/chat/userActions.test.tsx), [readerReturnFocus.test.tsx](../frontend/src/kb/document/readerSurface041/readerReturnFocus.test.tsx) |
| `chat.find` | [ChatViewFind.test.tsx](../frontend/src/kb/chat/findInChat041/ChatViewFind.test.tsx) |
| `chat.export` | [export.test.tsx](../frontend/src/kb/chat/export.test.tsx) |
| `chat.archive` | [chat.test.tsx](../frontend/src/kb/chat/chat.test.tsx) |
| `chat.delete` | [chat.test.tsx](../frontend/src/kb/chat/chat.test.tsx) |
| `chat.tabs` | [readerReturnFocus.test.tsx](../frontend/src/kb/document/readerSurface041/readerReturnFocus.test.tsx), [overview.test.tsx](../frontend/src/kb/overview/overview.test.tsx) |
| `chat.wikifix` | [wikiFix.test.tsx](../frontend/src/kb/chat/select/wikiFix.test.tsx) |
| `chat.permission` | [agentControls.test.tsx](../frontend/src/kb/chat/agentControls.test.tsx), [webSearch.test.tsx](../frontend/src/kb/chat/webSearch.test.tsx) |
| `chat.usage` | [contextMeter.test.tsx](../frontend/src/kb/chat/contextMeter.test.tsx) |
| `chat.skills` | [skills.test.tsx](../frontend/src/kb/chat/skills.test.tsx) |
| `chat.focus` | [test_n7_search_rules.py](../backend/tests/knowledge/test_n7_search_rules.py), [test_n7_source_scope.py](../backend/tests/knowledge/test_n7_source_scope.py), [composer.test.tsx](../frontend/src/kb/composer/composer.test.tsx), [searchPanel.test.tsx](../frontend/src/kb/searchRules/searchPanel.test.tsx) |
| `chat.picker` | [modelPicker.test.tsx](../frontend/src/kb/composer/modelPicker.test.tsx) |
| `materials.list` | [catalog.test.tsx](../frontend/src/kb/materials/catalog.test.tsx) |
| `materials.actions` | [catalogActions.test.tsx](../frontend/src/kb/materials/catalogActions.test.tsx) |
| `materials.cards` | [test_deck_builder.py](../backend/tests/knowledge/test_deck_builder.py), [catalogActions.test.tsx](../frontend/src/kb/materials/catalogActions.test.tsx), [newDeck.test.tsx](../frontend/src/kb/study/newDeck.test.tsx), [test_deck_budget.py](../backend/tests/knowledge/test_deck_budget.py), [test_r052_review_bugs.py](../backend/tests/knowledge/test_r052_review_bugs.py) |
| `materials.add` | [intake.test.tsx](../frontend/src/kb/materials/intake.test.tsx) |
| `materials.record` | [recordUi.test.tsx](../frontend/src/kb/recording/recordUi.test.tsx) |
| `reader.view` | [test_reader_pages.py](../backend/tests/knowledge/test_reader_pages.py), [DocumentReader.test.tsx](../frontend/src/kb/material/DocumentReader.test.tsx) |
| `reader.annotate` | [test_ui_gaps.py](../backend/tests/knowledge/test_ui_gaps.py), [ReaderTools.test.tsx](../frontend/src/kb/material/ReaderTools.test.tsx) |
| `reader.bookmark` | [test_ui_gaps.py](../backend/tests/knowledge/test_ui_gaps.py), [ReaderTools.test.tsx](../frontend/src/kb/material/ReaderTools.test.tsx) |
| `reader.ask` | [ReaderTools.test.tsx](../frontend/src/kb/material/ReaderTools.test.tsx) |
| `reader.note` | [test_ui_gaps.py](../backend/tests/knowledge/test_ui_gaps.py), [ReaderNote.test.tsx](../frontend/src/kb/material/ReaderNote.test.tsx), [test_reader_note_drafts.py](../backend/tests/knowledge/test_reader_note_drafts.py), [test_r052_review_bugs.py](../backend/tests/knowledge/test_r052_review_bugs.py) |
| `reader.ocr` | [test_read_scans.py](../backend/tests/knowledge/test_read_scans.py), [DocumentReader.test.tsx](../frontend/src/kb/material/DocumentReader.test.tsx) |
| `media.video` | [mediaProtocol.test.ts](../electron/mediaProtocol.test.ts), [MediaReader.test.tsx](../frontend/src/kb/media/MediaReader.test.tsx) |
| `media.moments` | [test_clips.py](../backend/tests/knowledge/test_clips.py), [MediaReader.test.tsx](../frontend/src/kb/media/MediaReader.test.tsx) |
| `media.file` | [test_speech_imports_api.py](../backend/tests/knowledge/test_speech_imports_api.py), [MediaReader.test.tsx](../frontend/src/kb/media/MediaReader.test.tsx) |
| `media.slides` | [test_reader_pages.py](../backend/tests/knowledge/test_reader_pages.py), [DocumentReader.test.tsx](../frontend/src/kb/material/DocumentReader.test.tsx) |
| `media.area` | [test_clips.py](../backend/tests/knowledge/test_clips.py), [test_mixed_regions.py](../backend/tests/knowledge/test_mixed_regions.py), [ClipArea.test.tsx](../frontend/src/kb/media/ClipArea.test.tsx) |
| `media.image` | [Picture.test.tsx](../frontend/src/kb/media/Picture.test.tsx) |
| `media.figures` | [test_figures.py](../backend/tests/knowledge/test_figures.py), [Figures.test.tsx](../frontend/src/kb/media/Figures.test.tsx), [test_figure_layout_cache.py](../backend/tests/knowledge/test_figure_layout_cache.py), [test_r052_review_bugs.py](../backend/tests/knowledge/test_r052_review_bugs.py), [readerFigures.test.tsx](../frontend/src/kb/material/readerFigures.test.tsx) |
| `wiki.page` | [wikiPanel.test.tsx](../frontend/src/kb/wiki/wikiPanel.test.tsx) |
| `wiki.fix` | [pageCorrection.test.tsx](../frontend/src/kb/wiki/pageCorrection.test.tsx) |
| `wiki.note` | [page.test.tsx](../frontend/src/kb/wiki/page.test.tsx) |
| `wiki.delete` | [pageActions.test.tsx](../frontend/src/kb/wiki/pageActions.test.tsx) |
| `wiki.history` | [test_page_history.py](../backend/tests/knowledge/test_page_history.py), [page.test.tsx](../frontend/src/kb/wiki/page.test.tsx) |
| `wiki.deck` | [test_deck_builder.py](../backend/tests/knowledge/test_deck_builder.py), [newDeck.test.tsx](../frontend/src/kb/study/newDeck.test.tsx), [test_r052_review_bugs.py](../backend/tests/knowledge/test_r052_review_bugs.py), [frontend/src/security/deckPreview.test.ts](../frontend/src/security/deckPreview.test.ts), [electron/deckPreview.test.ts](../electron/deckPreview.test.ts) |
| `study.cards` | [study.test.tsx](../frontend/src/kb/study/study.test.tsx), [studyShelf.test.tsx](../frontend/src/kb/study/studyShelf.test.tsx) |
| `study.test` | [study.test.tsx](../frontend/src/kb/study/study.test.tsx) |
| `explore.search` | [ExploreSection.test.tsx](../frontend/src/kb/explore/ExploreSection.test.tsx), [browserExplore.test.ts](../frontend/src/kb/test/browserExplore.test.ts) |
| `notifications.feed` | [notifications.test.tsx](../frontend/src/kb/notifications/notifications.test.tsx) |
| `notifications.rules` | [test_ui_gaps.py](../backend/tests/knowledge/test_ui_gaps.py), [notifications.test.tsx](../frontend/src/kb/notifications/notifications.test.tsx) |
| `settings.general` | [settings.test.tsx](../frontend/src/kb/settings/settings.test.tsx) |
| `settings.providers` | [hermesProviders.test.tsx](../frontend/src/kb/settings/hermesProviders.test.tsx) |
| `settings.tools` | [test_desktop_tools.py](../backend/tests/knowledge/test_desktop_tools.py), [skills.test.tsx](../frontend/src/kb/settings/skills.test.tsx) |
| `settings.me` | [me.test.tsx](../frontend/src/kb/me/me.test.tsx) |
| `settings.agents` | [accountsAgents.test.tsx](../frontend/src/kb/settings/accountsAgents.test.tsx) |
| `onboarding.flow` | [onboarding.test.tsx](../frontend/src/kb/onboarding/onboarding.test.tsx) |

## Routes awaiting the owner

The [route register](../frontend/src/spec/unplaced-routes.json) retains all 58 original `unplaced:` entries unchanged. The owner requested the addition of the immediate Notes job, bringing the total to 59. The internal wiki list route is excluded.

- `DELETE /kb/explore/areas/{area_id}`
- `DELETE /kb/explore/findings/{finding_id}/read-mark`
- `DELETE /kb/explore/searches/{run_id}`
- `DELETE /kb/folders/{folder_id}`
- `DELETE /kb/materials/{material_id}/read-mark`
- `GET /kb/explore/areas/{area_id}/materials`
- `GET /kb/explore/findings/{finding_id}`
- `GET /kb/explore/map`
- `GET /kb/explore/repeat-checks/{check_id}`
- `GET /kb/explore/searches`
- `GET /kb/explore/signals`
- `GET /kb/freshness/link-checks/{check_id}`
- `GET /kb/freshness/weekly-checks/{check_id}`
- `GET /kb/graph`
- `GET /kb/materials-activity/explore-unused`
- `GET /kb/materials/publication-counts`
- `GET /kb/materials/{material_id}/freshness`
- `GET /kb/materials/{material_id}/publication`
- `GET /kb/materials/{material_id}/read-mark`
- `GET /kb/materials/{material_id}/repeats`
- `GET /kb/settings/health`
- `GET /kb/settings/weekly-check`
- `GET /kb/wiki/pages/{page_id}/freshness`
- `PATCH /kb/explore/areas/{area_id}`
- `PATCH /kb/folders/{folder_id}`
- `PATCH /kb/wiki/pages/{page_id}`
- `POST /kb/chats/{chat_id}/messages/{message_id}/save`
- `POST /kb/chats/{chat_id}/save`
- `POST /kb/decisions/test`
- `POST /kb/dictation`
- `POST /kb/explore/areas`
- `POST /kb/explore/areas/{area_id}/merge`
- `POST /kb/explore/areas/{area_id}/opened`
- `POST /kb/explore/findings/{finding_id}/restore`
- `POST /kb/explore/findings/{finding_id}/seen`
- `POST /kb/explore/plan`
- `POST /kb/explore/repeat-checks`
- `POST /kb/explore/repeat-checks/{check_id}/continue`
- `POST /kb/explore/repeat-checks/{check_id}/pause`
- `POST /kb/explore/topics/sort`
- `POST /kb/export/items`
- `POST /kb/freshness/link-checks`
- `POST /kb/freshness/link-checks/{check_id}/continue`
- `POST /kb/freshness/link-checks/{check_id}/pause`
- `POST /kb/freshness/weekly-checks`
- `POST /kb/freshness/weekly-checks/{check_id}/continue`
- `POST /kb/freshness/weekly-checks/{check_id}/pause`
- `POST /kb/library/rescan`
- `POST /kb/materials-activity/explore-unused/keep`
- `POST /kb/materials/by-publication`
- `POST /kb/materials/publication-index`
- `POST /kb/materials/{material_id}/new-topic`
- `POST /kb/materials/{material_id}/notes`
- `POST /kb/settings/health/{problem_id}/{action_id}`
- `PUT /kb/explore/findings/{finding_id}/read-mark`
- `PUT /kb/explore/searches/{run_id}/name`
- `PUT /kb/materials/{material_id}/read-mark`
- `PUT /kb/materials/{material_id}/topic`
- `PUT /kb/settings/weekly-check`
