#!/usr/bin/env python3
"""Merge local DB into remote DB (additive-only).

Used at deploy time to safely combine results from concurrent workflow runs.
For each lecture row, fields only progress forward (null -> non-null).
"""

import os
import json
import sqlite3
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from src.data.departments import normalize_catalog_departments
from src.runtime.check_round import CHECK_META
from src.runtime.auto_check import FINISHED_TERMS_META, PAUSE_VARIABLE, PAUSE_SCANS_META, parse_auto_check_pauses
from src.data.schema import (
    LECTURES_MIGRATION_COLUMNS,
    PPT_PAGES_MIGRATION_COLUMNS,
    SCHEMA_SQL,
    backfill_summary_versions,
    migrate_summary_versions_table,
    migrate_processing_backoff,
)


def _ensure_schema(conn: sqlite3.Connection):
    """Create tables and migration columns if missing in remote DB."""
    conn.executescript(SCHEMA_SQL)
    normalize_catalog_departments(conn)
    existing_lectures = {r[1] for r in conn.execute("PRAGMA table_info(lectures)")}
    for col, typedef in LECTURES_MIGRATION_COLUMNS:
        if col not in existing_lectures:
            conn.execute(f"ALTER TABLE lectures ADD COLUMN {col} {typedef}")

    existing_ppt = {r[1] for r in conn.execute("PRAGMA table_info(ppt_pages)")}
    for col, typedef in PPT_PAGES_MIGRATION_COLUMNS:
        if col not in existing_ppt:
            conn.execute(f"ALTER TABLE ppt_pages ADD COLUMN {col} {typedef}")
    # Rebuild the versions table if it still uses the legacy per-model key,
    # then seed versionless lectures — both idempotent (src/data/schema.py).
    migrate_summary_versions_table(conn, "main")
    backfill_summary_versions(conn, "main")
    migrate_processing_backoff(conn, "main")


def _migrate_attached(conn: sqlite3.Connection, schema: str):
    """Bring an ATTACHed database up to the current column set.

    The merge below SELECTs migration columns (e.g. ``dhash``) from the
    local side; a local DB written by an older code version would make
    those statements crash with "no such column".  ALTER TABLE works on
    attached schemas, so pad the missing columns with NULLs first.
    """
    normalize_catalog_departments(conn, schema)
    for table, cols in (
        ("lectures", LECTURES_MIGRATION_COLUMNS),
        ("ppt_pages", PPT_PAGES_MIGRATION_COLUMNS),
    ):
        existing = {
            r[1] for r in conn.execute(f"PRAGMA {schema}.table_info({table})")
        }
        if not existing:
            continue  # table absent entirely; nothing to pad
        for col, typedef in cols:
            if col not in existing:
                conn.execute(
                    f"ALTER TABLE {schema}.{table} ADD COLUMN {col} {typedef}"
                )
    # ATTACHed databases can be written to during a merge.  Creating the
    # versions table here lets a newly deployed workflow safely merge a
    # database produced by an older workflow too.
    conn.execute(
        f"""CREATE TABLE IF NOT EXISTS {schema}.summary_versions (
                sub_id TEXT NOT NULL,
                model TEXT NOT NULL,
                summary TEXT NOT NULL,
                generated_at TEXT NOT NULL,
                PRIMARY KEY (sub_id, model, generated_at)
            )"""
    )
    # A pre-existing table may still use the legacy per-model key — rebuild
    # it so the union merge below keeps every rerun from both sides.
    migrate_summary_versions_table(conn, schema)
    backfill_summary_versions(conn, schema)
    migrate_processing_backoff(conn, schema)


