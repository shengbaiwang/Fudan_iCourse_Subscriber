from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import tempfile
import threading
from contextlib import closing
from pathlib import Path
from typing import Any, Callable

from src.data.crypto_box import decrypt, decrypt_stream, derive_new_password, encrypt, encrypt_stream, is_json_obj, is_sqlite
from src.data.departments import normalize_department
from src.data.terms import normalize_term, term_sort_key
from src.data.sharder import reassemble_database
from src.runtime.check_round import CHECK_META

from .github_client import DataManifest, GitHubClient
from .state import RuntimeCredentials, default_cache_dir, default_config_dir


class DatabaseNotReady(RuntimeError):
    pass


_HEADING_PATTERN = re.compile(r"^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$", re.MULTILINE)


def _strip_markdown(value: str) -> str:
    """Reduce one markdown fragment to plain readable text for a note name."""
    text = re.sub(r"\$\$[\s\S]*?\$\$", " ", value)      # display math
    text = re.sub(r"\\\[[\s\S]*?\\\]", " ", text)       # display math \[...\]
    text = re.sub(r"\$[^$\n]+\$", " ", text)            # inline math
    text = re.sub(r"\\\([\s\S]*?\\\)", " ", text)       # inline math \(...\)
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", text)   # images
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)  # links keep label
    text = re.sub(r"<[^>]+>", " ", text)                # html tags
    text = re.sub(r"(?m)^\s*\|?[\s:|-]*--[\s:|-]*$", " ", text)  # table delimiter rows
    text = re.sub(r"[*_`~#>|]", "", text)               # emphasis/code/quote marks
    return re.sub(r"\s+", " ", text).strip()


def auto_lecture_title(
    summary: str | None, sub_title: str | None, *, max_length: int = 40
) -> str:
    """Derive a readable note name from the summary.

    Prefers the first Markdown heading, then the first non-empty line; falls
    back to ``sub_title`` (the raw date/period label) when there is no usable
    text.  Local derivation only — no LLM involved.
    """
    fallback = str(sub_title or "").strip()
    text = str(summary or "")
    if text.strip():
        candidates: list[str] = []
        heading = _HEADING_PATTERN.search(text)
        if heading:
            candidates.append(heading.group(1))
        for line in text.splitlines():
            if line.strip():
                candidates.append(line)
                break
        for candidate in candidates:
            clean = _strip_markdown(candidate)
            if clean:
                if len(clean) > max_length:
                    from src.ai.title import balanced_title
                    clean = balanced_title(clean, max_length - 1).rstrip() + "…"
                return clean
    return fallback


def _center_snippet(text: object, terms: list[str], radius: int = 80) -> str:
    """Center a plain-text snippet on the first keyword occurrence.

    Whitespace is collapsed and Markdown syntax stripped *before* slicing so
    raw ``**``/``#``/table pipes from summaries never leak into the result
    list — and a slice boundary can never cut through a ``$$...$$`` formula,
    which would leave unbalanced math delimiters behind.  Falls back to the
    text head when no keyword is literally present (e.g. LIKE matched with
    different case folding than Python's lower()).
    """
    plain = _strip_markdown(str(text or ""))
    if not plain:
        return ""
    lower = plain.lower()
    hit, hit_term = -1, ""
    for term in terms:
        hit = lower.find(term.lower())
        if hit != -1:
            hit_term = term
            break
    if hit == -1:
        return plain[: 2 * radius] + ("…" if len(plain) > 2 * radius else "")
    start = max(0, hit - radius)
    end = min(len(plain), hit + len(hit_term) + radius)
    return (
        ("…" if start > 0 else "")
        + plain[start:end]
        + ("…" if end < len(plain) else "")
    )


