"""``canvas``: an answer laid out with A2UI components from SKAZ's display-and-explore catalog.

The agent writes a ```` ```skaz-canvas ```` fence of A2UI v1.0 messages, one JSON object per line:
an optional ``createSurface``, optional ``updateDataModel`` messages, and ``updateComponents`` messages.
Paper draws each complete line while the answer streams; when the fence closes, this module checks
the whole canvas and the checked component tree + data model replaces the live one.

The catalog shows information and lets the user explore local parameters on the canvas itself
(``Slider``, ``Choice``, ``Toggle``, shape selection, reactive ``Scene`` drawings and ``Chart``
curves via ``@path`` and pure local ``@call`` functions ``calc``/``format``/``when``). No component
sends messages, opens URLs, triggers tools or leaves the local surface. Sources follow the fence
as ordinary ``⟦m:…⟧`` references (the canvas as a whole rests on them).

A component that fails its check is left out and counted (``hidden``), like an item of a block;
a canvas whose ``root`` can't be drawn is broken.
"""
from __future__ import annotations

import json
import math
import re
import unicodedata
from collections.abc import Callable, Iterator, Mapping
from copy import deepcopy
from functools import lru_cache
from typing import Annotated, Any, Literal

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    TypeAdapter,
    ValidationError,
    model_validator,
)

from . import canvas_expr, md
from .base import BlockError, Strict, clean, describe

_TOKEN = re.compile(r"⟦[^⟦⟧]*⟧")
#: Spaces left inside a line where a token was (leading indentation is Markdown structure).
_GAP = re.compile(r"(?<=\S)[ \t]{2,}(?=\S)")
_SVG_PATH_RE = re.compile(r"^\s*[Mm][MmLlHhVvCcSsQqTtAaZz0-9eE.,+\-\s]{0,1999}$")
_DATA_PATH_RE = re.compile(r"^/[A-Za-z0-9_./-]{1,80}$")
_FORBIDDEN_SEGMENTS = frozenset({"__proto__", "constructor", "prototype", ".."})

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
MAX_SCENE_ELEMENTS = 120
MAX_SCENE_GROUP_DEPTH = 3
MAX_DATA_DEPTH = 4
MAX_DATA_LEAVES = 64
MAX_DATA_JSON_CHARS = 8192

#: A2UI fields every component may carry; SKAZ draws none of them, so they are dropped unread.
_IGNORED = frozenset({"@accessibility", "@metadata", "@catalogId", "weight"})
_MESSAGES = ("createSurface", "updateComponents", "updateDataModel")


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


def _svg_path(value: str) -> str:
    cleaned = clean(value)
    if not cleaned or not _SVG_PATH_RE.match(cleaned):
        raise ValueError("invalid SVG path data (must start with M/m and contain only path commands/numbers)")
    return cleaned


def _check_pointer(path: str) -> str:
    if path == "/":
        return "/"
    if not _DATA_PATH_RE.match(path) or "//" in path:
        raise ValueError("invalid data path")
    for seg in path[1:].split("/"):
        if not seg or seg in _FORBIDDEN_SEGMENTS:
            raise ValueError(f"forbidden path segment '{seg}'")
    return path


def _expr_str(value: str) -> str:
    cleaned = value.strip()
    canvas_expr.validate_expr(cleaned)
    return cleaned


def _line(max_chars: int) -> Any:
    return Annotated[str, Field(min_length=1, max_length=max_chars), AfterValidator(_one_line)]


ComponentId = Annotated[str, Field(pattern=r"^[A-Za-z0-9_.:-]{1,64}$")]
FiniteFloat = Annotated[float, Field(allow_inf_nan=False)]
PositiveFiniteFloat = Annotated[float, Field(gt=0, allow_inf_nan=False)]
Value = FiniteFloat | None
Cell = Annotated[str, Field(max_length=200), AfterValidator(clean)] | Value


class _DynamicBase(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, populate_by_name=True)


class KbCanvasDataPath(_DynamicBase):
    """Reference to a value in the local canvas data model (``{"@path": "/k"}``)."""

    path: Annotated[str, Field(alias="@path"), AfterValidator(_check_pointer)]


class KbCanvasCall(_DynamicBase):
    """Pure local function call evaluated reactively against the canvas data model."""

    call: Literal["calc", "format", "when"] = Field(alias="@call")
    args: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _check_call(self) -> KbCanvasCall:
        if len(self.args) > 16:
            raise ValueError("too many call arguments")
        cleaned_args: dict[str, Any] = {}
        for k, v in self.args.items():
            key = str(k).strip()
            if not key or len(key) > 40 or key in _FORBIDDEN_SEGMENTS:
                raise ValueError(f"invalid argument name '{key}'")
            cleaned_args[key] = _validate_call_arg(v, depth=1)
        if self.call == "calc":
            expr = cleaned_args.get("expr")
            if not isinstance(expr, str) or not expr.strip():
                raise ValueError("calc requires a string 'expr'")
            canvas_expr.validate_expr(expr)
        elif self.call == "format":
            template = cleaned_args.get("template")
            if not isinstance(template, str) or not template or len(template) > 400:
                raise ValueError("format requires a non-empty 'template' string (<= 400 chars)")
            if "digits" in cleaned_args:
                d = cleaned_args["digits"]
                if isinstance(d, bool) or not isinstance(d, (int, float)) or d < 0 or d > 6 or d != int(d):
                    raise ValueError("format 'digits' must be an integer 0..6")
                cleaned_args["digits"] = int(d)
        elif self.call == "when":
            if "cond" not in cleaned_args or "then" not in cleaned_args:
                raise ValueError("when requires 'cond' and 'then'")
            cond = cleaned_args["cond"]
            if isinstance(cond, str) and cond.strip():
                canvas_expr.validate_expr(cond)
        self.args = cleaned_args
        return self


