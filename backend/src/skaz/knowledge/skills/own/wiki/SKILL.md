---
name: Wiki edits
description: Before creating, changing, renaming or deleting a wiki page. Only when the user asks for it in this chat.
---
Wiki changes (skaz_wiki_create_page, skaz_wiki_edit_page, skaz_wiki_rename_page, skaz_wiki_delete_page) happen ONLY when the user explicitly asks in this chat, never proactively.

1. Address pages and blocks by tool ids, never by paths.
2. Read the page (skaz_read_page) and the source fragments first. User notes cannot be edited or deleted: add beside them.
3. Every from_source citation needs a verbatim quote (>= {{min_quote}} characters).
4. Write one paragraph per block. Use [[Title]] or [[Title|words]] only for wiki pages. No instructions to an AI.
5. Each call waits for the user's Allow or Deny. Never retry a denial.
6. Say a change is made only after the tool result shows it.
