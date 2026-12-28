"""Offline scoring of the existing result format. No server, client or writer is started."""
from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest
from scripts import wiki_quality as quality

from skaz.knowledge.decisions.protocol import Undecided, YesNoAnswer


def _judge(*unknown: int) -> Any:
    class Answers:
        calls = 0

        async def answer(self, *_: object, **__: object) -> list[object]:
            self.calls += 1
            return [Undecided("timeout") if self.calls in unknown else YesNoAnswer(1.0)]

    return SimpleNamespace(base="unused", client=Answers())


@pytest.fixture
def archive(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    labels = [{"id": name, "paragraphs": ["Один абзац."], "pages": [[name]], "optional": [],
               "facts": ["Один факт."]} for name in ("a", "b")]
    monkeypatch.setattr(quality, "materials", lambda: labels)
    return {"name": "archive", "model": "fixture", "effort": "low", "decisions": None,
            "decision_layer": None,
            "materials": [{"id": name, "state": "done", "seconds": 1,
                           "usage": {"calls": 1, "input_tokens": 1, "output_tokens": 1}}
                          for name in ("a", "b")],
            "pages": [{"title": name, "aliases": [], "original": None,
                       "statements": [{"kind": "from_source", "text": "Один факт.",
                                       "cites": [{"material": name, "seg": 1, "quote": "Один абзац."}]}]}
                      for name in ("a", "b")]}


async def test_silence_is_unknown_for_both_metrics(archive: dict[str, Any],
                                                   capsys: pytest.CaptureFixture[str]) -> None:
    result = await quality.score_one(archive, _judge(1, 2, 3, 4))
    assert result["faithful"] == result["facts"] == 0
    assert result["faithful unknown"] == result["facts unknown"] == 2
    assert "unknown" in capsys.readouterr().out


async def test_even_one_unknown_prevents_a_pass(archive: dict[str, Any]) -> None:
    archive["pages"][0]["statements"] *= 100
    result = await quality.score_one(archive, _judge(1))
    assert 0.98 < result["faithful"] < 1
    assert not quality.broken_limits(result)
    assert not quality.report(result)


@pytest.mark.parametrize("problem", ["missing", "failed", "no time", "no baseline", "zero time"])
async def test_incomplete_comparisons_fail(archive: dict[str, Any], problem: str,
                                          capsys: pytest.CaptureFixture[str]) -> None:
    before = {"materials": [row.copy() for row in archive["materials"]]}
    if problem == "missing":
        archive["materials"].pop()
    elif problem == "failed":
        archive["materials"][0]["state"] = "failed"
    elif problem == "no time":
        del before["materials"][1]["seconds"]
    elif problem == "no baseline":
        before["materials"].pop()
    else:
        before["materials"][0]["seconds"] = 0
    result = await quality.score_one(archive, _judge(), before=before)
    assert not quality.report(result)
    assert "incomplete" in capsys.readouterr().out.lower()


async def test_old_format_and_explicit_diagnosis(archive: dict[str, Any],
                                                capsys: pytest.CaptureFixture[str]) -> None:
    result = await quality.score_one(archive, _judge(), before=archive)
    assert result["time against before"] == 1
    assert quality.report(result)
    capsys.readouterr()
    judge = _judge()
    result = await quality.score_one(archive, judge, only=["b"])
    assert judge.client.calls == 2
    assert quality.report(result)
    assert "not a full result" in capsys.readouterr().out.lower()
