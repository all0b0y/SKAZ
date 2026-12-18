"""``canvas``: an answer laid out with A2UI components from SKAZ's display-only catalog.

The agent writes a ```` ```skaz-canvas ```` fence of A2UI v1.0 messages, one JSON object per line:
an optional ``createSurface`` and ``updateComponents`` messages. Paper draws each complete line
while the answer streams; when the fence closes, this module checks the whole canvas and the
checked component tree replaces the live one.

The catalog only shows information. No component takes an action, a URL, a function call or a
data binding, so a canvas cannot ask the user anything, call a tool or open anything. Sources
follow the fence as ordinary ``⟦m:…⟧`` references (the canvas as a whole rests on them).

A component that fails its check is left out and counted (``hidden``), like an item of a block;
a canvas whose ``root`` can't be drawn is broken.
"""
from __future__ import annotations

import json
import re
import unicodedata
from collections.abc import Callable, Iterator
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, BaseModel, Field, TypeAdapter, ValidationError, model_validator

from . import md
from .base import BlockError, Strict, clean, describe

_TOKEN = re.compile(r"⟦[^⟦⟧]*⟧")
#: Spaces left inside a line where a token was (leading indentation is Markdown structure).
_GAP = re.compile(r"(?<=\S)[ \t]{2,}(?=\S)")

KIND = "canvas"
#: The fence the agent writes (``chats.parsing`` reads the same label).
FENCE = "skaz-canvas"
CATALOG_ID = "skaz:canvas/v1"
VERSION = "1.0"
ROOT = "root"
MAX_COMPONENTS = 80
MAX_DEPTH = 8
MAX_CHILDREN = 24
MAX_ROW = 4
#: A2UI fields every component may carry; SKAZ draws none of them, so they are dropped unread.
_IGNORED = frozenset({"@accessibility", "@metadata", "@catalogId", "weight"})
_MESSAGES = ("createSurface", "updateComponents")


def _one_line(value: str) -> str:
    value = clean(value)
    if not value:
        raise ValueError("must not be empty")
    return value


def _markdown(value: str) -> str:
    """Model Markdown kept as lines, without reference tokens (sources follow the fence) or invisible
    characters."""
    value = unicodedata.normalize("NFC", _TOKEN.sub("", value).replace("⟦", "").replace("⟧", ""))
    value = "".join(char for char in value
                    if char in "\n\t" or unicodedata.category(char) not in ("Cf", "Cc"))
    value = "\n".join(_GAP.sub(" ", line.rstrip()) for line in value.split("\n")).strip()
    if not value:
        raise ValueError("must not be empty")
    return value


def _line(max_chars: int) -> Any:
    return Annotated[str, Field(min_length=1, max_length=max_chars), AfterValidator(_one_line)]


ComponentId = Annotated[str, Field(pattern=r"^[A-Za-z0-9_.:-]{1,64}$")]
Value = Annotated[float, Field(allow_inf_nan=False)] | None
Cell = Annotated[str, Field(max_length=200), AfterValidator(clean)] | Value


class KbCanvasComponentBase(Strict):
    id: ComponentId

    def refs(self) -> list[str]:
        """The ids of the components drawn inside this one."""
        return []

    def keep(self, drawn: Callable[[str], bool]) -> KbCanvasComponentBase | None:
        """This component with only the children that can be drawn (``None``: nothing left to show)."""
        return self


class KbCanvasColumn(KbCanvasComponentBase):
    """Children one under another."""

    component: Literal["Column"]
    children: list[ComponentId] = Field(min_length=1, max_length=MAX_CHILDREN)

    def refs(self) -> list[str]:
        return list(self.children)

    def keep(self, drawn: Callable[[str], bool]) -> KbCanvasComponentBase | None:
        children = [child for child in self.children if drawn(child)]
        return self.model_copy(update={"children": children}) if children else None


class KbCanvasRow(KbCanvasColumn):
    """A few short children side by side (they stack on a narrow screen)."""

    component: Literal["Row"]  # type: ignore[assignment]
    children: list[ComponentId] = Field(min_length=1, max_length=MAX_ROW)


class KbCanvasCard(KbCanvasComponentBase):
    """One child in a card, with an optional heading."""

    component: Literal["Card"]
    title: _line(120) | None = None
    child: ComponentId

    def refs(self) -> list[str]:
        return [self.child]

    def keep(self, drawn: Callable[[str], bool]) -> KbCanvasComponentBase | None:
        return self if drawn(self.child) else None


class KbCanvasTab(Strict):
    title: _line(60)
    child: ComponentId


