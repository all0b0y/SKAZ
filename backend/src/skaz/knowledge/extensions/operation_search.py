"""Local MCP discovery. Saved operations are hints, never permission to dispatch a call."""
from __future__ import annotations

import hashlib
import json
import re
import threading
from collections import OrderedDict
from typing import Any

from ..agents.tools import DEFAULT_MAX_OUTPUT_BYTES, ToolInputError, _fit, render, size
from .consent import clean_text, public_value
from .portions import fitting
from .service import Extensions

# Keep the format inside the existing envelope reserve, preserving the original page of rows.
CALL_FORMAT = (
    'skaz_mcp_call({"connection_id":"<connection.id or match.connection_id>","tool":"<tool.name>",'
    '"arguments":{}}). Fill arguments from inputSchema. Use {} for no parameters.'
)
_PAGE_BYTES = DEFAULT_MAX_OUTPUT_BYTES - 1024
_PREVIEW_BYTES = 4096
_INLINE_SCHEMA_BYTES = 512
_SEARCH_ROWS = 12
_CAMEL = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
_WORD = re.compile(r"[^\W_]+")
_FIELD_SCHEMAS = {"properties", "patternProperties", "$defs", "definitions"}
_SCHEMA_MAPS = _FIELD_SCHEMAS | {"dependentRequired", "dependentSchemas", "dependencies"}
_SUBSCHEMAS = {
    "items", "additionalItems", "prefixItems", "contains", "additionalProperties", "propertyNames",
    "unevaluatedProperties", "unevaluatedItems", "allOf", "anyOf", "oneOf", "not", "if", "then", "else",
    "contentSchema",
}
_ANNOTATIONS = {"default", "example", "examples", "description", "title", "$comment", "markdownDescription"}
_PRIVATE_SCHEMA = "This operation's schema contains private constraints. SKAZ cannot expose or call it."


def compact_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _schema_node(node: Any, sensitive: bool = False) -> Any:
    """Project JSON Schema without treating property names as supplied credentials."""
    if isinstance(node, list):
        return [_schema_node(value, sensitive) for value in node]
    if not isinstance(node, dict):
        if public_value(node) != node:
            raise ToolInputError(_PRIVATE_SCHEMA)
        return node
    result: dict[str, Any] = {}
    for key, value in node.items():
        if clean_text(key) != key:
            raise ToolInputError(_PRIVATE_SCHEMA)
        if key in _SCHEMA_MAPS and isinstance(value, dict):
            children = {}
            for name, child in value.items():
                if clean_text(name) != name:
                    raise ToolInputError(_PRIVATE_SCHEMA)
                # Use the same credential-name policy as the approval card, on a sentinel, not a schema.
                private = key in _FIELD_SCHEMAS and public_value({name: None})[name] is not None
                children[name] = _schema_node(child, sensitive or private)
            result[key] = children
        elif key in _SUBSCHEMAS:
            result[key] = _schema_node(value, sensitive)
        elif key in _ANNOTATIONS:
            if sensitive and key in {"default", "example", "examples"}:
                continue
            if public_value(value) == value:
                result[key] = value
        else:
            # Literal constraints must survive unchanged, including objects inside const or enum.
            if (sensitive and key in {"const", "enum"}) or public_value({key: value}) != {key: value}:
                raise ToolInputError(_PRIVATE_SCHEMA)
            result[key] = value
    return result


def public_schema(tool: dict[str, Any]) -> dict[str, Any]:
    if clean_text(tool["name"]) != tool["name"]:
        raise ToolInputError(_PRIVATE_SCHEMA)
    schema = tool.get("inputSchema")
    if not isinstance(schema, dict):
        raise ToolInputError("The selected tool's argument schema is unavailable.")
    return dict(_schema_node(schema))


def _inline_schema(tool: dict[str, Any], *, browsing: bool) -> dict[str, Any]:
    schema = tool.get("inputSchema")
    if not isinstance(schema, dict):
        return {}
    try:
        projected = public_schema(tool)
    except ToolInputError as error:
        return {"schema_error": str(error)}
    if (browsing and projected != schema) or size(compact_json(projected)) > _INLINE_SCHEMA_BYTES:
        return {}
    return {"inputSchema": projected}


def operation_row(tool: dict[str, Any]) -> dict[str, Any]:
    if clean_text(tool["name"]) != tool["name"]:
        return {"schema_error": _PRIVATE_SCHEMA}
    return {"name": tool["name"], "description": clean_text(tool.get("description") or ""),
            **_inline_schema(tool, browsing=False)}


