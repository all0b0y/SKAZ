"""How a study question is worded: about the subject, never about where the answer comes from.

The source of an answer is already on its citation. «Согласно лекции…», "using the text…" or "what does
the speaker say…" tests memory of a recording and tells the reader what to use, so SKAZ takes such an
introduction out, and refuses a question that is about the recording itself.
"""

from __future__ import annotations

import re

#: One rule for every place where an agent writes a question: the New dialog, a chat, a check in an answer.
RULE = (
    "Wording: ask about the subject itself, the way a good teacher asks a student who has no notes at "
    "hand. Never mention the lecture, text, source, passage, video, slide, speaker or author of the "
    "material, and never say what to use or refer to; the citation already carries the source. A question "
    "is clear on its own: name the thing instead of “this process”, give the numbers it needs, check one "
    "idea, and don't let the wording give the answer away. Wrong options are plausible and as long as the "
    "right one. Good: «Почему лёд плавает в воде?», «Чем митоз отличается от мейоза по числу делений?», "
    "“What happens to the current if the resistance doubles?”. Bad: «Согласно лекции, что такое "
    "энтропия?», «Используя материал, объясните…», “What does the speaker say about entropy?”. "
)
REFUSED = ("the question points to its source (lecture, text, speaker…). Ask about the subject itself; "
           "the citation carries the source")

# «ё» is read as «е», one letter for one, so positions stay the same.
_FOLD = str.maketrans("ёЁ", "еЕ")

# -- Russian ---------------------------------------------------------------------------------------
_RU_DET = (r"(?:(?:эт|данн|приведенн|представленн|предложенн|прикрепленн|предоставленн|изученн|учебн|"
           r"прочитанн|исходн|сам|наш|ваш)\w*\s+)*")
#: With a reference to the material, these need no further qualification.
_RU_SURE = r"(?:лекци|лектор|конспект|слайд|транскрипт|вебинар)\w*\b"
#: Words that have a life of their own (a current source, a DNA fragment, the text of a treaty).
_RU_MAYBE = (r"(?:текст\w*|источник\w*|материал\w*|документ\w*|фрагмент\w*|отрыв\w*|стать\w*|видео\w*|"
             r"запис\w*|учебник\w*|книг\w*|глав\w*|раздел\w*|презентаци\w*|автор\w*)")
#: A name or a title makes it a real work: «в лекции «Что такое метафизика»», «в конспекте Фейнмана».
_RU_NAMED = r"(?!\s+(?:[«\"“„]|(?-i:[А-ЯЁA-Z])))"
#: The material word stands alone: the clause ends, or the task itself starts.
_RU_ALONE = (r"(?=\s*(?:$|[,.?!:;)—–])|\s+(?:лекци|курс|урок|заняти|конспект|объясн|опиш|опис|назов|перечисл|"
             r"сравн|определ|укаж|докаж|найд|как|что|почему|зачем|кто|где|когда|сколько|чем|чему|чего)\w*)")
_RU_OF = r"(?:\s+(?:лекци|курс|урок|заняти|конспект|видео|стать|лектор)\w*)?"
_RU_LEAD = (r"(?:согласно|в\s+соответствии\s+с|исходя\s+из|опираясь\s+на|основываясь\s+на|ссылаясь\s+на|"
            r"с\s+опорой\s+на|используя|пользуясь|на\s+основ(?:е|ании)|судя\s+по|"
            r"по(?:\s+(?:данным|словам|мнению|информации|сведениям|утверждению))?)")
_RU_SAID = (r"(?:говор\w+|сказа\w+|упомя\w+|упомина\w+|описа\w+|описыва\w+|указа\w+|указыва\w+|привед\w+|"
            r"привод\w+|утвержда\w+|рассматрива\w+|рассмотр\w+|назва\w+|называ\w+|перечисл\w+|обсужда\w+|"
            r"объясня\w+|объясн\w+|представлен\w*|отмеча\w+|отмечен\w*|подчеркива\w+|показа\w+|да[её]т\w*|"
            r"определя\w+|определен\w*)")
_RU_INTRO = (rf"(?:{_RU_LEAD}\s+{_RU_DET}(?:{_RU_SURE}{_RU_NAMED}|{_RU_MAYBE}{_RU_ALONE}){_RU_OF}"
             rf"|как\s+(?:было\s+|мы\s+|уже\s+)*{_RU_SAID}\s+(?:в|на)\s+{_RU_DET}"
             rf"(?:{_RU_SURE}{_RU_NAMED}|{_RU_MAYBE}{_RU_ALONE}){_RU_OF})")
