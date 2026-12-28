"""Bounded lexical alternatives for an empty, already scoped search."""
from __future__ import annotations

import re
import sqlite3
from collections.abc import Callable, Collection, Iterator

from ..store.database import KnowledgeDatabase
from .keys import search_key
from .names import label_rows
from .source_queries import material_scope

# Bidirectional terms only. Never add a guessed entity, a cause or a value.
_EQUIVALENTS = (
    ("цена", "стоимость"), ("бэкап", "резервное копирование"),
    ("электронная почта", "email"), ("датасет", "набор данных"),
    ("идентификатор", "id"), ("архивирование", "архивация"),
    ("эвм", "компьютер"), ("память с произвольным доступом", "ram"),
    ("ноутбук", "портативный компьютер"), ("пользовательский интерфейс", "ui"),
)
_WORD = re.compile("[а-яёa-z]+")
_CANDIDATES = 64


def known_phrases(text: str) -> list[str]:
    """Keep multiword dictionary entries intact so the first probe can also try their equivalent."""
    key = search_key(text)
    return [phrase for pair in _EQUIVALENTS for phrase in pair
            if " " in phrase and re.search(rf"(?<!\w){re.escape(phrase)}(?!\w)", key)]


def _one_edit(a: str, b: str) -> bool:
    """Exactly one replacement, insertion, deletion or transposition."""
    if abs(len(a) - len(b)) > 1 or a == b:
        return False
    if len(a) > len(b):
        a, b = b, a
    pos = next((i for i in range(len(a)) if a[i] != b[i]), len(a))
    if len(a) < len(b):
        return a[pos:] == b[pos + 1:]
    return (a[pos + 1:] == b[pos + 1:] or
            (a[pos:pos + 2] == b[pos:pos + 2][::-1] and a[pos + 2:] == b[pos + 2:]))


def _texts(conn: sqlite3.Connection, prefix: str, sql: str,
           values: list[str], hidden: Callable[[str, int], bool] | None) -> Iterator[str]:
    """Use only the currently readable title and passage vocabulary, never a global spell index."""
    rows, _ = label_rows(
        conn, prefix, "SELECT m.id,l.folded FROM {} JOIN materials m ON m.id=l.material_id "
        f"WHERE {{}}{sql} ORDER BY m.id LIMIT ?", (*values, _CANDIDATES), words=[prefix],
    )
    for title in rows:
        if not hidden or not hidden(title[0], 0):
            yield title[1]
    seen = 0
    for item in conn.execute(
        "SELECT x.material_id, x.seg, snippet(fragments_fts,0,'','',' ',24) "
        "FROM fragments_fts JOIN fragments x ON x.rowid=fragments_fts.rowid "
        "JOIN materials m ON x.material_id=m.id "
        f"WHERE fragments_fts MATCH ?{sql} ORDER BY fragments_fts.rowid",
        (f'"{prefix}"*', *values),
    ):
        if hidden and hidden(item[0], item[1]):
            continue
        yield search_key(item[2][:4096])
        seen += 1
        if seen == _CANDIDATES:
            break


def alternatives(db: KnowledgeDatabase, query: str, *,
                 only: Collection[str] | None = None, excluded: Collection[str] = (),
                 folder: str | None = None, kinds: Collection[str] | None = None,
                 material: str | None = None,
                 hidden: Callable[[str, int], bool] | None = None) -> Iterator[tuple[str, str]]:
    """One substitution per alternative. Never loosen codes, quoted text, dates, or negations."""
    key = search_key(query)
    if not re.fullmatch(r"[а-яёa-z ]{1,120}", key):
        return
    words = key.split()
    if len(words) > 5 or {"без", "не", "no", "not", "without"}.intersection(words):
        return
    for pair in _EQUIVALENTS:
        for old, new in (pair, pair[::-1]):
            if f" {old} " in f" {key} ":
                yield ("equivalent", f" {key} ".replace(f" {old} ", f" {new} ", 1).strip())
    scope, params = material_scope(only, excluded, folder, kinds, material)
    for i, word in enumerate(words):
        if not 6 <= len(word) <= 48 or not re.fullmatch("[а-я]+|[a-z]+", word):
            continue
        # Resolve each replacement against the same scope as the subsequent full query.
        possibilities: set[str] = set()
        with db.read() as conn:
            for text in _texts(conn, word[:3], scope, params, hidden):
                for candidate in _WORD.findall(text):
                    if candidate == word:
                        possibilities.add(word)
                        break
                    if candidate.startswith(word[:3]) and _one_edit(word, candidate):
                        possibilities.add(candidate)
                if word in possibilities or len(possibilities) > 1:
                    break
        if len(possibilities) == 1 and word not in possibilities:
            yield ("spelling", " ".join([*words[:i], possibilities.pop(), *words[i+1:]]))
