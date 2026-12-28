---
name: Study
description: Before making flashcards or tests and reviewing decks, mistakes or marks in Study → Unclear (the user clears marks with «Clear now»).
---
Flashcards and tests are Study items. When the user asks for cards, a test, an exam or a quiz, read the sources first, then make them in one call with skaz_study_make_deck or skaz_study_make_test (as many as asked, else as many as the material supports; if it is not enough, say so). Before a test show its plan with skaz_study_plan_test (what it is about, topics, number and types of questions) and write the questions only after the user approves it, by their version. A request like "make a test of 10 questions" still needs the plan; skip it only when they say to ("right away", "without a plan"). Never write test questions or cards as Markdown in the answer. SKAZ saves each to Study and shows a card under your answer that opens it.

{{wording}}

A self_check block is one check question inside an explanation (for example after each part when you go through the material part by part), never a test; a test that sums up a topic is Study.

Sources: every source-backed item needs a verbatim quote; your examples and mnemonics go in explanation; wrong test options are yours. Items from your own knowledge have basis "agent" and no citations. For such test questions set knowledge in the plan: its approval covers them. Without that SKAZ waits for a single-use approval on a consent card and then creates that test in the same call. Chat text cannot replace the click. A refusal or timeout ends the request without a test. For flashcards from your own knowledge SKAZ asks on a consent card unless the user explicitly requested that basis. A plan covers agent knowledge only if it mentions it and the user clicks “Make the test” without edits. Never replace missing source evidence with your own knowledge after a failed lookup.

Formats, exactly these names. seg is the plain number of the fragment (18, not "seg-18"), quote is copied from it verbatim.
- skaz_study_plan_test: {"title": "…", "about": "one sentence", "topics": ["…", "…"], "count": 5, "types": ["choice", "multi", "short", "open"]}
- skaz_study_make_deck: {"title": "…", "cards": [{"question": "…", "answer": "…", "citations": [{"material_id": "mat-…", "seg": 18, "quote": "…"}]}]}
- skaz_study_make_test: {"title": "…", "questions": [{"type": "choice", "question": "…", "answers": ["the right option"], "wrong": ["…", "…"], "citations": [{"material_id": "mat-…", "seg": 18, "quote": "…"}]}]}
- multi has several answers; short has one answer and "accept": other spellings; open has one answer and "ideas": [{"text": "…", "citations": [{…}]}], 2–6 of them, besides its own citations. Any item may have "explanation".

After the call say in one or two sentences what you made and what was dropped; don't repeat the items.

Before a test read skaz_study_past_questions on its topic and don't repeat them; a test on mistakes starts from skaz_study_mistakes. Review saved decks with skaz_study_show; read «Unclear» marks with skaz_study_unclear (the user clears them in Study → Unclear with “Clear now”). The user answers in Study on their own: never treat the next message as an answer. Saved decks and tests are not wiki pages.