def _validate_call_arg(val: Any, depth: int) -> Any:
    if depth > 6:
        raise ValueError("call arguments nested too deeply")
    if val is None or isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        if not math.isfinite(val):
            raise ValueError("non-finite number in call args")
        return float(val) if isinstance(val, float) else val
    if isinstance(val, str):
        cleaned = unicodedata.normalize("NFC", _TOKEN.sub("", val)).replace("⟦", "").replace("⟧", "")
        if len(cleaned) > 400:
            raise ValueError("call string argument too long")
        return cleaned
    if isinstance(val, dict):
        if "@path" in val and set(val) == {"@path"}:
            return KbCanvasDataPath.model_validate(val).model_dump(mode="json", by_alias=True)
        if "@call" in val and set(val) <= {"@call", "args"}:
            return KbCanvasCall.model_validate(val).model_dump(mode="json", by_alias=True)
        raise ValueError("nested objects in call args must be @path or @call")
    raise ValueError("unsupported call argument value")


DynNumber = FiniteFloat | KbCanvasDataPath | KbCanvasCall
DynString = _line(500) | KbCanvasDataPath | KbCanvasCall
DynBool = bool | KbCanvasDataPath | KbCanvasCall


class KbCanvasComponentBase(Strict):
    id: ComponentId
    visible: DynBool | None = Field(default=None, exclude_if=lambda v: v is None)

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
    title: _line(120) | KbCanvasDataPath | KbCanvasCall | None = None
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
    """Markdown with math (``$…$``); ``title``/``subtitle``/``caption`` are one line.

    May bind via ``@path`` or ``@call``.
    """

    component: Literal["Text"]
    text: (
        Annotated[str, Field(min_length=1, max_length=4000), AfterValidator(_markdown)]
        | KbCanvasDataPath
        | KbCanvasCall
    )
    variant: Literal["title", "subtitle", "body", "caption"] = "body"

    @model_validator(mode="after")
    def _short_lines(self) -> KbCanvasText:
        if self.variant != "body" and isinstance(self.text, str):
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
    """Either discrete ``values`` (matching ``labels``) or a reactive math formula ``expr`` of ``x``."""

    name: _line(60)
    values: list[DynNumber | None] | None = Field(default=None, min_length=1, max_length=40)
    expr: Annotated[str, Field(min_length=1, max_length=300), AfterValidator(_expr_str)] | None = None

    @model_validator(mode="after")
    def _values_or_expr(self) -> KbCanvasSeries:
        if (self.values is None) == (self.expr is None):
            raise ValueError("each series needs either 'values' or 'expr', not both")
        return self


class KbCanvasChart(KbCanvasComponentBase):
    """Measured bars/lines (with ``labels``) or reactive mathematical plots (``expr`` over ``xRange``)."""

    component: Literal["Chart"]
    variant: Literal["bar", "line", "plot"] = "bar"
    labels: list[_line(60)] | None = Field(default=None, min_length=1, max_length=40)
    series: list[KbCanvasSeries] = Field(min_length=1, max_length=6)
    unit: _line(16) | None = None
    xRange: list[FiniteFloat] | None = Field(default=None, min_length=2, max_length=2)
    yRange: list[FiniteFloat] | None = Field(default=None, min_length=2, max_length=2)
    xLabel: _line(60) | None = None
    samples: Annotated[int, Field(ge=10, le=200)] = 60

    @model_validator(mode="after")
    def _series_width(self) -> KbCanvasChart:
        has_expr = any(s.expr is not None for s in self.series)
        has_vals = any(s.values is not None for s in self.series)
        if has_expr and has_vals:
            raise ValueError("a chart cannot mix 'values' and 'expr' series")
        if self.yRange is not None and self.yRange[1] <= self.yRange[0]:
            raise ValueError("yRange[1] must be greater than yRange[0]")
        if has_expr:
            if self.variant == "bar":
                raise ValueError("formula series require variant 'line' or 'plot'")
            if self.xRange is None or self.xRange[1] <= self.xRange[0]:
                raise ValueError("formula series require xRange: [xMin, xMax] with xMax > xMin")
        else:
            if not self.labels:
                raise ValueError("discrete series require 'labels'")
            if any(s.values is None or len(s.values) != len(self.labels) for s in self.series):
                raise ValueError(f"every series needs {len(self.labels)} values, one per label")
        return self


class KbCanvasStat(KbCanvasComponentBase):
    """One key number with what it is (supports dynamic ``@path`` or ``@call``)."""

    component: Literal["Stat"]
    value: _line(40) | KbCanvasDataPath | KbCanvasCall
    label: _line(80) | KbCanvasDataPath | KbCanvasCall
    note: _line(200) | KbCanvasDataPath | KbCanvasCall | None = None


class KbCanvasSlider(KbCanvasComponentBase):
    """Local numeric slider bound to ``@path`` for exploring parameters live."""

    component: Literal["Slider"]
    label: _line(80) | KbCanvasDataPath | KbCanvasCall
    value: KbCanvasDataPath
    min: FiniteFloat
    max: FiniteFloat
    step: PositiveFiniteFloat | None = None
    unit: _line(16) | None = None

    @model_validator(mode="after")
    def _bounds(self) -> KbCanvasSlider:
        if self.max <= self.min:
            raise ValueError("Slider max must be greater than min")
        return self


class KbCanvasChoiceOption(Strict):
    label: _line(60)
    value: _line(60)