def merge(local_path: str, remote_path: str):
    """Merge local changes into remote DB.  Only adds/progresses, never deletes."""
    conn = sqlite3.connect(remote_path)
    _ensure_schema(conn)
    conn.execute("ATTACH DATABASE ? AS local", (local_path,))
    _migrate_attached(conn, "local")

    try:
        with conn:
            has_meta = conn.execute("SELECT 1 FROM local.sqlite_master WHERE type='table' AND name='meta'").fetchone()
            # Only the owning serialized check may transfer progress. Interim
            # checkpoints never authorize a continuation (resume=false).
            if has_meta and os.environ.get("PUBLISH_CHECK_ROUND"):
                row = conn.execute("SELECT value FROM local.meta WHERE key=?", (CHECK_META,)).fetchone()
                if row:
                    state = json.loads(row[0])
                    if (state["run_id"] == os.environ["GITHUB_RUN_ID"]
                            and str(state["round"]) == os.environ["PUBLISH_CHECK_ROUND"]):
                        conn.execute("INSERT OR REPLACE INTO main.meta VALUES (?, ?)", (CHECK_META, row[0]))
            # Keep final term discoveries through progress checkpoints and
            # concurrent manual runs. Live note completeness still decides.
            if has_meta:
                local_row = conn.execute("SELECT value FROM local.meta WHERE key=?", (FINISHED_TERMS_META,)).fetchone()
                remote_row = conn.execute("SELECT value FROM main.meta WHERE key=?", (FINISHED_TERMS_META,)).fetchone()
                finished = parse_auto_check_pauses(remote_row[0] if remote_row else None)
                for cid, end in parse_auto_check_pauses(local_row[0] if local_row else None).items():
                    finished[cid] = max(end, finished.get(cid, end))
                if finished:
                    conn.execute("INSERT OR REPLACE INTO main.meta VALUES (?, ?)", (FINISHED_TERMS_META, json.dumps(finished)))
            # Final pause discoveries must survive every encrypted checkpoint.
            if PAUSE_VARIABLE in os.environ and has_meta:
                expected = parse_auto_check_pauses(os.environ[PAUSE_VARIABLE])
                local_row = conn.execute("SELECT value FROM local.meta WHERE key=?", (PAUSE_SCANS_META,)).fetchone()
                remote_row = conn.execute("SELECT value FROM main.meta WHERE key=?", (PAUSE_SCANS_META,)).fetchone()
                scans = parse_auto_check_pauses(remote_row[0] if remote_row else None)
                local_scans = parse_auto_check_pauses(local_row[0] if local_row else None)
                # Union successful discoveries from concurrent daily runs.
                # Manual runs never rewind a newer daily pause checkpoint.
                scans.update({cid: token for cid, token in local_scans.items() if expected.get(cid) == token})
                scans = {cid: token for cid, token in scans.items() if cid in expected}
                conn.execute("INSERT OR REPLACE INTO main.meta VALUES (?, ?)", (PAUSE_SCANS_META, json.dumps(scans)))
            # 1) Courses: upsert
            conn.execute("""
                INSERT OR REPLACE INTO main.courses (course_id, title, teacher)
                SELECT course_id, title, teacher FROM local.courses
            """)

            # 2) Lectures: insert rows that only exist in local
            conn.execute("""
                INSERT OR IGNORE INTO main.lectures
                    (sub_id, course_id, sub_title, date, transcript, summary,
                     processed_at, emailed_at, error_msg, error_count, error_stage,
                     summary_model, ai_title, retry_after, recording_duration,
                     recording_duration_source, transcript_source, ppt_warning)
                SELECT sub_id, course_id, sub_title, date, transcript, summary,
                       processed_at, emailed_at, error_msg, error_count, error_stage,
                       summary_model, ai_title, CASE
                           WHEN processed_at IS NOT NULL OR error_stage IN ('no_video','video','video_access','process_timeout') THEN NULL
                           ELSE retry_after END, recording_duration,
                       recording_duration_source, transcript_source, ppt_warning
                FROM local.lectures
            """)

            # 3) Lectures: merge existing rows (progress forward only)
            #    - Progress fields: COALESCE(local, remote) — prefer non-null
            #    - Error fields: clear if processed, otherwise keep the most info
            conn.execute("""
                UPDATE main.lectures SET
                    transcript    = COALESCE(l.transcript,    main.lectures.transcript),
                    transcript_source = CASE WHEN l.transcript IS NOT NULL
                        THEN l.transcript_source ELSE main.lectures.transcript_source END,
                    recording_duration = CASE WHEN l.recording_duration IS NOT NULL
                        THEN l.recording_duration ELSE main.lectures.recording_duration END,
                    recording_duration_source = CASE WHEN l.recording_duration IS NOT NULL
                        THEN l.recording_duration_source ELSE main.lectures.recording_duration_source END,
                    ppt_warning = CASE WHEN COALESCE(julianday(l.processed_at), 0) >= COALESCE(julianday(main.lectures.processed_at), 0)
                        THEN l.ppt_warning ELSE main.lectures.ppt_warning END,
                    summary = CASE WHEN COALESCE(julianday(l.processed_at), 0) >= COALESCE(julianday(main.lectures.processed_at), 0)
                        THEN COALESCE(l.summary, main.lectures.summary) ELSE COALESCE(main.lectures.summary, l.summary) END,
                    summary_model = CASE WHEN COALESCE(julianday(l.processed_at), 0) >= COALESCE(julianday(main.lectures.processed_at), 0)
                        THEN COALESCE(l.summary_model, main.lectures.summary_model) ELSE COALESCE(main.lectures.summary_model, l.summary_model) END,
                    ai_title = CASE WHEN COALESCE(julianday(l.processed_at), 0) >= COALESCE(julianday(main.lectures.processed_at), 0)
                        THEN COALESCE(l.ai_title, main.lectures.ai_title) ELSE COALESCE(main.lectures.ai_title, l.ai_title) END,
                    processed_at = CASE WHEN COALESCE(julianday(l.processed_at), 0) >= COALESCE(julianday(main.lectures.processed_at), 0)
                        THEN COALESCE(NULLIF(l.processed_at, ''), NULLIF(main.lectures.processed_at, ''))
                        ELSE COALESCE(NULLIF(main.lectures.processed_at, ''), NULLIF(l.processed_at, '')) END,
                    emailed_at    = COALESCE(l.emailed_at,    main.lectures.emailed_at),
                    retry_after = CASE
                        WHEN COALESCE(l.processed_at, main.lectures.processed_at) IS NOT NULL
                            OR COALESCE(l.error_stage, main.lectures.error_stage) IN ('no_video','video','video_access','process_timeout') THEN NULL
                        WHEN l.error_stage IS NOT NULL AND l.error_stage IS NOT main.lectures.error_stage
                            THEN l.retry_after
                        ELSE NULLIF(MAX(COALESCE(l.retry_after, 0), COALESCE(main.lectures.retry_after, 0)), 0)
                    END,
                    error_msg = CASE
                        WHEN COALESCE(l.processed_at, main.lectures.processed_at) IS NOT NULL
                        THEN NULL
                        ELSE COALESCE(l.error_msg, main.lectures.error_msg)
                    END,
                    error_count = CASE
                        WHEN COALESCE(l.processed_at, main.lectures.processed_at) IS NOT NULL
                        THEN 0
                        WHEN l.error_stage IS NOT NULL AND l.error_stage IS NOT main.lectures.error_stage
                        THEN COALESCE(l.error_count, 0)
                        ELSE MAX(COALESCE(l.error_count, 0), COALESCE(main.lectures.error_count, 0))
                    END,
                    error_stage = CASE
                        WHEN COALESCE(l.processed_at, main.lectures.processed_at) IS NOT NULL
                        THEN NULL
                        ELSE COALESCE(l.error_stage, main.lectures.error_stage)
                    END
                FROM local.lectures l
                WHERE main.lectures.sub_id = l.sub_id
            """)

            # Versions are append-only rows keyed by (sub_id, model,
            # generated_at).  Union both sides so concurrent reruns — even
            # with the same model — all survive the deploy-time merge
            # instead of one silently overwriting the other.
            conn.execute("""
                INSERT OR IGNORE INTO main.summary_versions
                    (sub_id, model, summary, generated_at)
                SELECT sub_id, model, summary, generated_at
                FROM local.summary_versions
            """)

            # 4) PPT pages: insert local-only rows.  Existing rows are left
            # untouched — as-is by design: a pre-existing bug left many rows
            # stuck at 'pending' that are really invalid/dedup results, and
            # "progressing" them here would resurrect that garbage.  If a
            # row is already in the remote DB, whatever wrote it owns it.
            conn.execute("""
                INSERT OR IGNORE INTO main.ppt_pages
                    (sub_id, page_num, created_sec, pptimgurl, text, ocr_status, ocr_at, dhash)
                SELECT sub_id, page_num, created_sec, pptimgurl, text, ocr_status, ocr_at, dhash
                FROM local.ppt_pages
            """)

            # 6) all_courses (catalog): upsert local rows into remote.  We take
            #    the side with the newer ``last_seen_at`` so a stale local crawl
            #    can't overwrite a fresher remote one.  We deliberately don't
            #    delete from remote — local's upsert_all_courses_for_term may
            #    have hard-deleted dropped courses for the term it crawled, but
            #    we can't tell here which terms were "intentionally crawled"
            #    vs. "stale snapshot".  Frontend filters on last_seen_at for
            #    freshness instead.
            #
            #    Guarded: workflows running against a pre-catalog local DB will
            #    lack the table entirely; in that case there's nothing to merge.
            has_all_courses = conn.execute(
                "SELECT 1 FROM local.sqlite_master "
                "WHERE type='table' AND name='all_courses'"
            ).fetchone()
            if has_all_courses:
                conn.execute("""
                    INSERT INTO main.all_courses
                        (course_id, term, title, teacher, dept, last_seen_at)
                    SELECT course_id, term, title, teacher, dept, last_seen_at
                    FROM local.all_courses
                    WHERE true
                    ON CONFLICT(course_id, term) DO UPDATE SET
                        title       = excluded.title,
                        teacher     = excluded.teacher,
                        dept        = excluded.dept,
                        last_seen_at = excluded.last_seen_at
                    WHERE excluded.last_seen_at > all_courses.last_seen_at
                """)

    finally:
        # Persist COURSE_IDS from the CI secret into the meta table so
        # the frontend can read the current subscription list from the
        # metadata shard without relying on localStorage alone.
        course_ids_env = os.environ.get("COURSE_IDS", "")
        if course_ids_env:
            conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) "
                "VALUES ('course_ids', ?)", (course_ids_env,),
            )
            conn.commit()

        try:
            conn.execute("DETACH DATABASE local")
        except sqlite3.Error:
            pass
        conn.close()


if __name__ == "__main__":
    if len(sys.argv) != 3:
        print(f"Usage: {sys.argv[0]} LOCAL_DB REMOTE_DB")
        print("Merges LOCAL_DB into REMOTE_DB (additive-only).")
        sys.exit(1)
    merge(sys.argv[1], sys.argv[2])
    print("Merge complete.")
