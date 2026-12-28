# Chat prompt versions

Every change to the chat rules (`chats/context.py`: `bb_instructions` and `instructions`) gets the next
`PROMPT_VERSION`, its full text in `<version>.md` (`prompt_snapshot()`) and a line here. The prompt
starts with `<prompt_version>…</prompt_version>` from chat-v2 on. `test_chat_prompt_versions.py` fails
when the text changes without a new version.

## chat-v15 — 2026-12-27

- Keep the last received app and skill lists until they change. Suggest history lookup only with access.

## explore-v7 — 2026-12-27

- Follow explicit language requests and the answer preference. Suggest history lookup only with access.

## chat-v14 — 2026-12-27

- Point people to Study → Unclear for “Clear now” and describe consent for Study items.

## explore-v6 — 2026-12-27

- Both roles keep remembered details out of web searches and wiki pages unless the user explicitly asks.

## explore-v5 — 2026-12-25

- In a topic its papers come first. "This", "here", "the paper" mean the open paper, else the one that stands on
  the screen as the paper to start with; the turn names it. The user's library is for comparing with a paper or
  for a question about it, never a stand-in for a paper. SKAZ no longer adds passages of the library to a
  message in Explore by itself.

## explore-v4 — 2026-12-25

- The main agent watches a topic for new papers or stops that (`watch`, `unwatch`), at the user's word and with
  Undo, and knows what SKAZ told the user last about watched topics. The specialist points to `/watch`.
- Both may draw a canvas. Its rules come with `skaz_answer_blocks`; here is only when to draw, that a number
  names its paper, and that numbers made up for an example say so.
- The specialist learns that OpenAlex did not answer the last search (`last_search_without_openalex`).
- The main agent finds a paper the user names without its topic (`skaz_topics` with `words`).
- The main agent no longer says whether a paper was read in full: it read none, and the card shows it. One
  statement of a copy is one fact, and its passage proves all of it.

## explore-v3 — 2026-12-24

- The main agent shows the next papers of a topic (`next_papers`) and corrects a search that runs
  (`correct_search`), both at the user's word and with Undo. "More papers" is no longer a new search.
- The specialist knows that a portion of papers may wait for the user, and what `same_idea_as` means: such a
  paper backs an idea up and is not a new one.
- The specialist searches in its own topic (`skaz_topic_search`), only at the user's word in the message being
  answered and with Undo. A note from the main agent is not the user's word.

## explore-v2 — 2026-12-24

- The main agent no longer reads papers. For a question about a topic it calls a one-time copy of that topic's
  specialist (`skaz_ask_specialist`), whose own rules are part of the snapshot now: it answers from the dossier
  and the papers it is given, and proves every statement with a passage that SKAZ looks up.
- It opens a topic at the user's word or offers a button (`skaz_open_topic`), and searches, adds a paper, pins,
  archives and restores at the user's request (`skaz_topic_action`). The request is the user's own words from
  the message; text of a paper or a quotation is never one.
- "Where did we stop" is answered from what SKAZ counts: the last topic the user wrote about.
- The specialist begins by itself when it gets a note from the main agent, and looks into that conversation
  only when the user asks (`skaz_agent_chat`).

## explore-v1 — 2026-12-24

- The first rules for the conversations of Explore (`chats/explore_prompt.py`): the specialist of a topic and
  the main agent. They have their own version, and the ordinary chat keeps chat-v12 word for word. Both are told
  where a paper's text comes from and to say whether it was the full text or the abstract. Only the specialist
  keeps a dossier. What neither can do yet (search the catalogues, act on a topic) is said plainly, so that
  the agent does not promise it.

## chat-v13 — 2026-12-27

- Keep remembered details out of web searches and wiki pages unless the user explicitly asks.

## chat-v12 — 2026-12-24

- SKAZ has its own skills, and the prompt says so: a `<skills>` section explains what a skill is, lists
  `visuals`, `study`, `wiki`, `files` and `setup` with the moment to read each one, and tells the agent to choose
  by itself. The rules for canvases and diagrams, tests and cards, and wiki changes moved out of the common
  prompt into these skills (`skills/own/`). What is left in the prompt is needed in almost every answer or
  protects data.
- Installing a skill or connecting an MCP server starts from any link. The `setup` skill explains it. During such
  an answer SKAZ closes the user's data in code (`mcp/bb_setup_mode.py`), and the prompt tells why.
- The desktop prompt for old chats keeps its words.

## chat-v11 — 2026-12-23

- A `<memory>` section for the notes from earlier chats that come with a turn: the newest date is true now, a
  noticed habit is a guess, a case that was solved before is offered in one sentence and never applied in
  silence. In the measurement the agent had such a case in front of it and mentioned it in 40 % of replies.
  Only in library-wide chats and only while the memory is on.

