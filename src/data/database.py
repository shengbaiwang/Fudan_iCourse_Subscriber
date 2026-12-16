"""SQLite storage for tracking courses and lectures."""

import os
import sqlite3
import threading
import time
from datetime import datetime, timezone

from src.runtime import config
from src.data.departments import normalize_catalog_departments, normalize_department
from src.data.schema import (
    LECTURES_MIGRATION_COLUMNS,
    PPT_PAGES_MIGRATION_COLUMNS,
    SCHEMA_SQL,
    backfill_summary_versions,
    migrate_summary_versions_table,
    migrate_processing_backoff,
)


class Database:
    """SQLite database for course and lecture tracking.

    Thread safety: ``check_same_thread=False`` lets OCR worker threads share
    one connection.  The plain sqlite3 wrapper is *not* internally
    thread-safe at the cursor level, and since the PPT prefetch path runs
    OCR (and now stage-1/2 registration) in background threads *while* the
    main thread keeps writing lecture rows, every method that touches
    ``self.conn`` — reads included — takes ``self._lock`` (an RLock).  The
    per-call cost is negligible next to the SQL itself.
    """

    def __init__(self, db_path: str | None = None):
        self.db_path = db_path or config.DB_PATH
        os.makedirs(os.path.dirname(self.db_path) or ".", exist_ok=True)
        self.conn = sqlite3.connect(self.db_path, check_same_thread=False)
        # WAL gets readers (the frontend's read-only export step, or the
        # status badge in long runs) off the writer's lock chain, so the
        # nightly run's many small writes don't block ad-hoc reads.  Pair
        # with NORMAL sync for ~3-4x write throughput vs FULL — safe enough
        # given the workflow re-encrypts + uploads after the run completes.
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA synchronous=NORMAL")
        self.conn.row_factory = sqlite3.Row
        self._lock = threading.RLock()
        self._init_tables()

    def _init_tables(self):
        with self._lock, self.conn:
            self.conn.executescript(SCHEMA_SQL)
            normalize_catalog_departments(self.conn)

            existing_lectures = {
                row[1]
                for row in self.conn.execute("PRAGMA table_info(lectures)").fetchall()
            }
            for col, typedef in LECTURES_MIGRATION_COLUMNS:
                if col not in existing_lectures:
                    self.conn.execute(
                        f"ALTER TABLE lectures ADD COLUMN {col} {typedef}"
                    )

            # Upgrade existing notes into the version library on first
            # startup after the feature is introduced, and rebuild the
            # table when it still uses the legacy per-model primary key.
            # Both helpers are idempotent (see src/data/schema.py).
            migrate_summary_versions_table(self.conn)
            backfill_summary_versions(self.conn)

            # Release the old duration gate's cooldown once, so existing
            # readable official transcripts get a chance on the next run.
            migration = "official_transcript_independent_v1"
            if not self.conn.execute("SELECT 1 FROM meta WHERE key=?", (migration,)).fetchone():
                self.conn.execute(
                    "UPDATE lectures SET retry_after=NULL, error_count=0 "
                    "WHERE processed_at IS NULL AND error_stage IN ('video_access','video','no_video') "
                    "AND error_msg LIKE '%缺少带明确单位的独立录制时长%'")
                self.conn.execute("INSERT INTO meta (key,value) VALUES (?,?)", (migration, "1"))

            # Official text is now used directly. Reset errors from the removed
            # text/timing gate once.
            migration = "official_transcript_direct_v1"
            if not self.conn.execute("SELECT 1 FROM meta WHERE key=?", (migration,)).fetchone():
                self.conn.execute(
                    "UPDATE lectures SET retry_after=NULL, error_count=0 "
                    "WHERE processed_at IS NULL AND error_stage IN ('video_access','video','no_video') "
                    "AND (error_msg LIKE '%官方转录时间戳%' "
                    "OR error_msg LIKE '%官方转录文字不足%' "
                    "OR error_msg LIKE '%官方转录缺少课程%' "
                    "OR error_msg LIKE '%官方转录中间存在%')")
                self.conn.execute("INSERT INTO meta (key,value) VALUES (?,?)", (migration, "1"))

            # Release legacy cooldowns/permanent exclusions once. New retry
            # times must survive reopening the DB and progress checkpoints.
            migrate_processing_backoff(self.conn)

            existing_ppt = {
                row[1]
                for row in self.conn.execute(
                    "PRAGMA table_info(ppt_pages)"
                ).fetchall()
            }
            for col, typedef in PPT_PAGES_MIGRATION_COLUMNS:
                if col not in existing_ppt:
                    self.conn.execute(
                        f"ALTER TABLE ppt_pages ADD COLUMN {col} {typedef}"
                    )

    def write_meta(self, key: str, value: str):
        """Persist a key-value pair (e.g. COURSE_IDS from CI secret)."""
        with self._lock, self.conn:
            self.conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
                (key, value),
            )

    def read_meta(self, key: str) -> str | None:
        with self._lock:
            row = self.conn.execute(
                "SELECT value FROM meta WHERE key = ?", (key,),
            ).fetchone()
        return row["value"] if row else None

    def auto_check_status(self, pauses=None, *, today=None, course_id=None) -> dict[str, dict]:
        from src.runtime.auto_check import load_auto_check_status
        with self._lock:
            return load_auto_check_status(self.conn, pauses, today=today, course_id=course_id)

    def upsert_course(self, course_id: str, title: str, teacher: str):
        with self._lock, self.conn:
            self.conn.execute(
                """INSERT INTO courses (course_id, title, teacher)
                   VALUES (?, ?, ?)
                   ON CONFLICT(course_id) DO UPDATE SET
                       title=excluded.title, teacher=excluded.teacher""",
                (course_id, title, teacher),
            )

    def upsert_all_courses_for_term(self, term: str,
                                    rows: list[dict]) -> tuple[int, int]:
        """Replace the catalog of courses for ``term``.

        Each row in ``rows`` must have at minimum ``course_id``; ``title``,
        ``teacher``, ``dept`` are optional.  Rows with course_ids missing
        from the new list are DELETE-d for this term (so dropped courses
        disappear from the frontend picker).

        Returns ``(deleted, upserted)``.

        We delete-then-upsert under one transaction so the term's catalog
        is never half-empty during a concurrent frontend export.
        """
        now = datetime.now(timezone.utc).isoformat()
        keep_ids = {str(r["course_id"]) for r in rows if r.get("course_id")}
        with self._lock, self.conn:
            if keep_ids:
                placeholders = ",".join("?" * len(keep_ids))
                cur = self.conn.execute(
                    f"""DELETE FROM all_courses
                        WHERE term = ?
                          AND course_id NOT IN ({placeholders})""",
                    [term, *keep_ids],
                )
            else:
                cur = self.conn.execute(
                    "DELETE FROM all_courses WHERE term = ?", (term,),
                )
            deleted = cur.rowcount or 0
            upserted = 0
            for r in rows:
                cid = r.get("course_id")
                if not cid:
                    continue
                self.conn.execute(
                    """INSERT INTO all_courses
                          (course_id, term, title, teacher, dept, last_seen_at)
                       VALUES (?, ?, ?, ?, ?, ?)
                       ON CONFLICT(course_id, term) DO UPDATE SET
                          title=excluded.title,
                          teacher=excluded.teacher,
                          dept=excluded.dept,
                          last_seen_at=excluded.last_seen_at""",
                    (str(cid), term,
                     r.get("title"), r.get("teacher"), normalize_department(r.get("dept")), now),
                )
                upserted += 1
        return deleted, upserted

    def list_all_courses(self, term: str | None = None) -> list[dict]:
        """Return the full course catalog, optionally scoped to a term.

        Ordered by term DESC, then title — newest semester first so the
        frontend picker shows current-term courses on top.
        """
        if term is None:
            with self._lock:
                rows = self.conn.execute(
                    "SELECT * FROM all_courses ORDER BY term DESC, title"
                ).fetchall()
        else:
            with self._lock:
                rows = self.conn.execute(
                    "SELECT * FROM all_courses WHERE term = ? ORDER BY title",
                    (term,),
                ).fetchall()
        return [dict(r) for r in rows]

    def has_all_courses(self) -> bool:
        """True if the catalog has any rows — cheap existence probe.

        Used by the nightly run to decide whether to skip the catalog
        crawl on non-5th/25th days.  ``SELECT 1 ... LIMIT 1`` runs in
        microseconds even with 20k rows; the previous ``bool(list_all_courses())``
        materialised the whole catalog into Python just to call ``bool`` on it.
        """
        with self._lock:
            return self.conn.execute(
                "SELECT 1 FROM all_courses LIMIT 1"
            ).fetchone() is not None

    def insert_lecture(
        self, sub_id: str, course_id: str, sub_title: str, date: str
    ) -> bool:
        """Insert a new lecture. Returns True if inserted, False if already exists."""
        try:
            with self._lock, self.conn:
                self.conn.execute(
                    """INSERT INTO lectures (sub_id, course_id, sub_title, date)
                       VALUES (?, ?, ?, ?)""",
                    (sub_id, course_id, sub_title, date),
                )
            return True
        except sqlite3.IntegrityError:
            return False

    def get_processed_sub_ids(self, course_id: str) -> set[str]:
        """Return sub_ids that have been fully processed."""
        with self._lock:
            rows = self.conn.execute(
                "SELECT sub_id FROM lectures WHERE course_id = ? AND processed_at IS NOT NULL",
                (course_id,),
            ).fetchall()
        return {row["sub_id"] for row in rows}

    def get_course(self, course_id: str) -> dict | None:
        with self._lock:
            row = self.conn.execute(
                "SELECT * FROM courses WHERE course_id = ?", (course_id,),
            ).fetchone()
        return dict(row) if row else None

    def get_deferred_sub_ids(self, course_id: str) -> set[str]:
        """Temporarily delayed failures; no lecture is permanently excluded."""
        with self._lock:
            rows = self.conn.execute(
                "SELECT sub_id FROM lectures WHERE course_id = ? "
                "AND processed_at IS NULL AND retry_after > ? "
                "AND COALESCE(error_stage, '') NOT IN ('no_video', 'video', 'video_access', 'process_timeout')",
                (course_id, int(time.time())),
            ).fetchall()
        return {row["sub_id"] for row in rows}

    def get_material_waits(self) -> set[str]:
        """Identify repeated probes without loading the transcripts into memory."""
        with self._lock:
            rows = self.conn.execute(
                "SELECT sub_id FROM lectures WHERE processed_at IS NULL "
                "AND error_stage IN ('no_video', 'video_access', 'video', 'process_timeout')"
            )
            return {row["sub_id"] for row in rows}

    def get_exhausted_sub_ids(self, course_id: str, max_errors: int = 3) -> set[str]:
        """Compatibility alias for callers using the former permanent gate."""
        return self.get_deferred_sub_ids(course_id)

    def get_unprocessed_lectures(self, course_id: str | None = None,
                                  max_errors: int = 3, *, force: bool = False) -> list[dict]:
        """Return due work, or all unfinished lectures for a manual recovery.

        ``max_errors`` is ignored for compatibility. Material availability is
        still checked on every discovery; other failures use a timed backoff.
        """
        query = "SELECT * FROM lectures WHERE processed_at IS NULL"
        params: tuple = ()
        if not force:
            query += (" AND (retry_after IS NULL OR retry_after <= ?"
                      " OR error_stage IN ('no_video','video','video_access','process_timeout'))")
            params = (int(time.time()),)
        if course_id:
            query += " AND course_id = ?"
            params += (course_id,)
        with self._lock:
            rows = self.conn.execute(query, params).fetchall()
        return [dict(row) for row in rows]

    def update_transcript(self, sub_id: str, transcript: str, source: str = "asr"):
        with self._lock, self.conn:
            self.conn.execute(
                "UPDATE lectures SET transcript = ?, transcript_source = ? WHERE sub_id = ?",
                (transcript, source, sub_id),
            )

    def update_recording_duration(self, sub_id: str, seconds: float, source: str):
        from src.api.materials import _seconds
        duration = _seconds(seconds, "s")
        if not duration or not isinstance(source, str) or not source.strip():
            return
        with self._lock, self.conn:
            self.conn.execute(
                "UPDATE lectures SET recording_duration = ?, recording_duration_source = ? WHERE sub_id = ?",
                (duration, source, sub_id),
            )

    def update_ppt_warning(self, sub_id: str, warning: str | None):
        """Optional slides must not share the blocking transcript error slot."""
        with self._lock, self.conn:
            self.conn.execute("UPDATE lectures SET ppt_warning = ? WHERE sub_id = ?", (warning, sub_id))

    def get_ppt_failure_count(self, sub_id: str) -> int:
        with self._lock:
            return self.conn.execute(
                "SELECT COUNT(*) FROM ppt_pages WHERE sub_id = ? AND ocr_status IN ('pending', 'failed')",
                (sub_id,),
            ).fetchone()[0]

    def mark_processed(self, sub_id: str):
        with self._lock, self.conn:
            self.conn.execute(
                "UPDATE lectures SET processed_at = ? WHERE sub_id = ?",
                (datetime.now(timezone.utc).isoformat(), sub_id),
            )

    def update_error(self, sub_id: str, stage: str, error_msg: str):
        """Record a processing error for a lecture."""
        with self._lock, self.conn:
            row = self.conn.execute(
                "SELECT error_count, error_stage FROM lectures WHERE sub_id = ?", (sub_id,),
            ).fetchone()
            attempts = (row[0] or 0) + 1 if row and row[1] == stage else 1
            # 5 minutes, 10 minutes, ... up to one day. Cap the exponent too
            # so old counters cannot produce huge intermediate integers.
            delay = min(86400, 300 * 2 ** min(attempts - 1, 9))
            retry_after = None if stage in {"no_video", "video", "video_access", "process_timeout"} else int(time.time()) + delay
            self.conn.execute(
                """UPDATE lectures
                   SET error_stage = ?, error_msg = ?,
                       error_count = ?,
                       retry_after = ?
                   WHERE sub_id = ?""",
                (stage, error_msg, attempts, retry_after, sub_id),
            )

    def clear_error(self, sub_id: str):
        """Clear error state after successful processing."""
        with self._lock, self.conn:
            self.conn.execute(
                """UPDATE lectures
                   SET error_stage = NULL, error_msg = NULL, error_count = 0,
                       retry_after = NULL
                   WHERE sub_id = ?""",
                (sub_id,),
            )

    def update_ppt_page(self, sub_id: str, page_num: int,
                        text: str | None, status: str):
        """Mark a page's OCR result.

        ``status`` is free-form (no CHECK constraint); the pipeline uses
        'done' | 'failed' | 'dedup_dropped' | 'invalid'. ``get_done_ppt_pages``
        only surfaces 'done', so dropped/invalid pages naturally vanish from
        the prompt.

        Thread-safe: the OCR pool workers all hit this method, so the write
        is serialised on ``self._lock``.
        """
        with self._lock, self.conn:
            self.conn.execute(
                """UPDATE ppt_pages
                   SET text = ?, ocr_status = ?, ocr_at = ?
                   WHERE sub_id = ? AND page_num = ?""",
                (text, status, datetime.now(timezone.utc).isoformat(), sub_id, page_num),
            )

    def update_ppt_page_dhash(self, sub_id: str, page_num: int,
                              dhash: str | None):
        """Record the perceptual hash of a page; status is left untouched.

        Called between download and OCR so the dedup pass has dhashes for
        every successfully-downloaded page in one place. ``dhash`` may be
        None when image decode fails (treated as 'no dedup signal').

        Locked even though only the main thread normally writes here, so
        a future caller from another thread doesn't silently race.
        """
        with self._lock, self.conn:
            self.conn.execute(
                "UPDATE ppt_pages SET dhash = ? WHERE sub_id = ? AND page_num = ?",
                (dhash, sub_id, page_num),
            )

    def insert_ppt_pages_pending(self, sub_id: str, items: list[dict]) -> int:
        """Bulk-insert PPT page rows with status='pending'.

        items: list of {page_num, created_sec, pptimgurl}.
        Existing rows are left untouched (INSERT OR IGNORE), so this is safe
        to call repeatedly across reruns and across concurrent workers.
        Returns number of newly inserted rows.
        """
        if not items:
            return 0
        with self._lock, self.conn:
            cur = self.conn.executemany(
                """INSERT OR IGNORE INTO ppt_pages
                       (sub_id, page_num, created_sec, pptimgurl, ocr_status)
                   VALUES (?, ?, ?, ?, 'pending')""",
                [
                    (sub_id, int(it["page_num"]), int(it["created_sec"]),
                     it.get("pptimgurl"))
                    for it in items
                ],
            )
            return cur.rowcount or 0

    def get_pending_ppt_pages(self, sub_id: str) -> list[dict]:
        """Pages still awaiting OCR. Workers claim via update_ppt_page."""
        with self._lock:
            rows = self.conn.execute(
                """SELECT page_num, created_sec, pptimgurl, dhash
                   FROM ppt_pages
                   WHERE sub_id = ? AND ocr_status = 'pending'
                   ORDER BY created_sec""",
                (sub_id,),
            ).fetchall()
        return [dict(r) for r in rows]

    def get_done_ppt_pages(self, sub_id: str) -> list[dict]:
        """Successfully-OCR'd pages, sorted by time. Used by the bucketer."""
        with self._lock:
            rows = self.conn.execute(
                """SELECT page_num, created_sec, text
                   FROM ppt_pages
                   WHERE sub_id = ? AND ocr_status = 'done'
                     AND text IS NOT NULL AND text != ''
                   ORDER BY created_sec""",
                (sub_id,),
            ).fetchall()
        return [dict(r) for r in rows]

    def count_pending_ppt_pages(self, sub_id: str) -> int:
        with self._lock:
            return self.conn.execute(
                "SELECT COUNT(*) FROM ppt_pages "
                "WHERE sub_id = ? AND ocr_status = 'pending'",
                (sub_id,),
            ).fetchone()[0]

    def count_total_ppt_pages(self, sub_id: str) -> int:
        with self._lock:
            return self.conn.execute(
                "SELECT COUNT(*) FROM ppt_pages WHERE sub_id = ?",
                (sub_id,),
            ).fetchone()[0]

    def get_max_ppt_created_sec(self, sub_id: str) -> int:
        """Timestamp (sec offset) of the lecture's last PPT screenshot.

        Screenshots are taken every 20-30 s throughout the recording, so
        this is a cheap lower bound on the lecture duration — used to
        detect tail-truncated official transcripts.  Returns 0 when the
        lecture has no registered pages.
        """
        with self._lock:
            row = self.conn.execute(
                "SELECT MAX(created_sec) FROM ppt_pages WHERE sub_id = ?",
                (sub_id,),
            ).fetchone()
        return int(row[0]) if row and row[0] is not None else 0

    def update_summary(self, sub_id: str, summary: str, model: str):
        """Save the active summary and append the run as a new version.

        Every rerun — including with the same model — becomes its own
        ``summary_versions`` row (keyed by ``generated_at``), so previous
        versions are never overwritten.  ``lectures.summary`` always holds
        the latest output for reading and export.
        """
        generated_at = datetime.now(timezone.utc).isoformat()
        with self._lock, self.conn:
            self.conn.execute(
                """UPDATE lectures
                   SET summary = ?, summary_model = ?
                   WHERE sub_id = ?""",
                (summary, model, sub_id),
            )
            self.conn.execute(
                """INSERT OR REPLACE INTO summary_versions
                       (sub_id, model, summary, generated_at)
                   VALUES (?, ?, ?, ?)""",
                (sub_id, model or "unknown", summary, generated_at),
            )

    def update_ai_title(self, sub_id: str, title: str):
        """Store the AI-generated note title for a lecture.

        Empty titles are ignored, so a failed generation never wipes a
        previously saved one.
        """
        clean = (title or "").strip()
        if not clean:
            return
        with self._lock, self.conn:
            self.conn.execute(
                "UPDATE lectures SET ai_title = ? WHERE sub_id = ?",
                (clean, sub_id),
            )

    def get_lecture(self, sub_id: str) -> dict | None:
        """Get a single lecture row by sub_id."""
        with self._lock:
            row = self.conn.execute(
                "SELECT * FROM lectures WHERE sub_id = ?", (sub_id,)
            ).fetchone()
        return dict(row) if row else None

    def sync_dates_from_sub(self) -> int:
        """Fix date rows where the stored value is wrong or badly formatted.

        sub_title format is "2026-03-05第6-8节"; the embedded date is the
        real class date.  Also corrects zero-padding so that SQLite ORDER BY
        date works correctly (e.g. "2026-3-2" → "2026-03-02").
        Returns number of rows corrected.
        """
        with self._lock, self.conn:
            cur = self.conn.execute(r"""
                UPDATE lectures
                SET date = substr(sub_title, 1, 10)
                WHERE sub_title GLOB '????-??-??*'
                  AND date != substr(sub_title, 1, 10)
            """)
            return cur.rowcount or 0
