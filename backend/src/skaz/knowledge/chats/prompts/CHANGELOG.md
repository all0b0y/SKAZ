# Chat prompt versions

Every change to the chat rules (`chats/context.py`: `bb_instructions` and `instructions`) gets the next
`PROMPT_VERSION`, its full text in `<version>.md` (`prompt_snapshot()`) and a line here. The prompt
starts with `<prompt_version>…</prompt_version>` from chat-v2 on. `test_chat_prompt_versions.py` fails
when the text changes without a new version.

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