_RU_ABOUT = (rf"(?:(?:в|во|на|из)\s+{_RU_DET}(?:лекци|конспект|вебинар)\w*\b{_RU_NAMED}"
             rf"|(?:в|во|на|из)\s+(?:эт|данн|наш|представленн)\w*\s+"
             rf"(?:{_RU_SURE}|запис\w*|видео){_RU_NAMED}"
             rf"|{_RU_SAID}\s+(?:в|на)\s+{_RU_DET}{_RU_SURE}{_RU_NAMED}"
             rf"|(?:в|на)\s+{_RU_DET}{_RU_SURE}\s+{_RU_SAID}"
             rf"|лектор\w*\s+{_RU_SAID}|{_RU_SAID}\s+лектор\w*"
             rf"|(?:в|во|на)\s+{_RU_DET}{_RU_MAYBE}\s+{_RU_SAID}"
             rf"|{_RU_SAID}\s+(?:в|во|на)\s+{_RU_DET}{_RU_MAYBE}{_RU_ALONE}"
             r"|автор\w*\s+(?:лекци|материал|курс|видео|текст|конспект)\w*(?!\s+[«\"“„]))")

# -- English ---------------------------------------------------------------------------------------
_EN_DET = (r"(?:the|this|these|that|your|our|a)\s+(?:(?:provided|given|above|attached|supplied|source|"
           r"lecture|course|study|reading|original|selected)\s+)*")
_EN_SURE = (r"(?:lectures?|lecturers?|transcripts?|slides?|webinars?|passages?|excerpts?|speakers?|"
            r"presenters?|(?:lecture|course|study)\s+(?:notes|materials?))")
_EN_MAYBE = (r"(?:texts?|sources?|materials?|documents?|articles?|videos?|recordings?|readings?|notes|"
             r"textbooks?|books?|chapters?|authors?)")
_EN_ALONE = (r"(?=\s*(?:$|[,.?!:;)—–])|\s+(?:what|why|how|which|who|when|where|explain|describe|name|list|"
             r"compare|define|find)\b)")
_EN_NAMED = r"(?!\s+(?:of|by)\b|\s+[«\"“])"
_EN_TOLD = (r"(?:stated|mentioned|described|explained|discussed|noted|defined|shown|presented|given|said|"
            r"listed)")
_EN_SAYS = (r"(?:say|state|mention|describe|define|explain|claim|argue|give|suggest|discuss|note|list|call|"
            r"name|compare|present|identify|show)(?:s|es)?")
_EN_INTRO = (r"(?:(?:according\s+to|based\s+on|on\s+the\s+basis\s+of|as\s+per|using|referring\s+to|"
             rf"with\s+reference\s+to|drawing\s+on|as\s+{_EN_TOLD}\s+(?:in|by|on))\s+{_EN_DET}"
             rf"(?:{_EN_SURE}\b{_EN_NAMED}|{_EN_MAYBE}\b{_EN_ALONE}))")
_EN_ABOUT = (rf"(?:(?:in|on|from)\s+(?:this|these|our|your|the provided)\s+"
             rf"(?:{_EN_SURE}|recordings?|videos?)\b{_EN_NAMED}"
             rf"|(?:in|from)\s+the\s+(?:lecture|webinar|recording)\b{_EN_NAMED}"
             rf"|{_EN_TOLD}\s+(?:in|by|on)\s+{_EN_DET}(?:{_EN_MAYBE}|{_EN_SURE})\b{_EN_ALONE}"
             rf"|{_EN_DET}(?:{_EN_SURE}|texts?|articles?|documents?|videos?|materials?)\s+"
             rf"(?:{_EN_SAYS}|{_EN_TOLD})\b)")

_INTRO = re.compile(rf"\b(?:{_RU_INTRO}|{_EN_INTRO})", re.IGNORECASE)
_ABOUT = re.compile(rf"\b(?:{_RU_ABOUT}|{_EN_ABOUT})", re.IGNORECASE)


def points_to_source(text: str) -> bool:
    """Whether the words send the reader to the lecture, text or speaker instead of the subject."""
    folded = text.translate(_FOLD)
    return bool(_INTRO.search(folded) or _ABOUT.search(folded))


def reword(text: str) -> str | None:
    """The same question without the reference to its source; ``None`` when nothing is left to ask."""
    if not points_to_source(text):
        return text
    for _ in range(3):
        found = _INTRO.search(text.translate(_FOLD))
        if found is None:
            break
        before, after = text[: found.start()].rstrip(" ,"), text[found.end():].lstrip(" ,:—–")
        joint = "" if not before or after[:1] in ("", "?", ".", "!", ";") else " "
        text = (before + joint + after).strip()
    text = text[:1].upper() + text[1:]
    return text if len(text.split()) > 1 and not points_to_source(text) else None
