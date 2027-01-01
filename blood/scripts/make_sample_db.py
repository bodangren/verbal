#!/usr/bin/env python3
"""Create a small Verbal sample project database (project.db)."""
import json
import sqlite3
import sys

SCHEMA = """
CREATE TABLE sources (
  id TEXT PRIMARY KEY,
  content_hash TEXT UNIQUE NOT NULL,
  path TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('copy', 'external')),
  size_bytes INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  duration_seconds REAL NOT NULL CHECK (duration_seconds > 0),
  has_video INTEGER NOT NULL CHECK (has_video IN (0, 1)),
  has_audio INTEGER NOT NULL CHECK (has_audio IN (0, 1)),
  origin TEXT NOT NULL DEFAULT 'recording' CHECK (origin IN ('recording', 'preview')),
  media_hash TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE project (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  active_source_id TEXT REFERENCES sources(id),
  single_row INTEGER NOT NULL DEFAULT 1 CHECK (single_row = 1) UNIQUE,
  language TEXT CHECK (language IN ('th', 'en', 'auto')),
  voice_id TEXT,
  voice_consent_at TEXT
);
CREATE TABLE transcripts (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id),
  version INTEGER NOT NULL CHECK (version >= 1),
  engine TEXT NOT NULL,
  language TEXT NOT NULL,
  words_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (source_id, version)
);
"""

WORDS = [
    {"id": "w01", "text": "Welcome", "start": 0.00, "end": 0.45},
    {"id": "w02", "text": "to", "start": 0.45, "end": 0.58},
    {"id": "w03", "text": "Verbal,", "start": 0.58, "end": 1.05},
    {"id": "w04", "text": "the", "start": 1.10, "end": 1.22},
    {"id": "w05", "text": "local-first", "start": 1.22, "end": 1.85},
    {"id": "w06", "text": "video", "start": 1.85, "end": 2.20},
    {"id": "w07", "text": "editor", "start": 2.20, "end": 2.75},
    {"id": "w08", "text": "that", "start": 2.90, "end": 3.02},
    {"id": "w09", "text": "cuts", "start": 3.02, "end": 3.35},
    {"id": "w10", "text": "by", "start": 3.35, "end": 3.45},
    {"id": "w11", "text": "transcript", "start": 3.45, "end": 4.10},
    {"id": "w12", "text": "words.", "start": 4.10, "end": 4.60},
]


def main() -> None:
    out = sys.argv[1] if len(sys.argv) > 1 else "sample/project.db"
    con = sqlite3.connect(out)
    con.executescript(SCHEMA)
    con.execute(
        "INSERT INTO sources(id, content_hash, path, mode, size_bytes, mtime_ms,"
        " duration_seconds, has_video, has_audio, created_at)"
        " VALUES('s1', 'hash1', 'sample/take-1.mp4', 'copy', 1024, 0, 12.5, 1, 1,"
        " '2027-01-01T09:00:00Z')",
    )
    con.execute(
        "INSERT INTO project(id, name, created_at, active_source_id, language)"
        " VALUES('p1', 'Welcome demo', '2027-01-01T09:00:00Z', 's1', 'en')",
    )
    con.execute(
        "INSERT INTO transcripts(id, source_id, version, engine, language, words_json,"
        " created_at) VALUES('t1', 's1', 1, 'whisper', 'en', ?, '2027-01-01T09:05:00Z')",
        (json.dumps(WORDS),),
    )
    con.commit()
    con.close()
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
