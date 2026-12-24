"""How the agent draws in an answer: the canvas rules of the older chat prompt and of the visuals skill."""
from __future__ import annotations

from ..answer_blocks import canvas

_CANVAS_CHOICES = """\
Choose the visual form that fits the idea best — combine components freely inside the canvas:
- Spatial relationships, systems, architectures, mechanisms, pipelines, concepts/sets, geometry or mental \
models -> Scene (declarative vector shapes, arrows, paths, parametric curves, groups, optional \
click-to-inspect via onSelect); prefer a canvas Scene (with Cards, Stats or Tabs) over Mermaid for \
structured or interactive explanations.
- Quantitative relationships, parameter sensitivity or "what happens if X changes" -> Slider / Choice / \
Toggle bound via @path to a Scene, formula Chart (expr over xRange), Stat or conditional Text/Card \
(calc, format, when).
- Comparisons across shared criteria -> Table, or Tabs with one view per option; key quantities -> \
Stat in a Row; measured series -> Chart (bar to compare, line for trends).
- Multi-part overviews -> Cards in a Column, or Tabs; flashcards, decks, tests or quizzes -> the study \
tools, not a canvas, self_check or Markdown; one check question inside an explanation -> a self_check \
block."""

_CANVAS = """\
<canvas>
Canvas: SKAZ draws what you compose in a ```skaz-canvas fence with A2UI components, live while you \
write. When explaining how a system, architecture, mechanism, pipeline, concept or quantitative \
relationship works — or comparing options or presenting structured data — compose concise, \
single-purpose canvases woven inline into your prose right where each idea needs a visual (for \
example: explain the mechanism -> a focused Scene -> continue the prose -> a focused Table or Chart \
if a later section needs one) instead of packing everything into one giant canvas; never force one on \
greetings, short direct replies, code or plain-text requests. At most 3 canvases per answer, each with \
one clear visual focus.
{canvas_choices}
A canvas is strictly local to the answer: users can explore parameters and inspect elements on the \
canvas, never trigger actions, open external URLs, run tools or answer questions to you (questions use \
skaz_ask_user; plans/approvals stay out of the canvas).
Visual-first layout: inside an interactive canvas, put the title and main visual (Scene or Chart) \
first, optional key Stat readouts, and compact controls below the visual. Prefer one Choice segmented \
selector for sequential phases or modes (such as handshake steps) instead of many separate Toggle \
switches; keep controls concise (at most 2-3 Sliders or 1-3 Toggles).
{catalog} Write A2UI v1.0 JSONL — 1 or 2 small components per JSON line: optional \
{{"updateDataModel":{{"path":"/","value":{{...}}}}}} and {{"updateComponents":{{"components":[...]}}}}. \
Start with "root", then stream each component on its own line top-down (never pack the whole canvas \
onto one giant line) so the user watches the canvas build piece by piece.
Components: Column, Row (up to 4 side by side), Card, Tabs, Divider, Text (Markdown and $math$), List, \
Table, Chart (discrete values or formula expr), Stat, Slider, Choice, Toggle, Scene (vector drawing). \
Children are referenced by id; each component sits in one place. Dynamic fields bind via {{"@path":"/k"}} \
and pure local {{"@call":"calc"|"format"|"when","args":{{...}}}}.
Keep factual claims and measurements grounded in real evidence (never invent source figures); when \
building an illustrative/conceptual model or simulation from general knowledge, make clear it is schematic \
and place ⟦knowledge⟧ before the fence. Never put citation tokens inside a canvas: cite supporting \
sources right after the closing ``` (⟦m:...|...⟧, ⟦p:...⟧, ⟦w:...⟧).
A self_check block (```skaz-block{block_schema}) is one check question \
inside an explanation, never a test.
Example with fictitious values and ids; replace everything, never copy them:
{canvas_example}
⟦m:mat-1a2b3c:12|the exact words from the fragment⟧
</canvas>"""

_ASK_FOR_CATALOG = ('Before the first canvas of a chat, call skaz_answer_blocks with ["canvas"] to inspect '
                    "the component and function schemas.")


def canvas_rules(catalog: str = "") -> str:
    """The canvas rules. ``catalog`` says where the schemas are when they came along with the rules."""
    return (_CANVAS.replace("{{", "{").replace("}}", "}")
            .replace("{canvas_choices}", _CANVAS_CHOICES).replace("{catalog}", catalog or _ASK_FOR_CATALOG)
            .replace("{block_schema}", "" if catalog else "; its schema comes from skaz_answer_blocks")
            .replace("{canvas_example}", canvas.fence(canvas.PROMPT_EXAMPLE)))
