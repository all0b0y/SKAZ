"""0.4.0 freshness storage contract. JSON shapes are the matching Kb models."""

import sqlite3

NAME = "freshness"
VERSION = 2

_PUBLICATIONS = """
CREATE TABLE IF NOT EXISTS material_publications (
    material_id TEXT PRIMARY KEY,
    year INTEGER CHECK(year IS NULL OR year BETWEEN 1 AND 9999),
    publication_date TEXT,
    month INTEGER CHECK(month IS NULL OR month BETWEEN 1 AND 12),
    precision TEXT NOT NULL CHECK(precision IN ('day','month','year','unknown')),
    origin TEXT NOT NULL CHECK(origin IN
        ('openalex','arxiv','crossref','page','unknown','file','text','user')),
    evidence_url TEXT,
    updated_at TEXT NOT NULL,
    checked_at TEXT,
    guess INTEGER NOT NULL DEFAULT 0 CHECK(guess IN (0,1)),
    year_end INTEGER CHECK(year_end IS NULL OR year_end BETWEEN year AND 9999)
);
CREATE INDEX IF NOT EXISTS material_publications_date ON material_publications(year, publication_date);
"""


def _upgrade_dates(connection: sqlite3.Connection) -> None:
    # A retry after the table swap but before the schema version was recorded must keep new rows.
    if any(row[1] == "checked_at" for row in connection.execute("PRAGMA table_info(material_publications)")):
        return
    # The queue triggers are installed again by library_access v5. Remove them before the
    # rename so SQLite cannot retarget their deletes to the temporary old table.
    connection.executescript(f"""
        BEGIN;
        DROP TRIGGER IF EXISTS publication_changed;
        DROP TRIGGER IF EXISTS publication_gone;
        DROP INDEX IF EXISTS material_publications_date;
        ALTER TABLE material_publications RENAME TO material_publications_v1;
        {_PUBLICATIONS}
        INSERT INTO material_publications
          (material_id,year,publication_date,month,precision,origin,evidence_url,updated_at,checked_at)
        SELECT material_id,year,publication_date,month,precision,origin,evidence_url,updated_at,
               CASE WHEN julianday(updated_at) IS NOT NULL THEN updated_at END
          FROM material_publications_v1;
        DROP TABLE material_publications_v1;
        COMMIT;
    """)


UPGRADES = {2: _upgrade_dates}

SQL = _PUBLICATIONS + """
CREATE TABLE IF NOT EXISTS freshness_link_checks (
    id TEXT PRIMARY KEY REFERENCES explore_jobs(id) ON DELETE CASCADE,
    scope_json TEXT NOT NULL CHECK(json_valid(scope_json))
);
CREATE TABLE IF NOT EXISTS freshness_link_observations (
    id TEXT PRIMARY KEY,
    check_id TEXT NOT NULL REFERENCES freshness_link_checks(id) ON DELETE CASCADE,
    material_id TEXT NOT NULL,
    url TEXT NOT NULL,
    outcome TEXT NOT NULL CHECK(outcome IN ('ok','suspected_gone','confirmed_gone','could_not_check')),
    reason TEXT,
    status_code INTEGER,
    checked_at TEXT NOT NULL,
    first_gone_at TEXT,
    confirm_after TEXT
);
CREATE INDEX IF NOT EXISTS freshness_links_material ON freshness_link_observations(material_id, checked_at);
"""