class KbCanvasTabs(KbCanvasComponentBase):
    """Views of the same subject the user switches between."""

    component: Literal["Tabs"]
    tabs: list[KbCanvasTab] = Field(min_length=1, max_length=6)

    def refs(self) -> list[str]:
        return [tab.child for tab in self.tabs]

    def keep(self, drawn: Callable[[str], bool]) -> KbCanvasComponentBase | None:
        tabs = [tab for tab in self.tabs if drawn(tab.child)]
        return self.model_copy(update={"tabs": tabs}) if tabs else None


class KbCanvasDivider(KbCanvasComponentBase):
    component: Literal["Divider"]


class KbCanvasText(KbCanvasComponentBase):
    """Markdown with math (``$…$``); ``title``/``subtitle``/``caption`` are one line."""

    component: Literal["Text"]
    text: Annotated[str, Field(min_length=1, max_length=4000), AfterValidator(_markdown)]
    variant: Literal["title", "subtitle", "body", "caption"] = "body"

    @model_validator(mode="after")
    def _short_lines(self) -> KbCanvasText:
        if self.variant != "body":
            self.text = _one_line(self.text)
        return self


class KbCanvasList(KbCanvasComponentBase):
    component: Literal["List"]
    items: list[_line(500)] = Field(min_length=1, max_length=50)
    ordered: bool = False


class KbCanvasTable(KbCanvasComponentBase):
    """Rows of values under column headings; the user sorts it by a column."""

    component: Literal["Table"]
    columns: list[_line(80)] = Field(min_length=1, max_length=8)
    rows: list[list[Cell]] = Field(min_length=1, max_length=100)

    @model_validator(mode="after")
    def _row_width(self) -> KbCanvasTable:
        if any(len(row) != len(self.columns) for row in self.rows):
            raise ValueError(f"every row needs {len(self.columns)} cells, one per column")
        return self


class KbCanvasSeries(Strict):
    name: _line(60)
    values: list[Value] = Field(min_length=1, max_length=40)


class KbCanvasChart(KbCanvasComponentBase):
    """Numbers per label as bars or lines; the user hovers for values and hides a series."""

    component: Literal["Chart"]
    variant: Literal["bar", "line"] = "bar"
    labels: list[_line(60)] = Field(min_length=1, max_length=40)
    series: list[KbCanvasSeries] = Field(min_length=1, max_length=6)
    unit: _line(16) | None = None

    @model_validator(mode="after")
    def _series_width(self) -> KbCanvasChart:
        if any(len(series.values) != len(self.labels) for series in self.series):
            raise ValueError(f"every series needs {len(self.labels)} values, one per label")
        return self


class KbCanvasStat(KbCanvasComponentBase):
    """One key number with what it is."""

    component: Literal["Stat"]
    value: _line(40)
    label: _line(80)
    note: _line(200) | None = None


KbCanvasComponent = Annotated[
    KbCanvasColumn | KbCanvasRow | KbCanvasCard | KbCanvasTabs | KbCanvasDivider | KbCanvasText | KbCanvasList
    | KbCanvasTable | KbCanvasChart | KbCanvasStat,
    Field(discriminator="component"),
]
_COMPONENT: TypeAdapter[KbCanvasComponent] = TypeAdapter(KbCanvasComponent)
COMPONENTS: dict[str, type[KbCanvasComponentBase]] = {
    "Column": KbCanvasColumn, "Row": KbCanvasRow, "Card": KbCanvasCard, "Tabs": KbCanvasTabs,
    "Divider": KbCanvasDivider, "Text": KbCanvasText, "List": KbCanvasList, "Table": KbCanvasTable,
    "Chart": KbCanvasChart, "Stat": KbCanvasStat,
}


class KbCanvasBlock(BaseModel):
    """A checked canvas: its components in reading order, ``root`` first."""

    kind: Literal["canvas"]
    title: str | None
    components: list[KbCanvasComponent]


# -- reading the fence ----------------------------------------------------------------------


def _values(payload: str) -> Iterator[Any]:
    """The JSON values of the fence: one per line as written, or pretty-printed, or in a list."""
    decoder = json.JSONDecoder()
    at, end = 0, len(payload)
    while True:
        while at < end and payload[at].isspace():
            at += 1
        if at >= end:
            return
        try:
            value, at = decoder.raw_decode(payload, at)
        except RecursionError as error:
            raise BlockError("The canvas data is nested too deeply.") from error
        except ValueError as error:
            line = payload.count("\n", 0, at) + 1
            raise BlockError(f"Line {line} of the canvas is not valid JSON.") from error
        yield from value if isinstance(value, list) else [value]