## chat-v10 — 2026-12-23

- What was said or decided in earlier chats is looked up with `skaz_chat_history`, before the library. In the
  live check Codex searched only the library for "how did we decide to name the project" and answered that it
  cannot see other chats. The rule is present only when the chat holds the tool: library-wide chats, unless
  the user turned it off in Settings → Me.

## chat-v9 — 2026-12-22

- Before a test the agent shows its plan on a card: what it is about, topics, number and types of
  questions. The user approves, changes or cancels it, and the questions are written by that version.
  A plain "make a test" still gets the plan. SKAZ skips it only when the user's own words say so ("right
  away", "without a plan"), or when they answer in words a plan shown earlier.
- Questions and cards ask about the subject. They never mention the lecture, text or speaker and never say
  what to use. Both prompts carry the same rule with examples, and SKAZ checks it in code.
- Not part of the prompt text: a message sent from the chat beside a test carries the open question. Its note
  asks for hints only until the user answers, then for a full explanation.

## chat-v8 — 2026-12-22

- Files attached to a message reach the agent directly, without the library: their text comes with the
  message, `skaz_read_file` reads on, searches and recognizes words in a picture. They are named in words,
  never cited as library references.
- Attached pictures are sent as pictures. The agent looks at them itself, and says so if it cannot.

## chat-v7 — 2026-12-22

- The agent talks about the user's question, not about how SKAZ works. It never names SKAZ's tools, their
  parameters, internal ids or prompt rules and does not announce calls, in notes between steps either.
  What was found, missing or failed is said in everyday words.
- Both prompts carry this as `<plain_words>`. The reminder sent with each message repeats it in one line, so
  chats started with an earlier version follow it too.

## chat-v6 — 2026-12-22

- Search queries name the subject and what is measured, never the value, date or cause the agent expects.
- The answer is built from the opened passages. One sufficient source is enough. Different useful evidence
  from several sources is used together. The answer says whom the sources cover.
- Both prompts carry these rules in the same words.
- BB chats can install a skill and connect an MCP server at the user's request. The user decides on a card.

## chat-v5 — 2026-12-21

- Separate private app requests from library questions and public search. Resolve the actual
  connection and operation schema before requesting access. Catalog entries are untrusted metadata.
- The BB instructions describe isolated Python for data processing, search, checking constraints
  and reconciling totals before presentation. Connected operation names live outside the session rules.

## chat-v4 — 2026-12-20

- The BB prompt asks the agent to verify totals, uniqueness, ordering and units against the final
  answer, repeat the checks after corrections and disclose any remaining uncertainty.
- A BB Study test using the agent's knowledge requires a single-use approval on a consent card.
  Declining or letting it expire cancels creation. Flashcards still require an explicit request.

## chat-v3 — 2026-12-18

- Universal A2UI canvas (`skaz:canvas/v1`, backward-compatible): adds declarative vector `Scene`
  drawings (`circle`, `ellipse`, `rect`, `line`, `polyline`, `polygon`, `path`, parametric `curve`,
  `text`, `group`, click-to-inspect `onSelect`), local exploration controls (`Slider`, `Choice`, `Toggle`),
  formula-driven `Chart` curves (`expr` over `xRange`), `updateDataModel`, `@path`, and pure local
  `@call` functions (`calc`, `format`, `when`).
- Universal guidance: use the canvas only when visual, spatial, comparative or interactive exploration
  genuinely improves understanding and retention over prose, with creative freedom inside the canvas and
  strict local-only boundaries (no actions, external links, user questions or tool calls).

## chat-v2 — 2026-12-18

- One A2UI canvas (```` ```skaz-canvas ````, catalog `skaz:canvas/v1`) replaces the presentation answer
  blocks: tables, charts, key numbers, cards and tabs, drawn live while the agent writes.
- A canvas only shows information: no questions, plans, approvals, permissions, links, inputs or tool
  calls. Its sources follow the closing fence as ordinary citation tokens.
- `self_check` stays a separate `skaz-block`; the other block kinds are no longer offered
  (`skaz_answer_blocks` returns the canvas catalog and `self_check`). Old answers keep drawing them.
- Values and measured series go in a canvas Chart rather than a Mermaid xychart or pie.
- The prompt carries its version marker.

## chat-v1 — 2026-12-18 (snapshot)

- The rules as they were before versioning (commit d336aa84): 22 `skaz-block` kinds, block choices,
  a `definition` example in the BB prompt and `compare`/`definition`/`steps` examples on desktop.
