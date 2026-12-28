"""Keep every question and its answer in SKAZ's own database, to be found again from another chat."""
from __future__ import annotations

import re
import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass

from ..extensions.credentials import looks_like_key, query_credentials

#: Settings → Me → Search earlier chats. On unless the user turned it off.
SETTING = "chat_history_search"
#: The latest question of a chat may still be running. After this long without an answer there is none.
WAIT_FOR_ANSWER = "-1 day"

_PRIVATE_KEY = re.compile(r"-----BEGIN (?:[\w-]+ )*PRIVATE KEY(?: BLOCK)?-----", re.I)
_END_KEY = re.compile(r"-----END (?:[\w-]+ )*PRIVATE KEY(?: BLOCK)?-----", re.I)
_KNOWN_KEY = re.compile(
    r"\b(?:(?:sk|pk|rk)[_-][\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|xox[abepors]-[\w-]{8,}"
    r"|(?:AKIA|ASIA|AIza|glpat-|hf_|npm_|ntn_)[\w-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)", re.I,
)
_CARD = re.compile(
    r"(?<!\w)(?:\d{13,19}|\d{4}(?:[\s-]+\d{4}){2,3}[\s-]+\d{1,4}"
    r"|\d{4}[\s-]+\d{6}[\s-]+\d{4,5})(?!\w)"
)
_AUTH = re.compile(
    r"""\b(?:authorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic)\s+)?|bearer\s+)([\w.+/=-]+)""",
    re.I,
)
_LABEL = (
    r"(?:парол[ья]|пасс|password|passphrase|passwd|pwd|pass|пин(?:[-‐‑– ]?кода?)?|pin(?:[-‐‑– ]?code)?|cv[vc]"
    r"|токена?(?: доступа)?|(?:access|refresh|api)?[-_ ]?token|api[-_ ]?(?:key|ключа?)|ключа? (?:доступа|api)"
    r"|(?:client[-_ ]?)?secret|seed phrase|сид[- ]?фраза|код (?:доступа|подтверждения|из (?:смс|sms))"
    r"|код от (?:карты|сейфа|двери|замка|домофона|подъезда))"
)
_LABELED = re.compile(
    rf"(?<![^\W_])(?P<label>{_LABEL})\b"
    r"(?:\s+(?:от|для|for)\s+[\w.-]+(?:(?:\s+[\w.-]+){1,3}(?=\s*[:=–—]))?)?"
    r"""["'»\x60]?(?P<sep>\s*[:=–—]\s*|\s+(?:is|-)\s+|\s+)(?P<value>[^\s,;]+)""", re.I,
)
_URL = re.compile(r"https?://[^\s<>]+", re.I)


def _has_card(line: str) -> bool:
    for match in _CARD.finditer(line):
        digits = [int(c) for c in match[0] if c.isdecimal()]
        if len(digits) > 19 or len(set(digits)) == 1:
            continue
        # Luhn: double every other digit starting immediately before the check digit.
        total = sum(digits[::-2]) + sum(2 * n - (9 if n >= 5 else 0) for n in digits[-2::-2])
        if total % 10 == 0:
            return True
    return False


def _has_value(line: str) -> bool:
    """Distinguish an assigned literal from an explanation following the label."""
    if any(looks_like_key(value) for value in _AUTH.findall(line)):
        return True
    list_end: int | None = None
    for match in _LABELED.finditer(line):
        continuation = list_end is not None and line[list_end:match.start()].strip() in {",", ";"}
        list_end = None
        label, separator, value = match.groups()
        value = value.rstrip(".,;")
        if not value or value in {'""', "''", "…"}:
            continue
        marker = separator.strip().lower()
        label = label.lower()
        if value[0] in "\"'«“„\x60" or re.fullmatch(r"\d{3,}[.!?]?", value):
            return True
        if len(value) >= 4 and any(c.isalpha() for c in value) and any(
            c.isdigit() or c in "@#$%&*_+" for c in value
        ):
            return True
        phrase = line[match.start("value"):].strip()
        if label in {"seed phrase", "сид-фраза", "сид фраза"} and len(phrase.split()) > 1:
            return True
        if marker == ":" and label in {"пароль", "password"} and re.fullmatch(r"\w+(?:\s+\w+){1,4}", phrase):
            return True
        tail = line[match.end():].strip()
        # A list can end in a second label and a plain word. Check every label for a code.
        in_list = tail.startswith((",", ";")) or continuation
        if in_list and value.isalpha() and (value.islower() or value.istitle()) and not looks_like_key(value):
            list_end = match.end()
            continue
        literal = marker or (len(value) >= 3 and not value.endswith("?") and label not in {"pass", "пасс"})
        if literal and (not tail or tail.startswith((",", ";"))):
            return True
    return False