class KbCanvasChoice(KbCanvasComponentBase):
    """Local segmented selector bound to a string ``@path``."""

    component: Literal["Choice"]
    label: _line(80) | KbCanvasDataPath | KbCanvasCall | None = None
    value: KbCanvasDataPath
    options: list[KbCanvasChoiceOption] = Field(min_length=2, max_length=8)

    @model_validator(mode="after")
    def _unique_values(self) -> KbCanvasChoice:
        if len({option.value for option in self.options}) != len(self.options):
            raise ValueError("Choice values must be unique")
        return self


class KbCanvasToggle(KbCanvasComponentBase):
    """Local boolean switch bound to ``@path``."""

    component: Literal["Toggle"]
    label: _line(80) | KbCanvasDataPath | KbCanvasCall
    value: KbCanvasDataPath


# -- declarative vector Scene ---------------------------------------------------------------

SceneToneLit = Literal["ink", "muted", "accent", "positive", "negative", "caution", "info"]
SceneFillLit = Literal["none", "solid", "soft", "hatch", "dots", "grid", "stripe"]
SceneStrokeLit = Literal["solid", "dashed", "dotted", "none"]

SceneTone = SceneToneLit | KbCanvasDataPath | KbCanvasCall
SceneFill = SceneFillLit | KbCanvasDataPath | KbCanvasCall
SceneStroke = SceneStrokeLit | KbCanvasDataPath | KbCanvasCall


class KbCanvasSceneSelect(Strict):
    """Optional local click selection on a scene shape: writes ``value`` to ``path``."""

    path: Annotated[str, AfterValidator(_check_pointer)]
    value: Annotated[str, Field(max_length=120), AfterValidator(clean)] | FiniteFloat | bool


class _SceneStyled(Strict):
    tone: SceneTone = "ink"
    fill: SceneFill = "none"
    stroke: SceneStroke = "solid"
    strokeWidth: Annotated[float, Field(ge=0.5, le=12, allow_inf_nan=False)] | None = None
    opacity: DynNumber | None = None
    visible: DynBool | None = None
    onSelect: KbCanvasSceneSelect | None = None


class KbCanvasSceneCircle(_SceneStyled):
    shape: Literal["circle"]
    cx: DynNumber
    cy: DynNumber
    r: DynNumber
    label: DynString | None = None


class KbCanvasSceneEllipse(_SceneStyled):
    shape: Literal["ellipse"]
    cx: DynNumber
    cy: DynNumber
    rx: DynNumber
    ry: DynNumber
    label: DynString | None = None


class KbCanvasSceneRect(_SceneStyled):
    shape: Literal["rect"]
    x: DynNumber
    y: DynNumber
    width: DynNumber
    height: DynNumber
    rx: DynNumber | None = None
    label: DynString | None = None


class KbCanvasSceneLine(Strict):
    shape: Literal["line"]
    x1: DynNumber
    y1: DynNumber
    x2: DynNumber
    y2: DynNumber
    arrow: Literal["none", "end", "start", "both"] = "none"
    label: DynString | None = None
    tone: SceneTone = "ink"
    stroke: SceneStroke = "solid"
    strokeWidth: Annotated[float, Field(ge=0.5, le=12, allow_inf_nan=False)] | None = None
    opacity: DynNumber | None = None
    visible: DynBool | None = None


class KbCanvasScenePolyline(_SceneStyled):
    shape: Literal["polyline"]
    points: list[list[DynNumber]] = Field(min_length=2, max_length=120)

    @model_validator(mode="after")
    def _pairs(self) -> KbCanvasScenePolyline:
        if any(len(p) != 2 for p in self.points):
            raise ValueError("each point must be [x, y]")
        return self


class KbCanvasScenePolygon(_SceneStyled):
    shape: Literal["polygon"]
    points: list[list[DynNumber]] = Field(min_length=3, max_length=60)
    label: DynString | None = None

    @model_validator(mode="after")
    def _pairs(self) -> KbCanvasScenePolygon:
        if any(len(p) != 2 for p in self.points):
            raise ValueError("each point must be [x, y]")
        return self


class KbCanvasScenePath(_SceneStyled):
    shape: Literal["path"]
    d: (
        Annotated[str, Field(min_length=1, max_length=2000), AfterValidator(_svg_path)]
        | KbCanvasDataPath
        | KbCanvasCall
    )


class KbCanvasSceneCurve(_SceneStyled):
    shape: Literal["curve"]
    xExpr: Annotated[str, Field(min_length=1, max_length=300), AfterValidator(_expr_str)]
    yExpr: Annotated[str, Field(min_length=1, max_length=300), AfterValidator(_expr_str)]
    tMin: FiniteFloat = 0.0
    tMax: FiniteFloat = 1.0
    samples: Annotated[int, Field(ge=2, le=200)] = 64
    closed: bool = False

    @model_validator(mode="after")
    def _range(self) -> KbCanvasSceneCurve:
        if self.tMax <= self.tMin:
            raise ValueError("curve tMax must be greater than tMin")
        return self


class KbCanvasSceneText(Strict):
    shape: Literal["text"]
    x: DynNumber
    y: DynNumber
    text: DynString
    align: Literal["start", "middle", "end"] = "middle"
    size: Literal["sm", "md", "lg"] = "md"
    weight: Literal["normal", "bold"] = "normal"
    tone: SceneTone = "ink"
    opacity: DynNumber | None = None
    visible: DynBool | None = None
    onSelect: KbCanvasSceneSelect | None = None