def _messages(payload: str) -> dict[str, dict[str, Any]]:
    """The components of the canvas by id (a later definition of an id replaces the earlier one)."""
    components: dict[str, dict[str, Any]] = {}
    for message in _values(payload):
        if not isinstance(message, dict):
            raise BlockError("Each line of the canvas must be one A2UI message object.")
        if message.get("version", VERSION) not in (VERSION, "v" + VERSION):
            raise BlockError(f"Use A2UI version {VERSION}.")
        names = [name for name in message if name != "version"]
        if len(names) != 1 or names[0] not in _MESSAGES:
            shown = ", ".join(str(name)[:40] for name in names) or "nothing"
            raise BlockError(f"A canvas only takes createSurface and updateComponents messages, not {shown}. "
                             "It shows information: no actions, data bindings or questions.")
        body = message[names[0]]
        if not isinstance(body, dict):
            raise BlockError(f"{names[0]} must be an object.")
        if names[0] == "createSurface":
            if body.get("catalogId", CATALOG_ID) != CATALOG_ID:
                raise BlockError(f"Use the catalog {CATALOG_ID}.")
            continue
        listed = body.get("components")
        if not isinstance(listed, list):
            raise BlockError("updateComponents needs a components list.")
        for raw in listed:
            if not isinstance(raw, dict) or not isinstance(raw.get("id"), str):
                raise BlockError("Each component needs a string id.")
            components[raw["id"]] = {key: value for key, value in raw.items() if key not in _IGNORED}
            if len(components) > MAX_COMPONENTS:
                raise BlockError(f"A canvas holds at most {MAX_COMPONENTS} components.")
    return components


def build(payload: str) -> tuple[KbCanvasBlock, int]:
    """The checked canvas and how many components were left out; raises ``BlockError``."""
    raw = _messages(payload)
    if ROOT not in raw:
        raise BlockError(f"The canvas needs a component with id \"{ROOT}\": the one everything else sits in.")
    valid: dict[str, KbCanvasComponentBase] = {}
    root_error = ""
    for cid, data in raw.items():
        try:
            valid[cid] = _COMPONENT.validate_python(data)
        except ValidationError as error:
            if cid == ROOT:
                root_error = describe(error).replace("Invalid block data", "The root component is invalid")
    if ROOT not in valid:
        raise BlockError(root_error or "The root component is invalid.")

    kept: dict[str, KbCanvasComponentBase] = {}
    placed: set[str] = set()

    def draw(cid: str, depth: int) -> bool:
        # A component sits in one place only: a second parent or a cycle leaves the reference out.
        if cid in placed or cid not in valid or depth > MAX_DEPTH:
            return False
        placed.add(cid)
        component = valid[cid].keep(lambda child: draw(child, depth + 1))
        if component is None:
            return False
        kept[cid] = component
        return True

    if not draw(ROOT, 1):
        raise BlockError("The root component has nothing to show: its children are missing or invalid.")
    ordered: list[KbCanvasComponentBase] = []

    def walk(cid: str) -> None:
        ordered.append(kept[cid])
        for child in kept[cid].refs():
            walk(child)

    walk(ROOT)
    block = KbCanvasBlock(kind="canvas", title=None, components=ordered)  # type: ignore[arg-type]
    return block, len(raw) - len(ordered)


# -- text views -----------------------------------------------------------------------------


def markdown(block: KbCanvasBlock) -> list[str]:
    """The canvas as plain Markdown, top to bottom (tabs one after another, a chart as its table)."""
    by_id = {component.id: component for component in block.components}
    lines: list[str] = []

    def put(*chunk: str) -> None:
        if lines and lines[-1] != "":
            lines.append("")
        lines.extend(chunk)

    def write(cid: str) -> None:
        component = by_id.get(cid)
        if isinstance(component, KbCanvasColumn):
            for child in component.children:
                write(child)
        elif isinstance(component, KbCanvasCard):
            if component.title:
                put(f"**{md.text(component.title)}**")
            write(component.child)
        elif isinstance(component, KbCanvasTabs):
            for tab in component.tabs:
                put(f"**{md.text(tab.title)}**")
                write(tab.child)
        elif isinstance(component, KbCanvasDivider):
            put("---")
        elif isinstance(component, KbCanvasText):
            put(_text_markdown(component))
        elif isinstance(component, KbCanvasList):
            put(*(f"{n}. {md.text(item)}" if component.ordered else f"- {md.text(item)}"
                  for n, item in enumerate(component.items, start=1)))
        elif isinstance(component, KbCanvasTable):
            put(*md.table([md.cell(column) for column in component.columns],
                          [md.row([_cell(value) for value in row]) for row in component.rows]))
        elif isinstance(component, KbCanvasChart):
            unit = f", {md.cell(component.unit)}" if component.unit else ""
            header = ["", *(md.cell(series.name) + unit for series in component.series)]
            rows = [md.row([md.cell(label), *(_cell(series.values[n]) for series in component.series)])
                    for n, label in enumerate(component.labels)]
            put(*md.table(header, rows))
        elif isinstance(component, KbCanvasStat):
            put(f"**{md.text(component.value)}** {md.line(component.label)}".rstrip())
            if component.note:
                lines.append(f"{md.text(component.note)}")

    write(ROOT)
    return lines


