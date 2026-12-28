"""Normalize file header dates before the original is converted to a reading card."""

from __future__ import annotations

import re

from .iso import partial_iso_date


def file_date_fields(dc_date: object, created: object) -> dict[str, str]:
    """Keep only date components, never arbitrary text from the metadata."""
    for key, raw in (("dc:date", dc_date), ("CreationDate", created)):
        if not isinstance(raw, str) or not raw or len(raw) > 64:
            continue
        # The PDF spelling D:YYYYMMDDhhmmss can omit trailing components.
        pdf = re.fullmatch(r"(?:D:)?(\d{4})(\d{2})?(\d{2})?(?:\d{2}){0,3}(?:Z|[+-]\d{2}'?\d{2}'?)?", raw)
        if pdf:
            raw = "-".join(part for part in pdf.groups() if part)
        if parsed := partial_iso_date(raw):
            return {key: parsed}
    return {}
