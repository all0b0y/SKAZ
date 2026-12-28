"""Local checks for the supported subset of a connected app's JSON Schema.

No remote references, patterns, coercions, defaults or schema-supplied diagnostics.
Only names declared in the schema may be used to locate a bad argument.
"""
from __future__ import annotations

import math
import re
from typing import Any

from ..agents.tools import ToolInputError
from .consent import clean_text

_TYPES = frozenset({"string", "integer", "number", "boolean", "array", "object", "null"})


def _number(value: Any) -> bool:
    return type(value) is int or (isinstance(value, float) and math.isfinite(value))


def equal_json(left: Any, right: Any) -> bool:
    """JSON treats true and 1 as distinct, including inside arrays and objects."""
    if _number(left) and _number(right):
        return bool(left == right)
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(equal_json(v, right[k]) for k, v in left.items())
    if isinstance(left, list):
        return len(left) == len(right) and all(equal_json(a, b) for a, b in zip(left, right, strict=True))
    return bool(left == right)


def _field(path: str, name: str) -> str:
    if clean_text(name) != name or not re.fullmatch(r"[\w.-]{1,100}", name):
        return path + ".field"
    return path + "." + name


def _type(value: Any, kind: str) -> bool:
    if kind == "number":
        return _number(value)
    if kind == "integer":
        return type(value) is int or (isinstance(value, float) and value.is_integer())
    return type(value) is {"array": list, "object": dict, "string": str,
                           "boolean": bool, "null": type(None)}[kind]


def validate_arguments(value: Any, schema: Any, path: str = "arguments") -> None:
    def reject(expected: str) -> None:
        raise ToolInputError(f"Invalid {path}. Expected {expected}. Check skaz_mcp_list with connection_id "
                             "and tool for its current schema. Use {} for an operation with no parameters.")

    if schema is False:
        reject("an allowed field")
    if not isinstance(schema, dict):
        return
    kinds = schema.get("type")
    if isinstance(kinds, str):
        kinds = [kinds]
    if (isinstance(kinds, list) and kinds and all(isinstance(t, str) and t in _TYPES for t in kinds)
            and not any(_type(value, t) for t in kinds)):
        reject(" or ".join(dict.fromkeys(kinds)))
    if "const" in schema and not equal_json(value, schema["const"]):
        reject("the constant declared in the schema")
    options = schema.get("enum")
    if isinstance(options, list) and not any(equal_json(value, choice) for choice in options):
        reject("one of the listed enum choices")
    if _number(value):
        for key, low in (("minimum", True), ("maximum", False),
                         ("exclusiveMinimum", True), ("exclusiveMaximum", False)):
            bound = schema.get(key)
            if not _number(bound):
                continue
            exclusive = key.startswith("exclusive") or schema.get("exclusive" + key.title()) is True
            if (value < bound if low else value > bound) or (exclusive and value == bound):
                reject("a number satisfying " + key)
    if isinstance(value, (str, list, dict)):
        suffix = "Length" if isinstance(value, str) else "Items" if isinstance(value, list) else "Properties"
        for key, low in (("min" + suffix, True), ("max" + suffix, False)):
            limit = schema.get(key)
            if type(limit) is int and (len(value) < limit if low else len(value) > limit):
                reject("a size satisfying " + key)
    if isinstance(value, list):
        prefix = schema.get("prefixItems", [])
        items = schema.get("items")
        if isinstance(items, list):
            prefix, items = items, schema.get("additionalItems")
        for i, child in enumerate(value):
            rule = prefix[i] if isinstance(prefix, list) and i < len(prefix) else items
            validate_arguments(child, rule, f"{path}[{i}]")
    if isinstance(value, dict):
        properties = schema.get("properties", {})
        required = schema.get("required", [])
        if isinstance(required, list):
            for name in required:
                if isinstance(name, str) and name not in value:
                    reject("required field " + _field(path, name))
        if isinstance(properties, dict):
            for name, child in value.items():
                if name in properties:
                    validate_arguments(child, properties[name], _field(path, name))
                elif not schema.get("patternProperties"):
                    validate_arguments(child, schema.get("additionalProperties"), path)