def fit_catalog(field: str, rows: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], bool]:
    page, more = _fit("skaz_mcp_list", {"status": "ok"}, field, rows, _PAGE_BYTES)
    if page:
        # Escapes guarding the untrusted-data fence can expand after JSON encoding.
        count = fitting(len(page), lambda n: size(render(
            "skaz_mcp_list", {"status": "ok", field: page[:n]})) <= _PAGE_BYTES)
        if count:
            return page[:count], count < len(rows)
    if not rows:
        return page, more
    # A single oversized row must never return an empty page with the same offset.
    first = rows[0].copy()
    labels = {"description", "service", "recipient", "alias"}
    if field == "connections":
        labels.add("name")
    for label in labels:
        if isinstance(first.get(label), str) and len(first[label]) > 160:
            first[label] = first[label][:160] + "…"
    page, _ = _fit("skaz_mcp_list", {"status": "ok"}, field, [first], _PAGE_BYTES)
    if not page:
        raise ToolInputError("An MCP catalog entry is too large to show safely.")
    return page, len(rows) > 1


def _previews(page: list[dict[str, Any]], catalog: list[dict[str, Any]]) -> None:
    """Fit the original page first. Spend only spare space on optional previews."""
    used = size(render("skaz_mcp_list", {"status": "ok", "connections": page}))
    available = min(_PREVIEW_BYTES, _PAGE_BYTES - used - 256)
    previews: list[tuple[dict[str, Any], dict[str, Any]]] = []
    for row, item in zip(page, catalog, strict=False):
        tools = [t for t in item["tools"][:3] if clean_text(t["name"]) == t["name"]]
        if not tools:
            continue
        names = [{"name": t["name"]} for t in tools]
        cost = size(render("skaz_mcp_list", {"tools": names})) - size(render("skaz_mcp_list", {})) + 2
        if cost <= available:
            row["tools"] = names
            previews.extend(zip(names, tools, strict=True))
            available -= cost
    # Reserve names across the whole page before spending the rest on any one service's schemas.
    for name, tool in previews:
        schema = _inline_schema(tool, browsing=True)
        cost = size(render("skaz_mcp_list", schema)) - size(render("skaz_mcp_list", {})) + 2
        if schema and cost <= available:
            name.update(schema)
            available -= cost


def _words(value: str) -> set[str]:
    return set(_WORD.findall(_CAMEL.sub(" ", value).casefold()))


def _hits(terms: set[str], words: set[str]) -> set[str]:
    return {term for term in terms if term in words or (
        len(term) >= 3 and any(word.startswith(term) for word in words)
    )}


# Stems cover inflections. A literal hit in any service wins over all translations.
_TERMS = {
    "най": "find search lookup", "иск": "find search", "поищ": "find search", "поиск": "search",
    "покаж": "show list", "вывед": "list show", "спис": "list", "проч": "read get fetch",
    "чита": "read", "откро": "open read", "получ": "get fetch", "загруз": "load download",
    "созда": "create add new", "сдел": "make create", "добав": "add create", "запиш": "write save",
    "сохра": "save", "отправ": "send post", "пришл": "send", "напиш": "write send",
    "обнов": "update refresh", "измени": "edit update change", "исправ": "edit update",
    "удал": "delete remove", "перемест": "move", "заплан": "schedule", "проверь": "check",
    "счет": "invoice bill account", "оплат": "pay payment", "заказ": "order", "клиент": "client customer",
    "встреч": "meeting appointment event", "событи": "event", "календар": "calendar",
    "расписан": "schedule", "дат": "date", "предстоящ": "upcoming", "звон": "call",
    "документ": "document doc", "файл": "file", "папк": "folder directory", "замет": "note",
    "архив": "archive", "таблиц": "table sheet", "строк": "row", "страниц": "page",
    "задач": "task todo issue", "дела": "task todo", "проект": "project", "отчет": "report",
    "пись": "email mail message", "почт": "mail email", "сообщ": "message", "чат": "chat",
    "канал": "channel", "контакт": "contact", "комментар": "comment", "ответ": "reply response",
    "пользовател": "user", "команд": "team", "билет": "ticket", "заявк": "ticket request",
    "напомин": "reminder", "карт": "card", "доск": "board", "статус": "status",
}


def _translated(query: str) -> set[str]:
    return {term for word in _words(query.replace("ё", "е").replace("Ё", "Е"))
            for stem, terms in _TERMS.items() if word.startswith(stem) for term in terms.split()}


