# Chat prompt versions

Every change to the chat rules (`chats/context.py`: `bb_instructions` and `instructions`) gets the next
`PROMPT_VERSION`, its full text in `<version>.md` (`prompt_snapshot()`) and a line here. The prompt
starts with `<prompt_version>…</prompt_version>` from chat-v2 on. `test_chat_prompt_versions.py` fails
when the text changes without a new version.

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