KbCanvasSceneLeaf = Annotated[
    KbCanvasSceneCircle
    | KbCanvasSceneEllipse
    | KbCanvasSceneRect
    | KbCanvasSceneLine
    | KbCanvasScenePolyline
    | KbCanvasScenePolygon
    | KbCanvasScenePath
    | KbCanvasSceneCurve
    | KbCanvasSceneText,
    Field(discriminator="shape"),
]


class KbCanvasSceneGroup(Strict):
    shape: Literal["group"]
    tx: DynNumber | None = None
    ty: DynNumber | None = None
    rotate: DynNumber | None = None
    scale: DynNumber | None = None
    originX: DynNumber | None = None
    originY: DynNumber | None = None
    opacity: DynNumber | None = None
    visible: DynBool | None = None
    elements: list[KbCanvasSceneLeaf | KbCanvasSceneGroup] = Field(min_length=1, max_length=60)


KbCanvasSceneElement = Annotated[
    KbCanvasSceneCircle | KbCanvasSceneEllipse | KbCanvasSceneRect | KbCanvasSceneLine
    | KbCanvasScenePolyline | KbCanvasScenePolygon | KbCanvasScenePath | KbCanvasSceneCurve
    | KbCanvasSceneText | KbCanvasSceneGroup,
    Field(discriminator="shape"),
]
KbCanvasSceneGroup.model_rebuild()


def _count_scene(elements: list[Any], depth: int) -> int:
    if depth > MAX_SCENE_GROUP_DEPTH:
        raise ValueError(f"Scene group nesting exceeds {MAX_SCENE_GROUP_DEPTH} levels")
    total = 0
    for el in elements:
        total += 1
        if isinstance(el, KbCanvasSceneGroup):
            total += _count_scene(el.elements, depth + 1)
        if total > MAX_SCENE_ELEMENTS:
            raise ValueError(f"Scene holds at most {MAX_SCENE_ELEMENTS} elements")
    return total


class KbCanvasScene(KbCanvasComponentBase):
    """Universal declarative vector canvas (shapes, arrows, paths, curves, groups, selection)."""

    component: Literal["Scene"]
    width: Annotated[float, Field(ge=100, le=1200, allow_inf_nan=False)] = 600.0
    height: Annotated[float, Field(ge=80, le=900, allow_inf_nan=False)] = 320.0
    title: _line(120) | KbCanvasDataPath | KbCanvasCall | None = None
    grid: bool = False
    elements: list[KbCanvasSceneElement] = Field(min_length=1, max_length=80)

    @model_validator(mode="after")
    def _limits(self) -> KbCanvasScene:
        _count_scene(self.elements, 1)
        return self


KbCanvasComponent = Annotated[
    KbCanvasColumn
    | KbCanvasRow
    | KbCanvasCard
    | KbCanvasTabs
    | KbCanvasDivider
    | KbCanvasText
    | KbCanvasList
    | KbCanvasTable
    | KbCanvasChart
    | KbCanvasStat
    | KbCanvasSlider
    | KbCanvasChoice
    | KbCanvasToggle
    | KbCanvasScene,
    Field(discriminator="component"),
]
_COMPONENT: TypeAdapter[KbCanvasComponent] = TypeAdapter(KbCanvasComponent)
_SCENE_ELEMENT: TypeAdapter[KbCanvasSceneElement] = TypeAdapter(KbCanvasSceneElement)
COMPONENTS: dict[str, type[KbCanvasComponentBase]] = {
    "Column": KbCanvasColumn, "Row": KbCanvasRow, "Card": KbCanvasCard, "Tabs": KbCanvasTabs,
    "Divider": KbCanvasDivider, "Text": KbCanvasText, "List": KbCanvasList, "Table": KbCanvasTable,
    "Chart": KbCanvasChart, "Stat": KbCanvasStat, "Slider": KbCanvasSlider, "Choice": KbCanvasChoice,
    "Toggle": KbCanvasToggle, "Scene": KbCanvasScene,
}


class KbCanvasBlock(BaseModel):
    """A checked canvas: its components in reading order, ``root`` first, plus optional initial data model."""

    kind: Literal["canvas"]
    title: str | None
    components: list[KbCanvasComponent]
    data_model: dict[str, Any] = Field(default_factory=dict)


# -- reading the fence & data model ---------------------------------------------------------


def _clean_data_value(value: Any, depth: int, leaves: list[int]) -> Any:
    if depth > MAX_DATA_DEPTH:
        raise BlockError(f"Canvas dataModel is nested deeper than {MAX_DATA_DEPTH} levels.")
    if value is None or isinstance(value, bool):
        leaves[0] += 1
        if leaves[0] > MAX_DATA_LEAVES:
            raise BlockError(f"Canvas dataModel has more than {MAX_DATA_LEAVES} values.")
        return value
    if isinstance(value, (int, float)):
        if not math.isfinite(value):
            raise BlockError("Canvas dataModel numbers must be finite.")
        leaves[0] += 1
        if leaves[0] > MAX_DATA_LEAVES:
            raise BlockError(f"Canvas dataModel has more than {MAX_DATA_LEAVES} values.")
        return value
    if isinstance(value, str):
        leaves[0] += 1
        if leaves[0] > MAX_DATA_LEAVES:
            raise BlockError(f"Canvas dataModel has more than {MAX_DATA_LEAVES} values.")
        cleaned = unicodedata.normalize("NFC", _TOKEN.sub("", value)).replace("⟦", "").replace("⟧", "")
        if len(cleaned) > 500:
            raise BlockError("Canvas dataModel string values must be at most 500 characters.")
        return cleaned
    if isinstance(value, list):
        if len(value) > 64:
            raise BlockError("Canvas dataModel lists must have at most 64 items.")
        return [_clean_data_value(item, depth + 1, leaves) for item in value]
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k, v in value.items():
            key = str(k)
            if not key or len(key) > 64 or key in _FORBIDDEN_SEGMENTS:
                raise BlockError(f"Invalid dataModel key '{key[:40]}'.")
            out[key] = _clean_data_value(v, depth + 1, leaves)
        return out
    raise BlockError("Unsupported value type in canvas dataModel.")