def _text_markdown(component: KbCanvasText) -> str:
    if component.variant == "title":
        return f"### {md.text(component.text)}"
    if component.variant == "subtitle":
        return f"#### {md.text(component.text)}"
    if component.variant == "caption":
        return f"*{md.text(component.text)}*"
    return md.markdown(component.text)


def _cell(value: str | float | None) -> str:
    if value is None:
        return ""
    if isinstance(value, float):
        return md.cell(_number(value))
    return md.cell(value)


def _number(value: float) -> str:
    if value == int(value) and abs(value) < 1e15:
        return str(int(value))
    return f"{value:.6f}".rstrip("0").rstrip(".")


def plain(block: KbCanvasBlock) -> str:
    return "\n".join(markdown(block))


def agent_fence(block: KbCanvasBlock) -> str:
    """The canvas as the agent wrote it, for the chat history: one updateComponents line."""
    components = [{"id": component.id, "component": component.component,
                   **component.model_dump(mode="json", exclude_defaults=True)}
                  for component in block.components]
    return fence(json.dumps({"updateComponents": {"components": components}}, ensure_ascii=False))


def catalog() -> dict[str, Any]:
    """The catalog for ``skaz_answer_blocks``: each component's description and JSON schema."""
    return {"catalogId": CATALOG_ID,
            "components": {name: _untitled(model.model_json_schema()) for name, model in COMPONENTS.items()}}


def _untitled(node: Any) -> Any:
    """A JSON schema without pydantic's generated titles (a field named ``title`` stays)."""
    if isinstance(node, list):
        return [_untitled(item) for item in node]
    if not isinstance(node, dict):
        return node
    return {key: _untitled(value) for key, value in node.items()
            if not (key == "title" and isinstance(value, str))}


def _jsonl(*lines: dict[str, Any]) -> str:
    return "\n".join(json.dumps(line, ensure_ascii=False, separators=(",", ":")) for line in lines)


def fence(lines: str) -> str:
    return f"```{FENCE}\n{lines}\n```"


#: The short example in the chat instructions (``EXAMPLE`` comes with the catalog).
PROMPT_EXAMPLE = _jsonl(
    {"updateComponents": {"components": [
        {"id": "root", "component": "Column", "children": ["head", "nums", "chart"]},
        {"id": "head", "component": "Text", "variant": "title",
         "text": "Write latency on the lecture's bench"}]}},
    {"updateComponents": {"components": [
        {"id": "nums", "component": "Row", "children": ["s1", "s2"]},
        {"id": "s1", "component": "Stat", "value": "4.0 ms", "label": "Raft"},
        {"id": "s2", "component": "Stat", "value": "8.4 ms", "label": "Basic Paxos"}]}},
    {"updateComponents": {"components": [
        {"id": "chart", "component": "Chart", "variant": "bar", "unit": "ms",
         "labels": ["Basic Paxos", "Multi-Paxos", "Raft"],
         "series": [{"name": "Write latency", "values": [8.4, 4.4, 4.0]}]}]}},
)

EXAMPLE = _jsonl(
    {"updateComponents": {"components": [
        {"id": "root", "component": "Column", "children": ["head", "tabs"]},
        {"id": "head", "component": "Text", "variant": "title",
         "text": "Raft vs Paxos on the lecture's bench"}]}},
    {"updateComponents": {"components": [
        {"id": "tabs", "component": "Tabs", "tabs": [{"title": "Latency", "child": "chart"},
                                                     {"title": "Numbers", "child": "table"}]}]}},
    {"updateComponents": {"components": [
        {"id": "chart", "component": "Chart", "variant": "bar", "unit": "ms",
         "labels": ["Basic Paxos", "Multi-Paxos", "Raft"],
         "series": [{"name": "Write latency", "values": [8.4, 4.4, 4.0]}]}]}},
    {"updateComponents": {"components": [
        {"id": "table", "component": "Table", "columns": ["Protocol", "Latency, ms", "Leader"],
         "rows": [["Basic Paxos", 8.4, "none"], ["Multi-Paxos", 4.4, "stable"], ["Raft", 4.0, "stable"]]}]}},
)
