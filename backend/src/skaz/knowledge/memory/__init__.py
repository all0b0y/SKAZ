"""What SKAZ remembers from the user's chats (.dev/docs/MEMORY-SPEC.md).

``reading`` turns finished conversations into episodes and facts, ``dreaming`` tidies them once a day,
``recall`` chooses what a question gets, ``service`` runs the first two in the background. ``store`` holds
the rules every one of them obeys: a text is never rewritten, a newer version closes the older one.
"""