def _set_pointer(model: dict[str, Any], path: str, value: Any) -> dict[str, Any]:
    checked = _check_pointer(path)
    if checked == "/":
        if not isinstance(value, dict):
            raise BlockError("Root updateDataModel value must be an object.")
        return dict(value)
    segments = [seg.replace("~1", "/").replace("~0", "~") for seg in checked[1:].split("/")]
    cur: Any = model
    for seg in segments[:-1]:
        if not isinstance(cur, dict):
            raise BlockError(f"Cannot set dataModel path '{checked}'.")
        nxt = cur.get(seg)
        if not isinstance(nxt, dict):
            nxt = {}
            cur[seg] = nxt
        cur = nxt
    if not isinstance(cur, dict):
        raise BlockError(f"Cannot set dataModel path '{checked}'.")
    cur[segments[-1]] = value
    return model


_TRAILING_BRACKETS = re.compile(r"[}\]]{2,}$")


def _repair_closing_brackets(line: str) -> dict[str, Any] | None:
    """Repair a single-line A2UI JSON object when only its trailing brackets were dropped or swapped."""
    if not line.startswith("{"):
        return None
    match = _TRAILING_BRACKETS.search(line)
    if match is None:
        return None
    prefix = line[: match.start()]
    stack: list[str] = []
    in_str = False
    escape = False
    for ch in prefix:
        if in_str:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch in "{[":
            stack.append(ch)
        elif ch in "}]":
            if not stack or stack[-1] != ("{" if ch == "}" else "["):
                return None
            stack.pop()
    if in_str or not (1 <= len(stack) <= 12) or abs(len(stack) - len(match.group(0))) > 2:
        return None
    candidate = prefix + "".join("}" if c == "{" else "]" for c in reversed(stack))
    try:
        parsed = json.loads(candidate)
    except ValueError:
        return None
    if not isinstance(parsed, dict):
        return None
    names = [name for name in parsed if name != "version"]
    if not names or not all(name in _MESSAGES for name in names):
        return None
    return parsed


_COMPONENTS_HEAD = re.compile(r'^\{\s*"updateComponents"\s*:\s*\{\s*"components"\s*:\s*\[')
_COMPONENT_SEP = re.compile(r',\s*\{\s*"id"\s*:')


def _balance_component(raw: str) -> dict[str, Any] | None:
    """Fix up to 2 excess or missing closing brackets on one serialized component object."""
    stack: list[str] = []
    out: list[str] = []
    in_str = False
    escape = False
    dropped = 0
    for ch in raw:
        if in_str:
            out.append(ch)
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
            out.append(ch)
        elif ch in "{[":
            stack.append(ch)
            out.append(ch)
        elif ch in "}]":
            expected = "{" if ch == "}" else "["
            if not stack:
                if dropped >= 2:
                    return None
                dropped += 1
                continue
            if stack[-1] != expected:
                return None
            stack.pop()
            out.append(ch)
        else:
            out.append(ch)
    if in_str or len(stack) > 2:
        return None
    if stack:
        out.extend("}" if c == "{" else "]" for c in reversed(stack))
    try:
        parsed = json.loads("".join(out))
    except ValueError:
        return None
    if (
        isinstance(parsed, dict)
        and isinstance(parsed.get("id"), str)
        and isinstance(parsed.get("component"), str)
    ):
        return parsed
    return None


def _repair_components_line(line: str) -> dict[str, Any] | None:
    """Recover valid components when one nested @call object miscounts braces mid-line."""
    head = _COMPONENTS_HEAD.match(line)
    if head is None:
        return None
    # Only repair individual components inside a complete envelope. A
    # truncated last component must not turn its siblings into a full answer.
    end = re.search(r"\]\s*\}\s*\}\s*$", line)
    if end is None:
        return None
    body = line[head.end() : end.start()].strip()
    if not body.startswith("{"):
        return None
    starts = [0]
    in_str = False
    escape = False
    i = 0
    while i < len(body):
        ch = body[i]
        if in_str:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            i += 1
            continue
        if ch == '"':
            in_str = True
            i += 1
            continue
        if ch == ",":
            sep = _COMPONENT_SEP.match(body, i)
            if sep is not None:
                starts.append(body.index("{", i + 1))
                i = sep.end()
                continue
        i += 1
    recovered: list[dict[str, Any]] = []
    for idx, start in enumerate(starts):
        stop = starts[idx + 1] if idx + 1 < len(starts) else len(body)
        chunk = body[start:stop].rstrip()
        if idx + 1 < len(starts):
            chunk = chunk.removesuffix(",").rstrip()
        item = _balance_component(chunk)
        if item is None:
            return None
        recovered.append(item)
    if not recovered:
        return None
    return {"updateComponents": {"components": recovered}}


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
            line_end = payload.find("\n", at)
            if line_end < 0:
                line_end = end
            raw_line = payload[at:line_end].strip()
            repaired = _repair_closing_brackets(raw_line) or _repair_components_line(raw_line)
            if repaired is not None:
                yield repaired
                at = line_end
                continue
            line = payload.count("\n", 0, at) + 1
            raise BlockError(f"Line {line} of the canvas is not valid JSON.") from error
        yield from value if isinstance(value, list) else [value]


