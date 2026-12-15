"""Initialize a first-party library directly under a disposable profile.

The optional pre-populated Documents/SKAZ is an independent copy. Never adopt a
symlink to an outside library or open a profile outside the system temp root.
"""
import sys
import tempfile
from pathlib import Path

from skaz.knowledge.service import KnowledgeService

base = Path(sys.argv[1]).resolve(strict=True)
if not base.is_relative_to(Path(tempfile.gettempdir()).resolve()) or not base.name.startswith("skaz-paper-"):
    raise ValueError("Expected disposable userData.")
documents, data = base / "Documents", base / "data"
for directory in (documents, data):
    if directory.is_symlink() or directory.resolve().parent != base:
        raise ValueError("Unexpected profile path.")
    directory.mkdir(exist_ok=True, mode=0o700)
root = documents / "SKAZ"
if root.is_symlink() or (root.exists() and any(item.is_symlink() for item in root.rglob("*"))):
    raise ValueError("Refusing to follow an external library link.")
service = KnowledgeService(data, documents_dir=documents, documents_sandbox=documents)
try:
    service.connect(None)
    if service.require().root.resolve() != root:
        raise ValueError("Unexpected library directory.")
finally:
    service.close()
