"""Legacy portable HTML remains exportable; opening one prepared page must not read the others."""

from pathlib import Path
from typing import NoReturn

import pytest

from skaz.knowledge.library.library import INBOX_ID, Library
from skaz.knowledge.service import KnowledgeService
from skaz.knowledge.sources.service import SourceService
from tests.knowledge.pdf_fixtures import line, make_pdf


def test_stored_page_seek_without_full_document(
    ready: KnowledgeService, tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    pdf = tmp_path / 'several.pdf'
    pdf.write_bytes(make_pdf([line(f'Target section {i}', 613) for i in range(1, 8)]))
    sources = SourceService(ready)
    mid = sources.add_file(pdf, INBOX_ID).material_id
    reference, = sources.prepare_pdf_pages(mid, pages=[6])
    def full(*_args: object, **_kwargs: object) -> NoReturn:
        pytest.fail('one indexed page reread the entire source')
    monkeypatch.setattr(Library, 'read_material', full)
    original = Path.read_bytes
    monkeypatch.setattr(Path, 'read_bytes', lambda p: full() if p.name == 'material.html' else original(p))
    actual, = sources.prepare_pdf_pages(mid, pages=[6])
    assert actual.data == reference.data and actual.locator == reference.locator
    view, total = sources.display_page(mid, 6)
    assert total == 7 and 'Target section 6' in view
    assert 'Target section 5' not in view and 'data-page="7"' not in view