def _messages(payload: str) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    """The components and initial data model of the canvas."""
    components: dict[str, dict[str, Any]] = {}
    data_model: dict[str, Any] = {}
    for message in _values(payload):
        if not isinstance(message, dict):
            raise BlockError("Each line of the canvas must be one A2UI message object.")
        if message.get("version", VERSION) not in (VERSION, "v" + VERSION):
            raise BlockError(f"Use A2UI version {VERSION}.")
        names = [name for name in message if name != "version"]
        if len(names) != 1 or names[0] not in _MESSAGES:
            shown = ", ".join(str(name)[:40] for name in names) or "nothing"
            raise BlockError(f"A canvas only takes createSurface, updateDataModel and updateComponents "
                             f"messages, not {shown}.")
        kind = names[0]
        body = message[kind]
        if not isinstance(body, dict):
            raise BlockError(f"{kind} must be an object.")
        if kind == "createSurface":
            if body.get("catalogId", CATALOG_ID) != CATALOG_ID:
                raise BlockError(f"Use the catalog {CATALOG_ID}.")
            if "dataModel" in body and body["dataModel"] is not None:
                if not isinstance(body["dataModel"], dict):
                    raise BlockError("createSurface dataModel must be an object.")
                data_model = dict(body["dataModel"])
            continue
        if kind == "updateDataModel":
            path = body.get("path", "/")
            if not isinstance(path, str):
                raise BlockError("updateDataModel path must be a string.")
            if "value" not in body:
                raise BlockError("updateDataModel needs a value.")
            try:
                data_model = _set_pointer(data_model, path, body["value"])
            except ValueError as error:
                raise BlockError(str(error)) from error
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
    cleaned_data = _clean_data_value(data_model, 0, [0]) if data_model else {}
    if len(json.dumps(cleaned_data, ensure_ascii=False)) > MAX_DATA_JSON_CHARS:
        raise BlockError(f"Canvas dataModel exceeds {MAX_DATA_JSON_CHARS} characters.")
    return components, cleaned_data


_CONTAINERS = frozenset({"Column", "Row", "Tabs", "Card"})


def _promote_single_root(raw: dict[str, dict[str, Any]]) -> None:
    """When a 2nd/3rd canvas omits id='root' (e.g. 'root2'), safely promote the sole top-level container."""
    referenced: set[str] = set()
    candidates: list[str] = []
    for cid, data in raw.items():
        comp = data.get("component")
        child_ids: list[str] = []
        if comp in ("Column", "Row") and isinstance(data.get("children"), list):
            child_ids = [c for c in data["children"] if isinstance(c, str)]
        elif comp == "Card" and isinstance(data.get("child"), str):
            child_ids = [data["child"]]
        elif comp == "Tabs" and isinstance(data.get("tabs"), list):
            child_ids = [
                t["child"] for t in data["tabs"] if isinstance(t, dict) and isinstance(t.get("child"), str)
            ]
        referenced.update(child_ids)
        if isinstance(comp, str) and comp in _CONTAINERS and any(c in raw for c in child_ids):
            candidates.append(cid)
    roots = [cid for cid in candidates if cid not in referenced]
    if len(roots) != 1:
        return
    old_id = roots[0]
    raw[ROOT] = {**raw.pop(old_id), "id": ROOT}
    for data in raw.values():
        if data.get("component") in ("Column", "Row") and isinstance(data.get("children"), list):
            data["children"] = [ROOT if c == old_id else c for c in data["children"]]
        elif data.get("component") == "Card" and data.get("child") == old_id:
            data["child"] = ROOT
        elif data.get("component") == "Tabs" and isinstance(data.get("tabs"), list):
            for tab in data["tabs"]:
                if isinstance(tab, dict) and tab.get("child") == old_id:
                    tab["child"] = ROOT


def _salvage_shapes(items: list[Any], path: str, dropped: list[str], depth: int = 1) -> list[Any]:
    """Keep valid siblings, including inside a group. Paths refer to the original array."""
    kept: list[Any] = []
    for index, shape in enumerate(items):
        here = f"{path}.elements[{index}]"
        if index >= (80 if depth == 1 else 60):
            dropped.append(here)
            continue
        if (depth < MAX_SCENE_GROUP_DEPTH and isinstance(shape, dict)
                and shape.get("shape") == "group" and isinstance(shape.get("elements"), list)):
            nested = _salvage_shapes(shape["elements"], here, dropped, depth + 1)
            if shape["elements"] and not nested:
                continue
            shape = {**shape, "elements": nested}
        try:
            kept.append(_SCENE_ELEMENT.validate_python(shape))
        except ValidationError:
            dropped.append(here)
    return kept


def _unknown_names(node: Any, model: Mapping[str, Any]) -> set[str]:
    """Resolve the variables of checked expressions against the final model, including later updates."""
    missing: set[str] = set()

    def check(expr: Any, local: set[str]) -> None:
        if not isinstance(expr, str) or not expr.strip():
            return
        for name in canvas_expr.validate_expr(expr) - local:
            if name in model:
                continue
            value: Any = model
            for key in name.split("."):
                if not isinstance(value, Mapping) or key not in value:
                    missing.add(name)
                    break
                value = value[key]

    if isinstance(node, list):
        for child in node:
            missing.update(_unknown_names(child, model))
    elif isinstance(node, dict):
        if node.get("component") == "Chart":
            for series in node["series"]:
                check(series.get("expr"), {"x"})
        if node.get("shape") == "curve":
            for key in ("xExpr", "yExpr"):
                check(node[key], {"t"})
        if node.get("@call") in ("calc", "when"):
            args = node["args"]
            key = "expr" if node["@call"] == "calc" else "cond"
            check(args.get(key), set(args) - {key})
        children = node["args"] if "@call" in node and isinstance(node.get("args"), dict) else node
        for child in children.values():
            missing.update(_unknown_names(child, model))
    return missing


