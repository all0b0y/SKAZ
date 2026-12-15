"""Explicit answer preferences are distinct from transcription and wiki language."""
from __future__ import annotations

from ..service import KnowledgeService

KEY = "paper.answer_language"
LANGUAGES = {
    "ru": "Russian", "en": "English", "de": "German", "es": "Spanish", "fr": "French",
    "it": "Italian", "pt": "Portuguese", "uk": "Ukrainian", "pl": "Polish", "tr": "Turkish",
    "ja": "Japanese", "zh": "Chinese", "ko": "Korean", "ar": "Arabic",
}


def answer_language(kb: KnowledgeService) -> str:
    value = kb.settings.get(KEY)
    return value if isinstance(value, str) and value in LANGUAGES else "same"


def answer_language_note(kb: KnowledgeService) -> str:
    language = LANGUAGES.get(answer_language(kb))
    return (f"The user has chosen {language} as their answer language for this turn. "
            "Use it unless the user explicitly requests a different language.") if language else ""
