"""Small date parser shared by metadata readers without importing library services."""

from __future__ import annotations

import re
from datetime import date, datetime


def partial_iso_date(value: object) -> str | None:
    """Validate ISO dates. Preserve the precision of partial dates and the publisher's local day."""
    if not isinstance(value, str) or not value or len(value) > 64:
        return None
    text = value.strip()
    try:
        if re.fullmatch(r"[0-9]{4}(?:-[0-9]{2})?", text):
            date.fromisoformat(text + ("-01-01" if len(text) == 4 else "-01"))
            return text
        if re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T ].+)?", text):
            return datetime.fromisoformat(text).date().isoformat()
    except ValueError:
        pass
    return None