class DatabaseManager:
    """Maintain an encrypted local library with a process-private SQLite copy.

    The encrypted shard cache and an encrypted reassembled database persist
    between launches.  Plaintext SQLite is materialized only under a private
    temporary directory for the running process, then removed on close.
    """

    def __init__(self, cache_dir: Path | None = None):
        self.cache_dir = cache_dir or default_cache_dir()
        self.blob_dir = self.cache_dir / "encrypted-blobs"
        # macOS may clear Library/Caches.  The user-facing encrypted library
        # belongs under application support; custom/test cache directories
        # keep all artifacts together for easy isolation.
        self.library_dir = (
            (cache_dir / "library") if cache_dir is not None else default_config_dir() / "library"
        )
        self.persistent_db_path = self.library_dir / "icourse.db.enc"
        self.persistent_state_path = self.library_dir / "icourse.db-state.json"
        self.overlay_path = self.library_dir / "local-notes.db.enc"
        self.revision = 0
        self._temp_dir = Path(tempfile.mkdtemp(prefix="icourse-local-web-"))
        try:
            os.chmod(self._temp_dir, 0o700)
        except OSError:
            pass
        self.db_path = self._temp_dir / "icourse.db"
        self.commit_sha: str | None = None
        self._lock = threading.RLock()

    def close(self) -> None:
        shutil.rmtree(self._temp_dir, ignore_errors=True)

    def unlock_persistent(self, credentials: RuntimeCredentials, *,
                          progress: Callable[[int], None] | None = None) -> bool:
        """Restore the last encrypted local library for immediate browsing."""
        with self._lock:
            if not self.persistent_db_path.is_file():
                return False
            password = derive_new_password(credentials.stuid, credentials.uispsw)
            next_db = self._temp_dir / "icourse.restore.db"
            try:
                with self.persistent_db_path.open("rb") as source, next_db.open("w+b") as target:
                    os.fchmod(target.fileno(), 0o600)
                    total = max(1, os.fstat(source.fileno()).st_size)
                    report = (lambda n: progress(n * 100 // total)) if progress else None
                    digest = decrypt_stream(source, target, password=password, progress=report)
                    target.seek(0)
                    if not is_sqlite(target.read(16)):
                        raise ValueError("本地加密资料库无法解锁，请重新同步")
                next_db.replace(self.db_path)
            finally:
                next_db.unlink(missing_ok=True)
            # A retiring backend can replace both files while a new one is
            # decrypting the previous inode. Never label old bytes as current.
            # Older, unbound mirrors remain readable offline and refresh once.
            self.commit_sha = None
            try:
                state = json.loads(self.persistent_state_path.read_text("utf-8"))
                if isinstance(state, dict) and state.get("encrypted_sha256") == digest:
                    self.commit_sha = str(state.get("commit_sha") or "") or None
            except (OSError, ValueError):
                pass
            return True

    def _persist_encrypted(self, credentials: RuntimeCredentials, source: Path | None = None,
                           *, commit_sha: str | None = None) -> None:
        source = source or self.db_path
        if not source.is_file():
            raise DatabaseNotReady("没有可持久化的数据库")
        self.library_dir.mkdir(parents=True, exist_ok=True)
        password = derive_new_password(credentials.stuid, credentials.uispsw)
        with tempfile.NamedTemporaryFile(dir=self.library_dir, delete=False) as target:
            temporary = Path(target.name)
            try:
                with source.open("rb") as stream:
                    digest = encrypt_stream(stream, target, password=password)
                target.close()
                temporary.replace(self.persistent_db_path)
            finally:
                temporary.unlink(missing_ok=True)
        state = {"commit_sha": self.commit_sha if commit_sha is None else commit_sha,
                 "encrypted_sha256": digest}
        self._replace_bytes(self.persistent_state_path, (json.dumps(state) + "\n").encode())

    @staticmethod
    def _replace_bytes(path: Path, data: bytes) -> None:
        # Temporary names must be private to each app instance.
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as target:
            temporary = Path(target.name)
            try:
                target.write(data)
                target.close()
                temporary.replace(path)
            finally:
                temporary.unlink(missing_ok=True)

    def _cached_blob(self, client: GitHubClient, sha: str) -> tuple[Path, bool]:
        self.blob_dir.mkdir(parents=True, exist_ok=True)
        path = self.blob_dir / sha
        if path.is_file():
            return path, False
        data = client.blob(sha)
        self._replace_bytes(path, data)
        return path, True

    def accept_run_note(self, source: Path, sub_id: str, credentials: RuntimeCredentials) -> None:
        """Make a finished local note visible and durable before the next one."""
        from .note_merge import merge_note
        with self._lock:
            with closing(sqlite3.connect(source)) as incoming:
                row = incoming.execute(
                    "SELECT course_id FROM lectures WHERE sub_id=?", (sub_id,)
                ).fetchone()
            if row and any(cid == row[0] and (not sid or sid == sub_id)
                           for cid, sid in self._pending_deletions(self.db_path)):
                return
            overlay = self._temp_dir / "local-notes.db"
            password = derive_new_password(credentials.stuid, credentials.uispsw)
            if not overlay.is_file() and self.overlay_path.is_file():
                overlay.write_bytes(decrypt(self.overlay_path.read_bytes(), password))
            merge_note(source, overlay, sub_id, self._temp_dir)
            merge_note(source, self.db_path, sub_id, self._temp_dir)
            self.library_dir.mkdir(parents=True, exist_ok=True)
            temporary = self.overlay_path.with_suffix(".next")
            temporary.write_bytes(encrypt(overlay.read_bytes(), password))
            os.chmod(temporary, 0o600)
            temporary.replace(self.overlay_path)
            self._persist_encrypted(credentials)
            self.revision += 1

    def save_comparison(self, sub_id: str, body: str, title: str, model: str,
                        credentials: RuntimeCredentials) -> None:
        """Keep comparison versions in the existing encrypted local overlay."""
        from scripts.publish_progress import snapshot_database
        from src.data.database import Database
        with self._lock:
            if self.lecture(sub_id) is None:
                raise ValueError("原课次已删除，无法保存对比结果")
            source = self._temp_dir / "comparison.db"
            try:
                snapshot_database(self.db_path, source)
                incoming = Database(str(source))
                try:
                    incoming.update_summary(sub_id, body, model)
                    incoming.mark_processed(sub_id)
                    if title:
                        incoming.update_ai_title(sub_id, title)
                finally:
                    incoming.conn.close()
                self.accept_run_note(source, sub_id, credentials)
            finally:
                source.unlink(missing_ok=True)

    @staticmethod
    def _pending_deletions(path: Path) -> list[tuple[str, str]]:
        if not path.is_file():
            return []
        with closing(sqlite3.connect(path)) as conn:
            if not conn.execute("SELECT 1 FROM sqlite_master WHERE name='local_deletions'").fetchone():
                return []
            return conn.execute("SELECT course_id, sub_id FROM local_deletions").fetchall()

    @staticmethod
    def _delete_course_data(path: Path, selections: list[tuple[str, str]]) -> None:
        """Delete dependent rows by course as well as sub_id, including old schemas."""
        with closing(sqlite3.connect(path)) as conn, conn:
            tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            for course_id, sub_id in selections:
                params = (course_id, sub_id) if sub_id else (course_id,)
                where = "course_id=?" + (" AND sub_id=?" if sub_id else "")
                lecture_ids = [row[0] for row in conn.execute(f"SELECT sub_id FROM lectures WHERE {where}", params)]
                for table in ("ppt_pages", "summary_versions"):
                    if table in tables:
                        conn.execute(f"DELETE FROM {table} WHERE sub_id IN "
                                     f"(SELECT sub_id FROM lectures WHERE {where})", params)
                for sid in lecture_ids:
                    for stage in ("audio", "segments", "ocr"):
                        conn.execute("DELETE FROM meta WHERE key=?", (f"local:{sid}:{stage}",))
                conn.execute(f"DELETE FROM lectures WHERE {where}", params)
                # Explicit whole-course deletion also handles courses without lectures.
                if not sub_id or lecture_ids:
                    conn.execute("DELETE FROM courses WHERE course_id=? AND NOT EXISTS "
                                 "(SELECT 1 FROM lectures WHERE course_id=?)", (course_id, course_id))

    def delete_course_data(self, course_ids: list[str], sub_ids: list[str],
                           credentials: RuntimeCredentials) -> None:
        """Apply an accepted cloud deletion locally and keep stale syncs from undoing it."""
        from scripts.publish_progress import snapshot_database
        selections = ([(cid, sid) for cid in course_ids for sid in sub_ids]
                      if sub_ids else [(cid, "") for cid in course_ids])
        with self._lock:
            next_db = self._temp_dir / "icourse.delete.db"
            snapshot_database(self.db_path, next_db)
            self._delete_course_data(next_db, selections)
            with closing(sqlite3.connect(next_db)) as conn, conn:
                conn.execute("CREATE TABLE IF NOT EXISTS local_deletions "
                             "(course_id TEXT NOT NULL, sub_id TEXT NOT NULL, PRIMARY KEY(course_id,sub_id))")
                conn.executemany("INSERT OR IGNORE INTO local_deletions VALUES (?,?)", selections)
            password = derive_new_password(credentials.stuid, credentials.uispsw)
            if self.overlay_path.is_file():
                overlay = self._temp_dir / "local-notes.delete.db"
                overlay.write_bytes(decrypt(self.overlay_path.read_bytes(), password))
                self._delete_course_data(overlay, selections)
                temporary = self.overlay_path.with_suffix(".next")
                temporary.write_bytes(encrypt(overlay.read_bytes(), password))
                os.chmod(temporary, 0o600)
                temporary.replace(self.overlay_path)
                # accept_run_note must not reuse the pre-delete plaintext overlay.
                (self._temp_dir / "local-notes.db").unlink(missing_ok=True)
            self._persist_encrypted(credentials, next_db)
            next_db.replace(self.db_path)
            self.revision += 1

    def sync(
        self,
        client: GitHubClient,
        branch: str,
        credentials: RuntimeCredentials,
    ) -> dict[str, Any]:
        with self._lock:
            manifest = client.data_manifest(branch)
            if manifest.commit_sha == self.commit_sha and self.db_path.is_file():
                return {**self.stats(), "downloaded_blobs": 0, "unchanged": True}

            password = derive_new_password(credentials.stuid, credentials.uispsw)
            index_path, index_downloaded = self._cached_blob(
                client, manifest.index.sha
            )
            index_plain = decrypt(index_path.read_bytes(), password)
            if not is_json_obj(index_plain):
                raise ValueError("索引解密结果不是 JSON，请检查学号和 UIS 密码")
            index = json.loads(index_plain.decode("utf-8"))
            self._validate_manifest(index, manifest)

            shard_dir = self._temp_dir / "shards"
            shard_dir.mkdir(exist_ok=True)
            downloaded = int(index_downloaded)
            manifest_by_name = {entry.name: entry for entry in manifest.shards}
            for shard in index.get("shards", []):
                name = str(shard["name"])
                entry = manifest_by_name[name]
                cached, fetched = self._cached_blob(client, entry.sha)
                downloaded += int(fetched)
                target = shard_dir / name
                if target.exists():
                    target.unlink()
                try:
                    os.link(cached, target)
                except OSError:
                    shutil.copyfile(cached, target)

            next_db = self._temp_dir / "icourse.next.db"
            reassemble_database(index, str(shard_dir), str(next_db), password)
            # Retain deletion markers until the remote snapshot confirms removal.
            # Later explicit runs can then add fresh material for the same course.
            pending = []
            with closing(sqlite3.connect(next_db)) as conn:
                for cid, sid in self._pending_deletions(self.db_path):
                    if sid:
                        exists = conn.execute("SELECT 1 FROM lectures WHERE course_id=? AND sub_id=?",
                                              (cid, sid)).fetchone()
                    else:
                        exists = conn.execute("SELECT 1 FROM courses WHERE course_id=?", (cid,)).fetchone()
                    if exists:
                        pending.append((cid, sid))
            # Local results survive future cloud refreshes and restarts.
            # Newer remote summaries still win; historical versions are unioned.
            if self.overlay_path.is_file():
                from .note_merge import merge_local_notes
                overlay = self._temp_dir / "local-notes.db"
                overlay.write_bytes(decrypt(self.overlay_path.read_bytes(), password))
                merge_local_notes(overlay, next_db)
            if pending:
                self._delete_course_data(next_db, pending)
                with closing(sqlite3.connect(next_db)) as conn, conn:
                    conn.execute("CREATE TABLE local_deletions "
                                 "(course_id TEXT NOT NULL, sub_id TEXT NOT NULL, PRIMARY KEY(course_id,sub_id))")
                    conn.executemany("INSERT INTO local_deletions VALUES (?,?)", pending)
            # A failed disk write must not make the next poll skip this commit.
            self._persist_encrypted(credentials, next_db, commit_sha=manifest.commit_sha)
            next_db.replace(self.db_path)
            self.revision += 1
            self.commit_sha = manifest.commit_sha
            return {
                **self.stats(),
                "downloaded_blobs": downloaded,
                "unchanged": False,
            }

    @staticmethod
    def _validate_manifest(index: dict, manifest: DataManifest) -> None:
        expected = {str(item["name"]) for item in index.get("shards", [])}
        available = {item.name for item in manifest.shards}
        missing = sorted(expected - available)
        if missing:
            raise ValueError("数据分支缺少分片：" + ", ".join(missing[:5]))

    def _connect(self) -> sqlite3.Connection:
        if not self.db_path.is_file():
            raise DatabaseNotReady("数据库尚未同步")
        uri = f"file:{self.db_path}?mode=ro"
        connection = sqlite3.connect(uri, uri=True, timeout=10)
        connection.row_factory = sqlite3.Row
        connection.create_function("normalize_department", 1, normalize_department, deterministic=True)
        connection.create_function("normalize_term", 1, normalize_term, deterministic=True)
        connection.create_function("term_sort_key", 1, term_sort_key, deterministic=True)
        return connection

    def stats(self) -> dict[str, Any]:
        with closing(self._connect()) as db:
            courses = db.execute("SELECT COUNT(*) FROM courses").fetchone()[0]
            lectures = db.execute("SELECT COUNT(*) FROM lectures").fetchone()[0]
            ready, latest = db.execute(
                "SELECT COUNT(*), MAX(processed_at) FROM lectures "
                "WHERE TRIM(summary, char(9)||char(10)||char(13)||' ') != ''"
            ).fetchone()
            check = None
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").fetchone():
                row = db.execute("SELECT value FROM meta WHERE key=?", (CHECK_META,)).fetchone()
                if row:
                    try:
                        info = json.loads(row[0])
                        if isinstance(info, dict) and "completed" in info:
                            check = {k: info.get(k) for k in (
                                "run_id", "round", "used", "completed", "failed", "waiting",
                                "remaining", "updated_at", "final", "resume")}
                    except (ValueError, TypeError):
                        pass
            failed = db.execute(
                "SELECT COUNT(*) FROM lectures WHERE error_stage IS NOT NULL AND error_stage != 'no_video'"
            ).fetchone()[0]
        return {
            "commit_sha": self.commit_sha,
            "revision": self.revision,
            "courses": courses,
            "lectures": lectures,
            "ready": ready,
            "latest_note_at": latest,
            "subscription_check": check,
            "failed": failed,
        }

    def courses(self) -> list[dict[str, Any]]:
        # term/dept come from the all_courses catalog (most recent term wins)
        # so the sidebar can filter by semester/department.  Older libraries
        # may not have the catalog table at all — fall back gracefully.
        sql = """
            SELECT c.course_id, c.title, c.teacher,
                   COALESCE((
                       SELECT normalize_term(ac.term) FROM all_courses ac
                       WHERE ac.course_id = c.course_id
                       ORDER BY term_sort_key(ac.term) DESC, ac.term DESC LIMIT 1
                   ), '') AS term,
                   COALESCE((
                       SELECT normalize_department(ac.dept) FROM all_courses ac
                       WHERE ac.course_id = c.course_id
                       ORDER BY term_sort_key(ac.term) DESC, ac.term DESC LIMIT 1
                   ), '') AS dept,
                   COUNT(l.sub_id) AS total_count,
                   COUNT(CASE WHEN TRIM(l.summary, char(9)||char(10)||char(13)||' ') != '' THEN 1 END) AS summary_count,
                   MAX(CASE WHEN TRIM(l.summary, char(9)||char(10)||char(13)||' ') != '' THEN l.processed_at END) AS last_updated
            FROM courses c
            LEFT JOIN lectures l ON l.course_id = c.course_id
            GROUP BY c.course_id, c.title, c.teacher
            ORDER BY last_updated DESC
        """
        fallback_sql = """
            SELECT c.course_id, c.title, c.teacher,
                   '' AS term, '' AS dept,
                   COUNT(l.sub_id) AS total_count,
                   COUNT(CASE WHEN TRIM(l.summary, char(9)||char(10)||char(13)||' ') != '' THEN 1 END) AS summary_count,
                   MAX(CASE WHEN TRIM(l.summary, char(9)||char(10)||char(13)||' ') != '' THEN l.processed_at END) AS last_updated
            FROM courses c
            LEFT JOIN lectures l ON l.course_id = c.course_id
            GROUP BY c.course_id, c.title, c.teacher
            ORDER BY last_updated DESC
        """
        with closing(self._connect()) as db:
            try:
                return [dict(row) for row in db.execute(sql)]
            except sqlite3.OperationalError:
                return [dict(row) for row in db.execute(fallback_sql)]

    def lectures(self, course_id: str) -> list[dict[str, Any]]:
        with closing(self._connect()) as db:
            # ai_title is a new column; a persistent library saved by an older
            # build may lack it (read-only here — the next sync rebuilds it).
            has_ai_title = db.execute(
                "SELECT 1 FROM pragma_table_info('lectures') WHERE name = 'ai_title'"
            ).fetchone()
            columns = {row[1] for row in db.execute("PRAGMA table_info(lectures)")}
            sql = f"""
                SELECT sub_id, course_id, sub_title, date, processed_at,
                       error_stage, error_msg, summary_model, summary,
                       {"ai_title" if has_ai_title else "NULL AS ai_title"},
                       {"ppt_warning" if "ppt_warning" in columns else "NULL AS ppt_warning"},
                       {"transcript_source" if "transcript_source" in columns else "NULL AS transcript_source"},
                       {"recording_duration" if "recording_duration" in columns else "NULL AS recording_duration"},
                       CASE WHEN TRIM(summary, char(9)||char(10)||char(13)||' ') != '' THEN 1 ELSE 0 END AS has_summary,
                       CASE WHEN TRIM(COALESCE(transcript, '')) != ''
                            THEN 1 ELSE 0 END AS transcript_available
                FROM lectures WHERE course_id = ?
                ORDER BY COALESCE(date, ''), sub_title
            """
            rows = [dict(row) for row in db.execute(sql, (course_id,))]
        for row in rows:
            # Display name: AI title from the pipeline when present, else
            # local derivation.  The bulky summary text is dropped either way.
            row["auto_title"] = row.get("ai_title") or auto_lecture_title(
                row.pop("summary", ""), row.get("sub_title")
            )
        return rows

    def rerunnable_lecture_ids(self, course_id: str) -> list[str]:
        """Return a course's lectures which have material for a summary rerun."""
        with closing(self._connect()) as db:
            rows = db.execute(
                """SELECT sub_id FROM lectures
                   WHERE course_id = ? AND TRIM(COALESCE(transcript, '')) != ''
                   ORDER BY COALESCE(date, ''), sub_title, sub_id""",
                (course_id,),
            )
            return [str(row["sub_id"]) for row in rows]

    def lecture(self, sub_id: str) -> dict[str, Any] | None:
        sql = """
            SELECT l.*, c.title AS course_title, c.teacher
            FROM lectures l JOIN courses c ON c.course_id = l.course_id
            WHERE l.sub_id = ?
        """
        with closing(self._connect()) as db:
            row = db.execute(sql, (sub_id,)).fetchone()
            if not row:
                return None
            result = dict(row)
            result["auto_title"] = result.get("ai_title") or auto_lecture_title(
                result.get("summary"), result.get("sub_title")
            )
            has_versions = db.execute(
                """SELECT 1 FROM sqlite_master
                   WHERE type = 'table' AND name = 'summary_versions'"""
            ).fetchone()
            if has_versions:
                result["summary_versions"] = [
                    dict(version)
                    for version in db.execute(
                        """SELECT model, summary, generated_at
                           FROM summary_versions
                           WHERE sub_id = ?
                           ORDER BY generated_at DESC, model""",
                        (sub_id,),
                    )
                ]
            else:
                # The deployed data branch may still contain a pre-version
                # database while an updated local console is already open.
                result["summary_versions"] = []
            result["ppt_pages"] = [
                dict(page)
                for page in db.execute(
                    """SELECT page_num, created_sec, text FROM ppt_pages
                       WHERE sub_id = ? AND ocr_status = 'done' AND text != ''
                       ORDER BY created_sec""",
                    (sub_id,),
                )
            ]
            return result

    def note_course_ids(self) -> dict[str, str]:
        """Resolve stored lecture references even before their summaries exist."""
        with closing(self._connect()) as db:
            return {str(row["sub_id"]): str(row["course_id"])
                    for row in db.execute("SELECT sub_id, course_id FROM lectures")}

    def obsidian_notes(
        self,
        *,
        include_transcript: bool = False,
        include_ocr: bool = False,
    ) -> list[dict[str, Any]]:
        """Return generated notes in one read-only snapshot for Vault export.

        Only lectures that have an actual generated summary are candidates.
        Transcript and OCR text are deliberately opt-in because they can make
        a Vault substantially larger and are not needed for the usual note.
        """
        transcript_column = ", l.transcript" if include_transcript else ""
        with closing(self._connect()) as db:
            # ai_title is a new column; a persistent library saved by an
            # older build may lack it (read-only here — next sync rebuilds).
            has_ai_title = db.execute(
                "SELECT 1 FROM pragma_table_info('lectures') WHERE name = 'ai_title'"
            ).fetchone()
            ai_column = ", l.ai_title" if has_ai_title else ", NULL AS ai_title"
            sql = f"""
                SELECT l.sub_id, l.course_id, l.sub_title, l.date, l.processed_at,
                       l.summary, l.summary_model, c.title AS course_title,
                       c.teacher{transcript_column}{ai_column}
                FROM lectures l
                JOIN courses c ON c.course_id = l.course_id
                WHERE TRIM(COALESCE(l.summary, '')) != ''
                ORDER BY COALESCE(c.title, ''), c.course_id,
                         COALESCE(l.date, ''), COALESCE(l.sub_title, ''), l.sub_id
            """
            notes = [dict(row) for row in db.execute(sql)]
            if not include_ocr or not notes:
                return notes
            pages_by_sub_id: dict[str, list[dict[str, Any]]] = {
                str(note["sub_id"]): [] for note in notes
            }
            page_rows = db.execute(
                """
                SELECT p.sub_id, p.page_num, p.created_sec, p.text
                FROM ppt_pages p
                JOIN lectures l ON l.sub_id = p.sub_id
                WHERE p.ocr_status = 'done' AND TRIM(COALESCE(p.text, '')) != ''
                  AND TRIM(COALESCE(l.summary, '')) != ''
                ORDER BY p.sub_id, p.created_sec, p.page_num
                """
            )
            for page in page_rows:
                item = dict(page)
                pages = pages_by_sub_id.get(str(item.pop("sub_id")))
                if pages is not None:
                    pages.append(item)
        for note in notes:
            note["ocr_pages"] = pages_by_sub_id[str(note["sub_id"])]
        return notes

    _SEARCH_DOMAINS = ("title", "summary", "transcript", "ocr")
    _SEARCH_SNIPPET_RADIUS = 80

    def search(
        self,
        query: str,
        *,
        course_id: str = "",
        domains: list[str] | None = None,
        page: int = 1,
        page_size: int = 20,
    ) -> dict[str, Any]:
        """Full-text search over titles, summaries, transcripts and PPT OCR.

        Multiple whitespace-separated keywords are AND-combined.  The result
        snippet is centered on the first keyword occurrence in the hit field
        so users always see the match in context.  Ranking prefers title
        hits, then summary, transcript, and finally OCR.
        """
        empty = {"results": [], "total": 0, "page": 1, "has_more": False}
        terms = [term for term in query.split() if term]
        if not terms:
            return empty
        active = [d for d in (self._SEARCH_DOMAINS if domains is None else domains) if d in self._SEARCH_DOMAINS]
        if not active:
            return empty
        page = max(1, int(page or 1))
        page_size = max(1, min(int(page_size or 20), 100))

        with closing(self._connect()) as db:
            # ai_title is a newer column; a library saved by an older build
            # may lack it (read-only here — next sync rebuilds).
            has_ai_title = bool(
                db.execute(
                    "SELECT 1 FROM pragma_table_info('lectures') WHERE name = 'ai_title'"
                ).fetchone()
            )

            def domain_cond(domain: str, term: str) -> tuple[str, list[str]]:
                needle = f"%{term}%"
                if domain == "title":
                    if has_ai_title:
                        return (
                            "(l.sub_title LIKE ? OR l.ai_title LIKE ?)",
                            [needle, needle],
                        )
                    return "l.sub_title LIKE ?", [needle]
                if domain == "summary":
                    return "l.summary LIKE ?", [needle]
                if domain == "transcript":
                    return "l.transcript LIKE ?", [needle]
                return (
                    "EXISTS(SELECT 1 FROM ppt_pages p WHERE p.sub_id = l.sub_id "
                    "AND p.ocr_status = 'done' AND p.text LIKE ?)",
                    [needle],
                )

            def domain_hit(domain: str) -> tuple[str, list[str]]:
                conds, values = [], []
                for term in terms:
                    sql, term_values = domain_cond(domain, term)
                    conds.append(sql)
                    values.extend(term_values)
                return "(" + " OR ".join(conds) + ")", values

            # WHERE: every keyword must hit at least one active domain.
            where_parts, where_params = [], []
            for term in terms:
                conds, values = [], []
                for domain in active:
                    sql, term_values = domain_cond(domain, term)
                    conds.append(sql)
                    values.extend(term_values)
                where_parts.append("(" + " OR ".join(conds) + ")")
                where_params.extend(values)
            if course_id.strip():
                where_parts.append("l.course_id = ?")
                where_params.append(course_id.strip())
            where_sql = " AND ".join(where_parts)

            # hit_field: first active domain (priority order) hit by ANY keyword.
            case_parts, case_params = [], []
            for domain in self._SEARCH_DOMAINS:
                if domain not in active:
                    continue
                hit_sql, hit_values = domain_hit(domain)
                case_parts.append(f"WHEN {hit_sql} THEN '{domain}'")
                case_params.extend(hit_values)
            hit_field_sql = (
                "CASE " + " ".join(case_parts) + " ELSE 'other' END"
            )

            # Snippet source mirrors the hit_field decision; OCR falls back to
            # the first matching page's text.
            text_parts, text_params = [], []
            for domain in self._SEARCH_DOMAINS:
                if domain not in active or domain == "ocr":
                    continue
                hit_sql, hit_values = domain_hit(domain)
                column = {"title": "l.sub_title", "summary": "l.summary",
                          "transcript": "l.transcript"}[domain]
                text_parts.append(f"WHEN {hit_sql} THEN {column}")
                text_params.extend(hit_values)
            if "ocr" in active:
                ocr_conds = " OR ".join("p.text LIKE ?" for _ in terms)
                ocr_sql = (
                    "(SELECT p.text FROM ppt_pages p WHERE p.sub_id = l.sub_id "
                    f"AND p.ocr_status = 'done' AND ({ocr_conds}) "
                    "ORDER BY p.page_num LIMIT 1)"
                )
                ocr_params: list[str] = [f"%{t}%" for t in terms]
            else:
                ocr_sql, ocr_params = "NULL", []
            hit_text_sql = (
                ("CASE " + " ".join(text_parts) + f" ELSE {ocr_sql} END")
                if text_parts
                else ocr_sql
            )

            base_sql = (
                "FROM lectures l JOIN courses c ON c.course_id = l.course_id "
                f"WHERE {where_sql}"
            )
            total = db.execute(
                f"SELECT COUNT(*) {base_sql}", where_params
            ).fetchone()[0]
            rows = db.execute(
                f"""SELECT l.sub_id, l.sub_title, l.course_id,
                           c.title AS course_title,
                           {"l.ai_title" if has_ai_title else "NULL"} AS ai_title,
                           l.summary AS auto_title_source,
                           {hit_field_sql} AS hit_field,
                           {hit_text_sql} AS hit_text
                    {base_sql}
                    ORDER BY CASE hit_field
                               WHEN 'title' THEN 0 WHEN 'summary' THEN 1
                               WHEN 'transcript' THEN 2 ELSE 3
                             END,
                             l.processed_at DESC, l.sub_id DESC
                    LIMIT ? OFFSET ?""",
                case_params + text_params + ocr_params + where_params
                + [page_size + 1, (page - 1) * page_size],
            ).fetchall()

        has_more = len(rows) > page_size
        results = []
        for row in rows[:page_size]:
            item = dict(row)
            # 与课次列表同一套显示名：AI 标题 > 本地派生标题 > 原始节次。
            ai_title = item.pop("ai_title", None)
            item["auto_title"] = ai_title or auto_lecture_title(
                item.pop("auto_title_source", ""), item.get("sub_title")
            )
            item["snippet"] = _center_snippet(
                item.pop("hit_text"), terms, self._SEARCH_SNIPPET_RADIUS
            )
            results.append(item)
        return {"results": results, "total": total, "page": page,
                "has_more": has_more}

    def subscription_ids(self) -> list[str]:
        """Return the last subscription snapshot published with the data DB.

        GitHub deliberately does not reveal Actions Secret values.  The
        sharder publishes this non-secret mirror after a workflow run so a
        fresh local console can still present a useful starting selection.
        """
        with closing(self._connect()) as db:
            try:
                row = db.execute(
                    """SELECT value FROM meta
                       WHERE key IN ('subscribed_course_ids', 'course_ids')
                       ORDER BY CASE key WHEN 'subscribed_course_ids' THEN 0 ELSE 1 END
                       LIMIT 1"""
                ).fetchone()
            except sqlite3.OperationalError:
                return []
        if not row:
            return []
        return [item.strip() for item in str(row[0] or "").split(",") if item.strip()]

    def auto_check_pauses(self) -> dict[str, str]:
        from src.runtime.auto_check import parse_auto_check_pauses
        with closing(self._connect()) as db:
            row = db.execute("SELECT value FROM meta WHERE key='auto_check_pauses'").fetchone()
        return parse_auto_check_pauses(row[0] if row else None)

    def subscription_check_status(self, pauses: dict[str, str]) -> dict[str, dict]:
        from src.runtime.auto_check import load_auto_check_status
        with closing(self._connect()) as db:
            return load_auto_check_status(db, pauses)

    def subscription_terms(self) -> list[str]:
        with closing(self._connect()) as db:
            try:
                rows = db.execute(
                    "SELECT DISTINCT normalize_term(term) AS term FROM all_courses "
                    "WHERE TRIM(COALESCE(term, '')) != '' ORDER BY term_sort_key(term) DESC"
                )
            except sqlite3.OperationalError:
                return []
            return [str(row[0]) for row in rows]

    def subscription_catalog(
        self, query: str = "", term: str = "", limit: int = 20, page: int = 1
    ) -> dict[str, Any]:
        """Page through every match without loading the full catalog into JS."""
        page = max(1, page)
        page_size = max(1, min(limit, 200))
        needle = f"%{query.strip()}%"
        clauses = [
            "(title LIKE ? OR teacher LIKE ? OR normalize_department(dept) LIKE ? OR course_id LIKE ?)",
        ]
        params: list[Any] = [needle, needle, needle, needle]
        if term.strip():
            clauses.append("normalize_term(term) = ?")
            params.append(normalize_term(term))
        where = ' AND '.join(clauses)
        sql = f"""
            SELECT course_id, normalize_term(term) AS term, title, teacher, normalize_department(dept) AS dept
            FROM all_courses
            WHERE {where}
            ORDER BY term_sort_key(term) DESC, title COLLATE NOCASE, course_id
            LIMIT ? OFFSET ?
        """
        with closing(self._connect()) as db:
            try:
                total = db.execute(
                    f"SELECT COUNT(*) FROM all_courses WHERE {where}", params
                ).fetchone()[0]
                courses = [dict(row) for row in db.execute(
                    sql, [*params, page_size, (page - 1) * page_size]
                )]
            except sqlite3.OperationalError:
                total, courses = 0, []
        return {
            "courses": courses, "total": total, "page": page,
            "page_size": page_size, "has_more": page * page_size < total,
        }

    def subscription_courses(self, course_ids: list[str]) -> list[dict[str, Any]]:
        """Resolve chosen IDs using the catalog, with course history as fallback."""
        normalized = list(dict.fromkeys(str(item).strip() for item in course_ids if str(item).strip()))
        if not normalized:
            return []
        placeholders = ",".join("?" for _ in normalized)
        sql = f"""
            WITH catalog AS (
                SELECT course_id, term, title, teacher, dept,
                       ROW_NUMBER() OVER (PARTITION BY course_id ORDER BY term_sort_key(term) DESC, term DESC) AS ranking
                FROM all_courses
                WHERE course_id IN ({placeholders})
            )
            SELECT requested.course_id,
                   normalize_term(catalog.term) AS term,
                   COALESCE(catalog.title, courses.title, requested.course_id) AS title,
                   COALESCE(catalog.teacher, courses.teacher, '') AS teacher,
                   normalize_department(catalog.dept) AS dept
            FROM (SELECT ? AS course_id) AS requested
            LEFT JOIN catalog ON catalog.course_id = requested.course_id AND catalog.ranking = 1
            LEFT JOIN courses ON courses.course_id = requested.course_id
        """
        # SQLite cannot bind a VALUES list through one placeholder, so ask for
        # each selected ID with a compact UNION query and preserve caller order.
        requested = " UNION ALL ".join("SELECT ? AS course_id" for _ in normalized)
        sql = sql.replace("SELECT ? AS course_id", requested, 1)
        with closing(self._connect()) as db:
            try:
                return [dict(row) for row in db.execute(sql, [*normalized, *normalized])]
            except sqlite3.OperationalError:
                fallback = db.execute(
                    f"SELECT course_id, '' AS term, title, teacher, '' AS dept "
                    f"FROM courses WHERE course_id IN ({placeholders})",
                    normalized,
                )
                known = {str(row["course_id"]): dict(row) for row in fallback}
        return [
            known.get(course_id, {"course_id": course_id, "term": "", "title": course_id, "teacher": "", "dept": ""})
            for course_id in normalized
        ]