def build(payload: str, issues: list[str] | None = None) -> tuple[KbCanvasBlock, int]:
    """The checked canvas and how many components were left out; raises ``BlockError``."""
    raw, data_model = _messages(payload)
    if ROOT not in raw:
        _promote_single_root(raw)
    if ROOT not in raw:
        raise BlockError(f"The canvas needs a component with id \"{ROOT}\": the one everything else sits in.")
    valid: dict[str, KbCanvasComponentBase] = {}
    root_error = ""
    omissions: dict[str, list[str]] = {}
    details: list[str] = []
    for cid, data in raw.items():
        if (data.get("component") == "Chart" and "variant" not in data
                and isinstance(data.get("series"), list)
                and any(isinstance(s, dict) and s.get("expr") is not None for s in data["series"])):
            data = {**data, "variant": "plot"}
        try:
            valid[cid] = _COMPONENT.validate_python(data)
        except ValidationError as error:
            if data.get("component") == "Scene" and isinstance(data.get("elements"), list):
                dropped: list[str] = []
                good = _salvage_shapes(data["elements"], cid, dropped)
                details.extend(dropped)
                if good:
                    try:
                        valid[cid] = _COMPONENT.validate_python({**data, "elements": good})
                        omissions[cid] = dropped
                        continue
                    except ValidationError:
                        pass
            if data.get("component") == "Choice" and "Choice values must be unique" in str(error):
                details.append(f"{cid}: Choice values must be unique")
            if (data.get("component") == "Text" and isinstance(data.get("text"), str)
                    and len(data["text"]) > 4000):
                details.append(f"{cid}: Text exceeds 4000 characters")
            if cid == ROOT:
                root_error = describe(error).replace("Invalid block data", "The root component is invalid")
    for cid, component in list(valid.items()):
        unknown = _unknown_names(component.model_dump(mode="json", by_alias=True), data_model)
        if unknown:
            del valid[cid]
            detail = f"{cid}: Unknown name {', '.join(sorted(unknown))}"
            details.append(detail)
            if cid == ROOT:
                root_error = detail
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
        raise BlockError("; ".join(details[:4]) or
                         "The root component has nothing to show: its children are missing or invalid.")
    ordered: list[KbCanvasComponentBase] = []

    def walk(cid: str) -> None:
        ordered.append(kept[cid])
        for child in kept[cid].refs():
            walk(child)

    walk(ROOT)
    block = KbCanvasBlock(kind="canvas", title=None, components=ordered, data_model=data_model)  # type: ignore[arg-type]
    if issues is not None:
        issues.extend(details)
    return block, len(raw) - len(ordered) + sum(len(omissions.get(item.id, ())) for item in ordered)


# -- text views -----------------------------------------------------------------------------


def _eval(value: Any, data_model: Mapping[str, Any]) -> Any:
    if isinstance(value, KbCanvasDataPath):
        return canvas_expr.resolve_path(data_model, value.path)
    if isinstance(value, KbCanvasCall):
        return canvas_expr.eval_dynamic(value.model_dump(mode="json", by_alias=True), data_model)
    if isinstance(value, Mapping):
        return canvas_expr.eval_dynamic(value, data_model)
    return value


def _eval_str(value: Any, data_model: Mapping[str, Any]) -> str:
    resolved = _eval(value, data_model)
    if resolved is None:
        return ""
    if isinstance(resolved, float):
        return _number(resolved)
    return str(resolved)


def markdown(block: KbCanvasBlock) -> list[str]:
    """The canvas as plain Markdown, top to bottom (evaluating initial ``data_model`` values)."""
    by_id = {component.id: component for component in block.components}
    dm = block.data_model
    lines: list[str] = []

    def put(*chunk: str) -> None:
        if lines and lines[-1] != "":
            lines.append("")
        lines.extend(chunk)

    def write(cid: str) -> None:
        component = by_id.get(cid)
        if component is None:
            return
        if component.visible is not None and _eval(component.visible, dm) is False:
            return
        if isinstance(component, KbCanvasColumn):
            for child in component.children:
                write(child)
        elif isinstance(component, KbCanvasCard):
            title = _eval_str(component.title, dm) if component.title is not None else ""
            if title:
                put(f"**{md.text(title)}**")
            write(component.child)
        elif isinstance(component, KbCanvasTabs):
            for tab in component.tabs:
                put(f"**{md.text(tab.title)}**")
                write(tab.child)
        elif isinstance(component, KbCanvasDivider):
            put("---")
        elif isinstance(component, KbCanvasText):
            put(_text_markdown(component, dm))
        elif isinstance(component, KbCanvasList):
            put(*(f"{n}. {md.text(item)}" if component.ordered else f"- {md.text(item)}"
                  for n, item in enumerate(component.items, start=1)))
        elif isinstance(component, KbCanvasTable):
            put(*md.table([md.cell(column) for column in component.columns],
                          [md.row([_cell(value) for value in row]) for row in component.rows]))
        elif isinstance(component, KbCanvasChart):
            unit = f", {md.cell(component.unit)}" if component.unit else ""
            if component.labels is not None and all(series.values is not None for series in component.series):
                header = ["", *(md.cell(series.name) + unit for series in component.series)]
                rows = [
                    md.row([
                        md.cell(label),
                        *(
                            _cell(_eval(series.values[n], dm) if series.values else None)
                            for series in component.series
                        ),
                    ])
                    for n, label in enumerate(component.labels)
                ]
                put(*md.table(header, rows))
            elif component.xRange is not None:
                rng = f"[{_number(component.xRange[0])}, {_number(component.xRange[1])}]"
                put(*(
                    f"- {md.text(series.name)}{unit}: `{series.expr}` on {rng}"
                    for series in component.series
                ))
        elif isinstance(component, KbCanvasStat):
            val = _eval_str(component.value, dm)
            lbl = _eval_str(component.label, dm)
            put(f"**{md.text(val)}** {md.line(lbl)}".rstrip())
            if component.note is not None:
                note = _eval_str(component.note, dm)
                if note:
                    lines.append(f"{md.text(note)}")
        elif isinstance(component, KbCanvasSlider):
            lbl = _eval_str(component.label, dm)
            cur = _eval(component.value, dm)
            cur_str = _number(float(cur)) if isinstance(cur, (int, float)) else _number(component.min)
            unit = f" {md.text(component.unit)}" if component.unit else ""
            put(f"- {md.text(lbl)}: {cur_str}{unit} ({_number(component.min)}..{_number(component.max)})")
        elif isinstance(component, KbCanvasChoice):
            lbl = _eval_str(component.label, dm) if component.label is not None else "Choice"
            cur = _eval_str(component.value, dm)
            shown = next((o.label for o in component.options if o.value == cur), cur)
            opts = ", ".join(o.label for o in component.options)
            put(f"- {md.text(lbl)}: {md.text(shown)} [{md.text(opts)}]")
        elif isinstance(component, KbCanvasToggle):
            lbl = _eval_str(component.label, dm)
            cur = bool(_eval(component.value, dm))
            put(f"- {md.text(lbl)}: {'on' if cur else 'off'}")
        elif isinstance(component, KbCanvasScene):
            title = _eval_str(component.title, dm) if component.title is not None else ""
            texts: list[str] = []
            _collect_scene_texts(component.elements, dm, texts)
            if title:
                put(f"**{md.text(title)}**")
            if texts:
                put(*(f"- {md.text(t)}" for t in texts))

    write(ROOT)
    return lines


