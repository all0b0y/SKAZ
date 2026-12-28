"""Use a real vault for both sides of a delayed cache acknowledgement."""
from pathlib import Path

import pytest

from skaz.knowledge.me import policy
from skaz.knowledge.me.graph import GraphEntry, GraphState, MeGraphStore
from skaz.knowledge.me.policy import ProjectionReader, TurnContext
from skaz.knowledge.me.store import MeStore
from skaz.knowledge.me.vault import MeVault


def _procedure(name: str) -> TurnContext:
    return TurnContext("chat", f"Use my {name}.", "unknown", False)


def test_late_cache_acknowledgement_cannot_cross_generations(tmp_path: Path) -> None:
    one, two = tmp_path / "first", tmp_path / "second"
    before = "Private recipe from the first profile"
    after = "Independent recipe from the second profile"
    for directory, text in ((one, before), (two, after)):
        MeStore(MeVault(directory)).create("Checklist", "Instructions", text)
    first = MeGraphStore(one).open()
    second = MeGraphStore(two).open()
    # The same preferences can have been restored into a different installation.
    second = second.model_copy(update={"controls": first.controls})
    assert first.generation != second.generation
    reader = ProjectionReader()
    task = _procedure("Checklist")
    delayed = reader.read(first, task, frozenset())
    assert before in delayed.block
    assert after in reader.read(second, task, frozenset()).block
    reader.materialized(delayed)
    current = reader.read(second, task, frozenset())
    assert after in current.block and before not in current.block


@pytest.mark.parametrize("capacity", [1, 4])
def test_rare_procedure_survives_eviction_but_not_forget(tmp_path: Path, capacity: int) -> None:
    legacy = MeStore(MeVault(tmp_path))
    original = legacy.create("Rare routine", "Analysis", "First check the units")
    others = [legacy.create(f"Checklist {i}", "Analysis", f"Inspect item {i}") for i in range(6)]
    graph = MeGraphStore(tmp_path)
    graph.create(text="Use precise notation.", area="chat")
    reader = ProjectionReader(capacity=capacity)
    task = _procedure(original.title)
    initial = reader.read(graph.open(), task, frozenset())
    reader.materialized(initial)
    for i in range(100):
        other = others[i % len(others)]
        selection = reader.read(graph.open(), _procedure(other.title), frozenset(), opportunity=True)
        assert other.text in selection.block and original.text not in selection.block
        assert "Use precise notation." in selection.block
        reader.materialized(selection)
    assert len(reader._warm) == capacity and original.id not in reader._warm
    assert reader.read(graph.open(), task, frozenset()).block == initial.block
    reopened = MeGraphStore(tmp_path)
    cold = ProjectionReader()
    assert cold.read(reopened.open(), task, frozenset()).block == initial.block
    reopened.forget(original.id, original.version)
    reader.materialized(initial)
    latest = reader.read(graph.open(), task, frozenset()).block
    assert "Use precise notation." in latest and original.text not in latest


def test_lookup_selects_once_and_matches_the_exact_result(monkeypatch: pytest.MonkeyPatch) -> None:
    entries = {
        str(i): [GraphEntry(id=str(i), revision=i + 1, text=f"Inspect sample {i}",
                            area="chat", kind="procedure", title=f"Checklist {i}")]
        for i in range(1000)
    }
    state = GraphState(entries=entries, revision=1000)
    tasks = [_procedure(f"Checklist {i}") for i in (951, 2, 800, 1080)]
    reference = [policy.resolve(state, context) for context in tasks]
    select = policy._select
    calls = 0

    def count(plan: policy._Plan, context: TurnContext) -> tuple[list[GraphEntry], frozenset[str]]:
        nonlocal calls
        calls += 1
        return select(plan, context)

    monkeypatch.setattr(policy, "_select", count)
    reader = ProjectionReader()
    for index, task in enumerate(tasks):
        assert reader.read(state, task, frozenset(), opportunity=True) == reference[index]
    assert calls == len(tasks)


@pytest.mark.parametrize("count", [100, 1000, 10000])
def test_warm_profile_reuses_sizes_across_overrides_and_budget_changes(
    count: int, monkeypatch: pytest.MonkeyPatch,
) -> None:
    entries = {str(i): [GraphEntry(id=str(i), revision=i + 1, area="chat", kind="fact",
                                   text=f"  Космический объект {i} < {i+1} & образец  ")]
               for i in range(count)}
    entries["rule"] = [GraphEntry(id="rule", revision=count + 1, area="chat",
                                  kind="instruction", text="Keep answers short.")]
    state = GraphState(entries=entries, revision=count + 1)
    tasks = [TurnContext("chat", query, "unknown", False, available_bytes=budget)
             for query, budget in (("First question", None), ("Explain in detail", 580),
                                   ("Another question", 900), ("Final question", None))]
    expected = [policy.resolve(state, ctx) for ctx in tasks]
    assert "Keep answers short." in expected[0].block and "Keep answers short." not in expected[1].block
    assert len(expected[1].included) < len(expected[2].included) < len(expected[3].included)
    reader = ProjectionReader()
    assert reader.read(state, tasks[0], frozenset()) == expected[0]
    original = policy.entry_size
    calls = 0

    def count_sizes(item: GraphEntry) -> tuple[int, int, str]:
        nonlocal calls
        calls += 1
        return original(item)

    monkeypatch.setattr(policy, "entry_size", count_sizes)
    for ctx, result in zip(tasks[1:], expected[1:], strict=True):
        assert reader.read(state, ctx, frozenset()) == result
        assert ctx.available_bytes is None or len(result.block.encode()) <= ctx.available_bytes
    assert calls == 0


def test_byte_budget_does_not_render_every_omitted_line_again(monkeypatch: pytest.MonkeyPatch) -> None:
    entries = {str(i): [GraphEntry(id=str(i), revision=i + 1, area="chat", kind="fact",
                                   text="А & Б < В > Г" * 10)] for i in range(500)}
    entries["0"][0] = entries["0"][0].model_copy(update={"text": "A\n   \n  B"})
    state = GraphState(entries=entries, revision=500)
    reader = ProjectionReader()
    ctx = TurnContext("chat", "Now", "unknown", False, available_bytes=500)
    first = reader.read(state, ctx, frozenset())
    assert first.included == (("0", 1),) and len(first.omitted_budget) == 499
    render = policy._profile_line
    rendered: set[str] = set()

    def observe(item: GraphEntry) -> str:
        rendered.add(item.id)
        return render(item)

    monkeypatch.setattr(policy, "_profile_line", observe)
    assert reader.read(state, ctx, frozenset()) == first
    assert rendered == {"0"}
