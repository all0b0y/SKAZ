"""Verify every visible label before sharing a PDF diagram with the reader."""

import re
import unicodedata

# Accept exactly the grammar requested from the agent. In particular, Mermaid can
# create implicit nodes on an edge, so extracting quoted strings is insufficient.
_NODE = re.compile(r'(N[1-9][0-9]?)\s*(?:\["([^"]{1,160})"\]|\{"([^"]{1,160})"\})')
_EDGE = re.compile(r"(N[1-9][0-9]?)\s*-->\s*(N[1-9][0-9]?)")
_INVALID = "The model returned an unsupported diagram."


class DiagramLabelError(ValueError):
    """A short, safe explanation that never echoes untrusted agent output."""


def _words(text: str) -> str:
    return " ".join(unicodedata.normalize("NFC", text).casefold().split())


def _check_label(label: str, page: str) -> None:
    if not any(c.isalnum() for c in label) or any(
        unicodedata.category(c)[0] not in "LMN" and c not in " ,.:!?-–—’'()+/%_«»№°" for c in label
    ):
        raise DiagramLabelError(_INVALID)
    if not re.search(r"(?<!\w)" + re.escape(_words(label)) + r"(?!\w)", page):
        raise DiagramLabelError("Not every diagram label could be found on this page.")


def _check_links(nodes: set[str], edges: list[tuple[str, str]]) -> None:
    if not 2 <= len(nodes) <= 48 or not 1 <= len(edges) <= 96:
        raise DiagramLabelError(_INVALID)
    if len(set(edges)) != len(edges):
        raise DiagramLabelError(_INVALID)
    neighbors: dict[str, set[str]] = {node: set() for node in nodes}
    for start, end in edges:
        if start == end or start not in nodes or end not in nodes:
            raise DiagramLabelError("The diagram links to an unverified node.")
        neighbors[start].add(end)
        neighbors[end].add(start)
    seen: set[str] = set()
    pending = {edges[0][0]}
    while pending:
        node = pending.pop()
        seen.add(node)
        pending.update(neighbors[node] - seen)
    if seen != nodes:
        raise DiagramLabelError("The diagram contains disconnected steps.")


def validate_diagram(raw: str, page_text: str) -> tuple[str, int]:
    if len(raw) > 16_384:
        raise DiagramLabelError(_INVALID)
    lines = [line.strip() for line in raw.splitlines() if line.strip()]
    if lines and lines[0] == "```mermaid" and lines[-1] == "```":
        lines = lines[1:-1]
    if not lines or lines[0] not in {"flowchart TD", "flowchart LR"} or len(lines) > 145:
        raise DiagramLabelError(_INVALID)

    page = _words(page_text)
    nodes: set[str] = set()
    edges: list[tuple[str, str]] = []
    for line in lines[1:]:
        if match := _NODE.fullmatch(line):
            node, box, decision = match.groups()
            if node in nodes:
                raise DiagramLabelError(_INVALID)
            _check_label(box or decision, page)
            nodes.add(node)
        elif match := _EDGE.fullmatch(line):
            edges.append((match[1], match[2]))
        else:
            raise DiagramLabelError(_INVALID)
    _check_links(nodes, edges)
    return "\n".join(lines), len(nodes)

def verified_links(mermaid: str, evidence: set[tuple[str, str]], labels: list[str]) -> bool:
    """Only certify complete, directed evidence. Label presence alone never suffices."""
    if not evidence:
        return False
    names: dict[str, str] = {}
    edges: list[tuple[str, str]] = []
    for line in mermaid.splitlines():
        if match := _NODE.fullmatch(line):
            names[match[1]] = _words(match[2] or match[3])
        elif match := _EDGE.fullmatch(line):
            edges.append((match[1], match[2]))
    expected = {(_words(a), _words(b)) for a, b in evidence}
    observed = {(names[a], names[b]) for a, b in edges}
    nodes = [_words(text) for text in labels if text.strip()]
    if len(set(nodes)) != len(nodes) or len(set(names.values())) != len(names):
        return False
    if not expected.issubset(observed) or {(b,a) for a,b in expected}.intersection(observed):
        raise DiagramLabelError("The direction of the connections does not match the original.")
    return set(nodes) == set(names.values()) and expected == observed