def redacted(text: str) -> str:
    """Filter the searchable copy line by line, preserving the rest of the conversation."""
    lines: list[str] = []
    inside_key = False
    for line in text.splitlines(keepends=True):
        if inside_key:
            inside_key = not _END_KEY.search(line)
            continue
        if _PRIVATE_KEY.search(line):
            inside_key = not _END_KEY.search(line)
        elif not (_KNOWN_KEY.search(line) or _has_value(line) or _has_card(line)
                  or any(query_credentials(url) for url in _URL.findall(line))):
            lines.append(line)
            continue
        lines.append("…" + line[len(line.rstrip("\r\n")):])
    return "".join(lines)


@dataclass(frozen=True)
class OpenChat:
    chat_id: str
    request_ids: tuple[str, ...]
    #: From before SKAZ kept questions: they are to be read as well.
    whole: bool = False


def inherited_chats(connection: sqlite3.Connection, chat_id: str) -> set[str]:
    """Stop at the first continuation that did not transfer history."""
    if not chat_id:
        return set()
    return {row[0] for row in connection.execute(
        "WITH RECURSIVE chain(chat) AS (SELECT ? UNION SELECT c.parent_chat_id "
        "FROM bb_chat_continuations c JOIN chain ON c.chat_id=chain.chat WHERE c.include_history=1) "
        "SELECT chat FROM chain WHERE chat<>?", (chat_id, chat_id))}


def record_question(connection: sqlite3.Connection, chat_id: str, request_id: str, asked_at: str,
                    text: str, *, remember: bool = True) -> None:
    """``remember``: whether the memory may read it later. Asked while the memory is off, it never does."""
    added = connection.execute(
        "INSERT OR IGNORE INTO chat_exchanges(chat_id, request_id, asked_at, question) VALUES (?, ?, ?, ?)",
        (chat_id, request_id, asked_at, redacted(text).strip()))
    if added.rowcount and not remember:
        connection.execute("INSERT INTO memory_read(exchange_id) VALUES (?)", (added.lastrowid,))


def answer_missing(connection: sqlite3.Connection, chat_id: str, request_id: str) -> bool:
    return connection.execute(
        "SELECT 1 FROM chat_exchanges WHERE chat_id = ? AND request_id = ? AND coalesce(answer, '') = ''",
        (chat_id, request_id)).fetchone() is not None


def record_answer(connection: sqlite3.Connection, chat_id: str, request_id: str, text: str) -> None:
    """The first finished answer stays. A deleted chat has no row left to write to."""
    connection.execute(
        "UPDATE chat_exchanges SET answer = ? "
        "WHERE chat_id = ? AND request_id = ? AND coalesce(answer, '') = ''",
        (redacted(text).strip(), chat_id, request_id))


def chats_without_answers(connection: sqlite3.Connection, library_id: str, limit: int,
                          skip: int = 0) -> Sequence[OpenChat]:
    """Chats whose answers BB has and SKAZ does not: older than this copy, or finished out of sight."""
    rows = connection.execute(
        "WITH missing AS (SELECT chat_id, group_concat(request_id, char(10)) AS ids FROM ("
        "  SELECT chat_id, request_id FROM chat_exchanges WHERE answer IS NULL ORDER BY id) "
        "GROUP BY chat_id) "
        "SELECT b.chat_id, coalesce(m.ids, '') AS ids, u.chat_id IS NOT NULL AS whole "
        "FROM bb_chat_bindings b JOIN chat_threads t ON t.id = b.chat_id "
        "LEFT JOIN missing m ON m.chat_id = b.chat_id "
        "LEFT JOIN chat_history_unread u ON u.chat_id = b.chat_id "
        "WHERE b.library_id = ? AND b.archived_at_ms IS NULL "
        "AND (m.ids IS NOT NULL OR u.chat_id IS NOT NULL) "
        "ORDER BY t.updated_at DESC LIMIT ? OFFSET ?", (library_id, limit, skip)).fetchall()
    return [OpenChat(row["chat_id"], tuple(row["ids"].split("\n")) if row["ids"] else (), bool(row["whole"]))
            for row in rows]


def close_unanswered(connection: sqlite3.Connection, chat_id: str) -> None:
    """After the whole chat was read: a question still without an answer was stopped or failed."""
    connection.execute(
        "UPDATE chat_exchanges SET answer = '' WHERE chat_id = ? AND answer IS NULL AND ("
        "  (datetime(asked_at), id) < (SELECT datetime(asked_at), id FROM chat_exchanges WHERE chat_id = ? "
        "                              ORDER BY datetime(asked_at) DESC, id DESC LIMIT 1) "
        "  OR datetime(asked_at) < datetime('now', ?))", (chat_id, chat_id, WAIT_FOR_ANSWER))


def mark_read(connection: sqlite3.Connection, chat_id: str) -> None:
    connection.execute("DELETE FROM chat_history_unread WHERE chat_id = ?", (chat_id,))