def _collect_scene_texts(elements: list[Any], dm: Mapping[str, Any], out: list[str]) -> None:
    for el in elements:
        if getattr(el, "visible", None) is not None and _eval(el.visible, dm) is False:
            continue
        if isinstance(el, KbCanvasSceneGroup):
            _collect_scene_texts(el.elements, dm, out)
            continue
        txt = getattr(el, "text", None) or getattr(el, "label", None)
        if txt is not None:
            resolved = _eval_str(txt, dm)
            if resolved and resolved not in out:
                out.append(resolved)


def _text_markdown(component: KbCanvasText, dm: Mapping[str, Any]) -> str:
    raw = _eval_str(component.text, dm)
    if component.variant == "title":
        return f"### {md.text(raw)}"
    if component.variant == "subtitle":
        return f"#### {md.text(raw)}"
    if component.variant == "caption":
        return f"*{md.text(raw)}*"
    return md.markdown(raw)


def _cell(value: str | float | bool | None) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return md.cell("true" if value else "false")
    if isinstance(value, (int, float)):
        return md.cell(_number(float(value)))
    return md.cell(str(value))


def _number(value: float) -> str:
    if value == int(value) and abs(value) < 1e15:
        return str(int(value))
    return repr(value)


def plain(block: KbCanvasBlock) -> str:
    return "\n".join(markdown(block))


def agent_fence(block: KbCanvasBlock) -> str:
    """The canvas as the agent wrote it, for the chat history."""
    lines: list[str] = []
    if block.data_model:
        payload = {"updateDataModel": {"path": "/", "value": block.data_model}}
        lines.append(json.dumps(payload, ensure_ascii=False))
    components = [
        {"id": component.id, "component": component.component,
         **component.model_dump(mode="json", exclude_defaults=True, by_alias=True)}
        for component in block.components
    ]
    lines.append(json.dumps({"updateComponents": {"components": components}}, ensure_ascii=False))
    return fence("\n".join(lines))


def catalog() -> dict[str, Any]:
    """The catalog for ``skaz_answer_blocks``: components, local functions, and Scene tokens."""
    return deepcopy(_catalog())


@lru_cache(maxsize=1)
def _catalog() -> dict[str, Any]:
    # References throughout the catalog resolve from the same root (#/$defs/...). Do not
    # repeat the path and local function schemas for every component on the MCP wire.
    definitions: dict[str, Any] = {}
    components = {}
    for name, model in COMPONENTS.items():
        schema = _untitled(model.model_json_schema(by_alias=True))
        for key, definition in schema.pop("$defs", {}).items():
            if definitions.setdefault(key, definition) != definition:
                raise ValueError(f"Conflicting canvas definition: {key}")
        components[name] = schema
    return {
        "catalogId": CATALOG_ID,
        "$defs": definitions,
        "components": components,
        "functions": {
            "calc": {"args": {"expr": "math/logic expression string (e.g. 'pi * r^2')"},
                     "returns": "number | boolean | string"},
            "format": {
                "args": {
                    "template": "string with {var} or {var:.2f} placeholders",
                    "digits": "0..6 (optional)",
                },
                "returns": "string",
            },
            "when": {
                "args": {
                    "cond": "boolean | @path | expr string",
                    "then": "any",
                    "else": "any (optional)",
                },
                "returns": "any",
            },
        },
        "scene": {
            "tones": ["ink", "muted", "accent", "positive", "negative", "caution", "info"],
            "fills": ["none", "solid", "soft", "hatch", "dots", "grid", "stripe"],
            "strokes": ["solid", "dashed", "dotted", "none"],
        },
    }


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