def _hint(catalog: list[dict[str, Any]], connection_id: str | None) -> str:
    examples: dict[str, None] = {}
    for item in catalog:
        if connection_id is None or connection_id == item["id"]:
            for tool in item["tools"]:
                name = tool["name"]
                if clean_text(name) != name:
                    continue
                for word in _WORD.findall(_CAMEL.sub(" ", name)):
                    if word.isascii() and word.isalpha() and 2 <= len(word) <= 32:
                        examples[word.lower()] = None
                if len(examples) >= 6:
                    break
        if len(examples) >= 6:
            break
    suffix = " such as " + ", ".join(list(examples)[:6]) if examples else ""
    return "Try English keywords from operation names" + suffix + "."


class CatalogPages:
    """Remember the ordered catalog a chat first paged through. Never store query text or schemas."""

    def __init__(self) -> None:
        self._seen: OrderedDict[bytes, bytes] = OrderedDict()
        self._lock = threading.Lock()

    def changed(self, chat: str, query: str | None, connection: str | None, offset: int,
                items: list[dict[str, Any]]) -> bool:
        key = hashlib.sha256(compact_json([chat, query, connection]).encode()).digest()
        source = ((item["id"], item.get("name"), item.get("alias"), item.get("recipient"), item["tools"])
                  for item in items if not connection or item["id"] == connection)
        digest = hashlib.sha256()
        for row in source:
            digest.update(json.dumps(row, sort_keys=True).encode())
        with self._lock:
            if offset:
                return self._seen.get(key) != digest.digest()
            self._seen[key] = digest.digest()
            self._seen.move_to_end(key)
            if len(self._seen) > 512:
                self._seen.popitem(last=False)
            return False


def changed_page() -> dict[str, Any]:
    return {"status": "changed", "tools": [], "next_offset": 0,
            "hint": "The operation list changed. Start again at offset zero."}


def _matches(
    catalog: list[dict[str, Any]], query: str, connection_id: str | None, offset: int,
    terms: set[str],
) -> tuple[list[dict[str, Any]], int]:
    literal = query.strip().casefold()
    ranked: list[tuple[tuple[bool, int, int, int], dict[str, Any], dict[str, Any], str]] = []
    for item in catalog:
        if connection_id is not None and item["id"] != connection_id:
            continue
        summary = Extensions.connection_summary(item)
        service = _hits(terms, _words(summary["name"]) | _words(summary["alias"]))
        for tool in item["tools"]:
            if clean_text(tool["name"]) != tool["name"]:
                continue
            name = _hits(terms, _words(tool["name"]))
            description = clean_text(tool.get("description") or "")
            found = name | service | _hits(terms, _words(description))
            exact = literal == tool["name"].casefold()
            if exact or found:
                score = (exact, len(found), len(name), len(service))
                ranked.append((score, summary, tool, description))
    # Stable ties follow the saved connection and operation order. Never merge names across apps.
    ranked.sort(key=lambda match: match[0], reverse=True)
    rows = []
    for _, summary, tool, description in ranked[offset : offset + _SEARCH_ROWS]:
        rows.append({
            "connection_id": summary["id"],
            "service": summary["name"],
            "alias": summary["alias"],
            "recipient": summary["recipient"][:256],
            "name": tool["name"],
            "description": description[:256],
            **_inline_schema(tool, browsing=True),
        })
    return rows, len(ranked)


def local_page(
    extensions: Extensions, query: str | None, connection_id: str | None, offset: int,
    pages: CatalogPages | None = None, chat: str = "",
) -> dict[str, Any]:
    snapshot = getattr(extensions, "active_catalog", None)
    catalog = snapshot() if snapshot else []
    if pages and pages.changed(chat, query, connection_id, offset, catalog):
        return changed_page()
    if query is not None:
        field = "tools"
        rows, total = _matches(catalog, query, connection_id, offset, _words(query))
        if not total and (terms := _translated(query)):
            rows, total = _matches(catalog, query, connection_id, offset, terms)
    else:
        field = "connections"
        summaries = ([Extensions.connection_summary(item) for item in catalog]
                     if snapshot else extensions.discover())
        rows, total = summaries[offset:], len(summaries)
    page, _ = fit_catalog(field, rows)
    if query is None and catalog:
        _previews(page, catalog[offset:])
    end = offset + len(page)
    return {"status": "ok", "call_format": CALL_FORMAT, field: page,
            "next_offset": end if end < total else None,
            **({"hint": _hint(catalog, connection_id)} if query is not None and not total else {})}
