from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import pytest

from skaz.knowledge.library.library import INBOX_ID
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources import figures
from skaz.knowledge.sources.card_window import CardChanged
from skaz.knowledge.sources.document_card import CARD_NAME
from skaz.knowledge.sources.service import SourceService
from tests.knowledge.pdf_fixtures import make_pdf


def test_scan_cache_shared_by_read_and_concurrent_lists(ready: KnowledgeService, tmp_path: Path) -> None:
    """[feature:media.figures] Even an empty detection survives another reader opening the same card."""
    path = tmp_path / "scan.pdf"
    path.write_bytes(make_pdf([b"q 612 0 0 792 0 0 cm /Im1 Do Q\n"] * 2, image=True))
    sources = SourceService(ready)
    mid = sources.add_file(path, INBOX_ID).material_id
    with (
        patch.object(figures, "_layout", return_value=[]) as layout,
        patch.object(figures, "render_card_section", wraps=figures.render_card_section) as render,
    ):
        with ThreadPoolExecutor(4) as pool:
            results = list(pool.map(lambda _: figures.list_figures(sources, mid), range(4)))
        assert len(results[0].figures) == 2 and all(result == results[0] for result in results)
        assert figures.list_figures(SourceService(ready), mid) == results[0]
        assert layout.call_count == render.call_count == 2
        with patch.object(figures, "_raster_data", return_value=None) as read:
            first = results[0].figures[0]
            assert figures.read_figure(sources, mid, first.id) == first
            read.assert_called_once()
        assert layout.call_count == 2 and render.call_count == 3

        with patch.object(figures, "_LAYOUT_VERSION", figures._LAYOUT_VERSION + 1):
            assert figures.list_figures(sources, mid) == results[0]
            assert figures.list_figures(sources, mid) == results[0]
        assert layout.call_count == 4 and render.call_count == 5

        card = ready.require().locate_material(mid) / ".skaz" / CARD_NAME
        with card.open("ab") as out:
            out.write(b"changed")
        with pytest.raises(CardChanged):
            figures.list_figures(sources, mid)
        assert layout.call_count == 4
