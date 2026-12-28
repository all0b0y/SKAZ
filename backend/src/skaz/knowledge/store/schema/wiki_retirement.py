"""Keep retired source blocks readable, but exclude them from new wiki evidence."""

NAME = "wiki_retirement"
VERSION = 1

SQL = """
ALTER TABLE blocks ADD COLUMN retired INTEGER NOT NULL DEFAULT 0 CHECK(retired IN (0,1));
UPDATE pages SET file_sha256='' WHERE kind='concept';
"""
