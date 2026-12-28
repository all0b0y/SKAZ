from pathlib import Path

import pytest

from skaz.knowledge.me.graph import MeGraphStore
from skaz.knowledge.me.semantic import LocalEncoder


def test_encoder_mode_is_private(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    encoder = LocalEncoder(tmp_path)
    query = "private-synthetic-query"
    assert not encoder.vector(query)
    assert encoder.mode == "words"
    assert query not in caplog.text
    shipped = LocalEncoder()
    assert len(shipped.vector(query)) == 312
    assert shipped.mode == "cpu"


def test_profile_lock_released_on_exception(tmp_path: Path) -> None:
    first = MeGraphStore(tmp_path)
    with pytest.raises(RuntimeError), first._locked():
        raise RuntimeError
    assert MeGraphStore(tmp_path).open().revision == 0
