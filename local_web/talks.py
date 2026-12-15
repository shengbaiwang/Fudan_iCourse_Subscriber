"""Local-only lecture talks: upload audio, transcribe, summarize to notes.

Design notes:
- Talks live in a **local-only** SQLite library
  (``<config>/library/local_talks.db``).  They never touch the ``data``
  branch, shards, email, subscriptions or Obsidian sync — the read-only
  course library stays a pure mirror of the remote run.
- Transcription reuses the **same ASR chain as iCourse lectures**:
  the browser uploads the recording, the console encrypts it (same
  AES-256-CBC + PBKDF2 envelope as the course shards) and pushes it to a
  ``talk-audio`` branch, then dispatches ``talk_transcribe.yml``.  That
  workflow installs the identical ffmpeg + sherpa-onnx stack as
  ``check.yml`` and runs ``scripts/transcribe_talk.py``, which calls
  ``Transcriber.transcribe_video`` directly — same VAD segmentation, same
  SenseVoice backend, same ``sanitize_asr_segment`` cleanup.  The
  transcript comes back as an encrypted ``.enc`` file; the console pulls
  it and stores the plaintext only in the local DB.  No heavy ASR/OCR
  dependencies are imported here so ``requirements-web.txt`` stays light.
- Uploads are **background, chunked and resumable** (see TalkUploadQueue):
  the POST handler only validates + encrypts + stages ciphertext locally
  and returns; a worker pushes at most 4 MiB per chunk, retries transient
  failures with an independent timeout per attempt, records confirmed
  chunks in the DB, and dispatches the workflow only after the manifest
  lands.  This is the long-term fix for home-uplink write timeouts
  (``GitHub API 0``): no request is ever held open across the whole
  upload, a stalled chunk is retried cheaply, and the user resumes with
  one click without re-sending confirmed chunks.
- Summarization reuses the exact course prompt
  (``src.ai.summary_prompt``) and the bucketer's flat format, calling the
  already-configured OpenAI-compatible providers via stdlib
  ``urllib`` — the same endpoint shape ``Summarizer`` uses
  (``POST {base_url}/chat/completions``), **without importing ``openai``**.
  Keys come from the local Keychain, environment or current request and
  remain in memory. Every generation follows the saved provider/model order.

Status machine: ``uploading`` → ``transcribing`` → ``transcribed`` →
``summarizing`` → ``ready`` | ``failed``.  ``failed`` carries the stage in
``error_stage`` (``upload`` | ``transcribe`` | ``summarize``) so the UI
can offer retry.  ``draft`` is kept for pasted talks only.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import ssl
import threading
import urllib.error
import urllib.request
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

import certifi

from src.ai.summary_prompt import SYSTEM_PROMPT, summary_user_content
from src.ai.model_policy import request_options, check_response, complete_with_recovery
from src.ai.title import build_title_material, clean_title, split_generated_title

from .github_client import GitHubAPIError
from .state import default_config_dir
from src.data.crypto_box import decrypt, encrypt


TALK_AUDIO_BRANCH = "talk-audio"
TALK_TRANSCRIBE_WORKFLOW = "talk_transcribe.yml"

# One Contents-API PUT carries base64(chunk) JSON.  A 100 MB recording
# becomes ~133 MB of base64 in a single request — a guaranteed write
# timeout on a home uplink.  So console and workflow both speak chunks in
# one shard dir ``talk_audio/<id>/`` + a ``manifest.json``.
#
# Chunk sizing is deliberately conservative: 4 MiB ciphertext → ~5.6 MB
# JSON per PUT.  Each PUT writes a whole new git blob server-side, so even
# a healthy link stalls on big blobs; a stalled chunk is cheap to retry
# because uploads are resumable per chunk (see ``uploaded_chunks``).
TALK_AUDIO_CHUNK_BYTES = 4 * 1024 * 1024
TALK_AUDIO_MANIFEST_VERSION = 1
# Allow time for GitHub to accept a write, plus the base64 body at 16 KiB/s.
TALK_CHUNK_TIMEOUT = 120
TALK_UPLOAD_BYTES_PER_SECOND = 16 * 1024
TALK_CHUNK_ATTEMPTS = 3
# Dispatch retry budget: a freshly-pushed workflow file needs a few minutes
# to become dispatchable, and Actions can 500 under load.  8 attempts over
# ~4 min, then the talk parks in failed/upload with a one-click resume.
TALK_DISPATCH_ATTEMPTS = 8
TALK_DISPATCH_RETRY_SECONDS = 30
# Uploaded recordings: 500 MB cap (≈ 8h of 128kbps audio), audio + video
# containers only.  Video is accepted because phone recordings are usually
# mp4/m4a — the workflow extracts the audio track with ffmpeg.
MAX_AUDIO_BYTES = 500 * 1024 * 1024
# Extension → expected magic-byte prefixes.  Checked server-side so a
# renamed executable cannot slip through.
AUDIO_MAGIC = {
    "mp3": (b"ID3", b"\xff\xfb", b"\xff\xf3", b"\xff\xf2"),
    "m4a": (b"\x00\x00\x00",),  # ftyp box follows at offset 4
    "aac": (b"\xff\xf1", b"\xff\xf9"),
    "wav": (b"RIFF",),
    "flac": (b"fLaC",),
    "ogg": (b"OggS",),
    "opus": (b"OggS",),
    "mp4": (b"\x00\x00\x00",),
    "mov": (b"\x00\x00\x00",),
    "webm": (b"\x1a\x45\xdf\xa3",),  # EBML header
}
ALLOWED_AUDIO_EXTENSIONS = frozenset(AUDIO_MAGIC)
# Offset-4 box names accepted for ISO-BMFF containers (m4a/mp4/mov).
_FTYP_BOXES = (b"ftyp", b"moov", b"mdat", b"free", b"wide")


def validate_audio_upload(filename: str, data: bytes) -> tuple[str, str]:
    """Validate an uploaded recording. Returns (extension, storage_name).

    Raises ValueError on empty data, oversize, bad extension or magic-byte
    mismatch.  ``storage_name`` is the safe remote filename stem
    (``<talk_id>.<ext>`` is composed by the caller).
    """
    if not data:
        raise ValueError("上传的音频文件为空")
    if len(data) > MAX_AUDIO_BYTES:
        raise ValueError(
            f"音频文件过大（{len(data) / 1024 / 1024:.0f} MB），"
            f"上限为 {MAX_AUDIO_BYTES // 1024 // 1024} MB"
        )
    ext = str(filename or "").rsplit(".", 1)[-1].lower().strip() if "." in str(filename or "") else ""
    if ext not in ALLOWED_AUDIO_EXTENSIONS:
        allowed = "、".join(sorted(ALLOWED_AUDIO_EXTENSIONS))
        raise ValueError(f"不支持的音频格式 .{ext or '?'}，支持：{allowed}")
    head = data[:12]
    if ext in ("m4a", "mp4", "mov"):
        if not (head[:3] == b"\x00\x00\x00" and head[4:8] in _FTYP_BOXES):
            raise ValueError(f".{ext} 文件头校验失败，文件可能已损坏或被改名")
    else:
        prefixes = AUDIO_MAGIC.get(ext, ())
        if prefixes and not head.startswith(prefixes):
            raise ValueError(f".{ext} 文件头校验失败，文件可能已损坏或被改名")
    return ext, ext


def talk_audio_remote_path(talk_id: str, ext: str) -> str:
    """Shard dir on the talk-audio branch: ``talk_audio/<id>/``.

    Audio is pushed as numbered chunks (``0001.part.enc`` …) plus a small
    ``manifest.json`` (ext + chunk list) so uploads stay per-request small.
    """
    return _talk_audio_shard_dir(talk_id)


def _talk_audio_shard_dir(talk_id: str) -> str:
    safe_id = "".join(
        ch for ch in str(talk_id) if ch.isascii() and (ch.isalnum() or ch in "-_")
    ) or "talk"
    return f"talk_audio/{safe_id}"


def talk_audio_manifest_path(talk_id: str) -> str:
    """Manifest path for a talk's chunked upload."""
    return f"{_talk_audio_shard_dir(talk_id)}/manifest.json"


def talk_audio_chunk_path(talk_id: str, index: int) -> str:
    """One chunk blob path (1-based ``index`` → zero-padded name)."""
    return f"{_talk_audio_shard_dir(talk_id)}/{index:04d}.part.enc"


def build_talk_audio_manifest(talk_id: str, ext: str, count: int,
                              total_bytes: int,
                              title: str = "") -> dict[str, Any]:
    """Manifest the workflow uses to reassemble + clean up the upload."""
    return {
        "version": TALK_AUDIO_MANIFEST_VERSION,
        "talk_id": talk_id,
        "ext": ext,
        "chunks": [f"{i:04d}.part.enc" for i in range(1, count + 1)],
        "bytes": total_bytes,
        "title": str(title or ""),
    }


def split_talk_blob(data: bytes, chunk_bytes: int = TALK_AUDIO_CHUNK_BYTES) -> list[bytes]:
    """Split an encrypted blob into ≤ ``chunk_bytes`` pieces."""
    step = max(1, int(chunk_bytes))
    return [data[i:i + step] for i in range(0, len(data), step)] or [b""]


def talk_part_timeout(size: int) -> int:
    encoded_bytes = 4 * ((size + 2) // 3)
    return TALK_CHUNK_TIMEOUT + encoded_bytes // TALK_UPLOAD_BYTES_PER_SECOND


def talk_upload_chunk_bytes(ciphertext_bytes: int) -> int:
    """Choose a layout accepted by the deployed v1 workflow."""
    step = 256 * 1024
    step_count = (ciphertext_bytes + 128 * step - 1) // (128 * step)
    return max(4, step_count) * step


def talk_transcript_remote_path(talk_id: str) -> str:
    """Transcript blob path the workflow writes back."""
    safe_id = "".join(
        ch for ch in str(talk_id) if ch.isascii() and (ch.isalnum() or ch in "-_")
    ) or "talk"
    return f"talk_transcripts/{safe_id}.json.enc"


def encrypt_talk_blob(data: bytes, stuid: str, uispsw: str) -> bytes:
    """Encrypt with the same v2 password as the course shards."""
    from src.data.crypto_box import derive_new_password

    return encrypt(data, derive_new_password(stuid, uispsw))


def decrypt_talk_blob(blob: bytes, stuid: str, uispsw: str) -> bytes:
    """Decrypt a talk blob. Raises TalkTranscribeError on failure."""
    from src.data.crypto_box import derive_new_password

    try:
        return decrypt(blob, derive_new_password(stuid, uispsw))
    except Exception as exc:
        raise TalkTranscribeError(f"讲座数据解密失败：{exc}") from exc


class TalkTranscribeError(RuntimeError):
    pass


TALKS_SCHEMA = """
CREATE TABLE IF NOT EXISTS talks (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'paste',
    status TEXT NOT NULL DEFAULT 'draft',
    transcript TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    summary_model TEXT NOT NULL DEFAULT '',
    ai_title TEXT NOT NULL DEFAULT '',
    audio_ext TEXT NOT NULL DEFAULT '',
    audio_bytes INTEGER NOT NULL DEFAULT 0,
    remote_audio_path TEXT NOT NULL DEFAULT '',
    upload_total_chunks INTEGER NOT NULL DEFAULT 0,
    upload_chunk_bytes INTEGER NOT NULL DEFAULT 0,
    uploaded_chunks TEXT NOT NULL DEFAULT '',
    upload_attempts INTEGER NOT NULL DEFAULT 0,
    error_stage TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS talk_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    talk_id TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    generated_at TEXT NOT NULL,
    FOREIGN KEY (talk_id) REFERENCES talks(id)
);
CREATE INDEX IF NOT EXISTS idx_talk_versions_talk
    ON talk_versions(talk_id, generated_at DESC);
"""

# Pasted transcripts are capped so one paste cannot blow up the local DB
# or the downstream LLM prompt.  ~200k chars ≈ 3h of dense speech.
MAX_TRANSCRIPT_CHARS = 200_000
MAX_TITLE_CHARS = 100

_HEADING_PATTERN = re.compile(r"^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$", re.MULTILINE)


def _strip_markdown(value: str) -> str:
    text = re.sub(r"\$\$[\s\S]*?\$\$", " ", value)
    text = re.sub(r"\$[^$\n]+\$", " ", text)
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"<[^>]+>", " ", text)
    text = re.sub(r"[*_`~#>|]", "", text)
    return re.sub(r"\s+", " ", text).strip()


def auto_talk_title(summary: str | None, title: str | None) -> str:
    """Derive a display name: summary heading → first line → given title → ''."""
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
                if len(clean) > 40:
                    clean = clean[:39].rstrip() + "…"
                return clean
    return str(title or "").strip()


def validate_talk_input(title: str, transcript: str) -> tuple[str, str]:
    """Normalize + validate a pasted talk. Raises ValueError on bad input."""
    clean_title_text = str(title or "").strip()[:MAX_TITLE_CHARS]
    text = str(transcript or "").strip()
    if not text:
        raise ValueError("转写文本不能为空")
    if len(text) > MAX_TRANSCRIPT_CHARS:
        raise ValueError(
            f"转写文本过长（{len(text)} 字），上限为 {MAX_TRANSCRIPT_CHARS} 字"
        )
    return clean_title_text, text


def build_talk_prompt(transcript: str) -> tuple[str, str]:
    """Assemble the LLM input in the bucketer's flat format (no PPT pages)."""
    parts = ["【音频转录（无时间轴）】", transcript.strip(), ""]
    return "\n".join(parts).strip(), "flat"


def split_summary_output(summary: str) -> tuple[str, str]:
    """Split the leading ``# <title>`` off; fall back to a tiny title call."""
    return split_generated_title(summary)


class TalkLLMError(RuntimeError):
    pass


def _redact(value: str, api_key: str) -> str:
    return value.replace(api_key, "***") if api_key else value


def chat_complete(
    base_url: str,
    model: str,
    api_key: str,
    system: str,
    user: str,
    timeout: int | None = None,
    *, provider: dict | None = None, title: bool = False, budget: int | None = None,
) -> str:
    """One OpenAI-compatible ``POST /chat/completions`` call (stdlib only)."""
    endpoint = base_url.rstrip("/") + "/chat/completions"
    provider = provider or {"base_url": base_url, "models": [model]}
    options = request_options(provider, model, title=title, budget=budget)
    configured_timeout = options.pop("timeout")
    timeout = configured_timeout if timeout is None else timeout
    extra = options.pop("extra_body", {})
    payload = json.dumps({"model": model, "messages": [
        {"role": "system", "content": system},
        {"role": "user", "content": user},
    ], **options, **extra}).encode("utf-8")
    request = urllib.request.Request(
        endpoint, data=payload, method="POST",
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Fudan-iCourse-Subscriber-local-web/0.3",
        },
    )
    try:
        with urllib.request.urlopen(
            request, timeout=timeout,
            context=ssl.create_default_context(cafile=certifi.where()),
        ) as response:
            data = json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:500]
        raise TalkLLMError(
            f"模型 API {exc.code}: {_redact(detail, api_key)}"
        ) from exc
    except urllib.error.URLError as exc:
        raise TalkLLMError(f"无法连接模型 API: {exc.reason}") from exc
    except (ValueError, TimeoutError) as exc:
        raise TalkLLMError(f"模型 API 响应无效: {exc}") from exc
    if not isinstance(data, dict):
        raise TalkLLMError("模型 API 响应不是 JSON object")
    choices = data.get("choices") or []
    if not choices or not isinstance(choices[0], dict):
        raise TalkLLMError("模型 API 返回成功，但没有 choices")
    content = (choices[0].get("message") or {}).get("content")
    check_response(provider, model, data.get("model"), content, choices[0].get("finish_reason"))
    return content


def complete_talk(providers: list[dict], system: str, user: str, *, title=False) -> tuple[str, str]:
    errors = []
    for provider in providers:
        for model in provider["models"]:
            try:
                def call(options):
                    budget = options.get("max_tokens", options.get("max_completion_tokens"))
                    raw = chat_complete(provider["base_url"], model, provider["api_key"], system, user,
                                        provider=provider, title=title, budget=budget)
                    if title:
                        if not clean_title(raw):
                            raise ValueError("模型没有返回可用标题")
                    else:
                        _, body = split_summary_output(raw)
                        if not body.strip() or (raw.strip().startswith("# ") and not raw.strip().partition("\n")[2].strip()):
                            raise ValueError("模型只返回标题，没有笔记正文")
                    return raw
                raw, _options = complete_with_recovery(provider, model, call, title=title)
                return raw, f"{provider['name']}/{model}"
            except Exception as exc:
                errors.append(f"{provider['name']}/{model}: {_redact(str(exc), provider['api_key'])}")
    raise TalkLLMError("所有已配置模型均失败：\n" + "\n".join(errors))


TITLE_SYSTEM = (
    "你是课程助教。根据用户提供的讲座转写文本，为这场讲座生成一个简短准确的"
    "笔记标题。要求：不超过 20 字；概括本讲的核心内容；只输出标题本身，"
    "不要日期、引号或任何解释；不要给整个标题加书名号，"
    "但标题中提到的著作名必须保留其书名号。"
)


def generate_talk_title(providers: list[dict], transcript: str) -> str:
    """Title generation starts at the beginning of the saved order too."""
    try:
        material = build_title_material("讲座", transcript, None)
        if not material:
            return ""
        raw, _ = complete_talk(providers, TITLE_SYSTEM,
                               f"讲座转写（节选）如下：\n\n{material}", title=True)
        return clean_title(raw)
    except TalkLLMError:
        return ""


class TalkStore:
    """Local-only SQLite library for uploaded/pasted talks."""

    def __init__(self, directory: Path | None = None):
        self.directory = directory or default_config_dir() / "library"
        self.path = self.directory / "local_talks.db"
        self._lock = threading.RLock()
        self._init_tables()

    def _init_tables(self) -> None:
        self.directory.mkdir(parents=True, exist_ok=True)
        with self._lock, closing(sqlite3.connect(self.path)) as db:
            db.executescript(TALKS_SCHEMA)
            # Migrate pre-audio libraries: add the new columns idempotently.
            existing = {
                row[1] for row in db.execute("PRAGMA table_info(talks)").fetchall()
            }
            for col, typedef in (
                ("audio_ext", "TEXT NOT NULL DEFAULT ''"),
                ("audio_bytes", "INTEGER NOT NULL DEFAULT 0"),
                ("remote_audio_path", "TEXT NOT NULL DEFAULT ''"),
                ("upload_total_chunks", "INTEGER NOT NULL DEFAULT 0"),
                ("upload_chunk_bytes", "INTEGER NOT NULL DEFAULT 0"),
                ("uploaded_chunks", "TEXT NOT NULL DEFAULT ''"),
                ("upload_attempts", "INTEGER NOT NULL DEFAULT 0"),
                ("error_stage", "TEXT NOT NULL DEFAULT ''"),
                ("cloud_request_id", "TEXT NOT NULL DEFAULT ''"),
                ("cloud_requested_at", "TEXT NOT NULL DEFAULT ''"),
                ("cloud_result_hash", "TEXT NOT NULL DEFAULT ''"),
                ("upload_token", "TEXT NOT NULL DEFAULT ''"),
            ):
                if col not in existing:
                    db.execute(f"ALTER TABLE talks ADD COLUMN {col} {typedef}")
            db.commit()
            db.execute("CREATE UNIQUE INDEX IF NOT EXISTS talks_upload_token "
                       "ON talks(upload_token) WHERE upload_token != ''")

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.path, timeout=10)
        connection.row_factory = sqlite3.Row
        return connection

    def create_talk(self, title: str, transcript: str,
                    source: str = "paste") -> dict[str, Any]:
        now = datetime.now(timezone.utc).isoformat()
        talk_id = f"t{uuid4().hex[:12]}"
        with self._lock, closing(self._connect()) as db:
            with db:
                db.execute(
                    """INSERT INTO talks
                           (id, title, source, status, transcript,
                            created_at, updated_at)
                       VALUES (?, ?, ?, 'draft', ?, ?, ?)""",
                    (talk_id, title, source, transcript, now, now),
                )
        item = self.get_talk(talk_id)
        assert item is not None
        return item

    def create_audio_talk(self, title: str, ext: str, audio_bytes: int,
                          remote_path: str, total_chunks: int = 0, upload_token: str = "") -> dict[str, Any]:
        """Register an uploaded recording awaiting cloud transcription."""
        now = datetime.now(timezone.utc).isoformat()
        talk_id = f"t{uuid4().hex[:12]}"
        with self._lock, closing(self._connect()) as db:
            if upload_token:
                existing = db.execute("SELECT id FROM talks WHERE upload_token=?", (upload_token,)).fetchone()
                if existing:
                    return self.get_talk(existing["id"])
            with db:
                db.execute(
                    """INSERT INTO talks
                            (id, title, source, status, audio_ext,
                             audio_bytes, remote_audio_path,
                             upload_total_chunks, upload_token,
                             created_at, updated_at)
                        VALUES (?, ?, 'upload', 'uploading',
                                ?, ?, ?, ?, ?, ?, ?)""",
                    (talk_id, title, ext, audio_bytes, remote_path,
                     total_chunks, upload_token, now, now),
                )
        item = self.get_talk(talk_id)
        assert item is not None
        return item

    def parse_uploaded_chunks(self, talk_id: str) -> set[int]:
        """1-based chunk indexes already confirmed on the branch."""
        item = self.get_talk(talk_id)
        if item is None:
            return set()
        raw = str(item.get("uploaded_chunks") or "")
        done: set[int] = set()
        for part in raw.split(","):
            part = part.strip()
            if part.isdigit():
                done.add(int(part))
        return done

    def note_chunk_uploaded(self, talk_id: str, index: int,
                            total_chunks: int) -> None:
        """Record one confirmed chunk; idempotent across retries.

        ``index`` 0 is the intake marker (no chunk confirmed yet) — it only
        persists the total so the progress loop has a denominator.
        """
        done = self.parse_uploaded_chunks(talk_id)
        if int(index) > 0:
            done.add(int(index))
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, closing(self._connect()) as db:
            with db:
                db.execute(
                    """UPDATE talks
                        SET uploaded_chunks = ?, upload_total_chunks = ?, updated_at = ?
                        WHERE id = ?""",
                    (",".join(str(i) for i in sorted(done)),
                     total_chunks, now, talk_id),
                )

    def set_upload_layout(self, talk_id: str, chunk_bytes: int, total: int) -> bool:
        with self._lock, closing(self._connect()) as db, db:
            changed = db.execute(
                """UPDATE talks SET upload_chunk_bytes=?, upload_total_chunks=?
                   WHERE id=? AND upload_chunk_bytes=0 AND uploaded_chunks=''
                     AND cloud_request_id='' AND status='uploading'""",
                (chunk_bytes, total, talk_id),
            )
        return changed.rowcount == 1

    def upload_progress(self, talk_id: str) -> dict[str, int]:
        """Small progress snapshot for the browser poll loop."""
        item = self.get_talk(talk_id)
        if item is None:
            return {"done": 0, "total": 0}
        try:
            total = int(item.get("upload_total_chunks") or 0)
        except (TypeError, ValueError):
            total = 0
        return {"done": len(self.parse_uploaded_chunks(talk_id)),
                "total": total}

    def bump_upload_attempts(self, talk_id: str) -> int:
        """Count one upload (re)try; returns the new attempt number."""
        item = self.get_talk(talk_id)
        try:
            attempts = int((item or {}).get("upload_attempts") or 0)
        except (TypeError, ValueError):
            attempts = 0
        attempts += 1
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, closing(self._connect()) as db:
            with db:
                db.execute(
                    """UPDATE talks
                        SET upload_attempts = ?, status = 'uploading',
                            error = '', error_stage = '', updated_at = ?
                        WHERE id = ?""",
                    (attempts, now, talk_id),
                )
        return attempts

    def mark_transcribing(self, talk_id: str) -> None:
        """All chunks + manifest + dispatch done; hand over to the workflow."""
        self.set_status(talk_id, "transcribing")

    def note_audio_pushed(self, talk_id: str, audio_bytes: int,
                           remote_path: str) -> None:
        """Record the pushed blob size + path after a successful upload."""
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, closing(self._connect()) as db:
            with db:
                db.execute(
                    """UPDATE talks
                       SET audio_bytes = ?, remote_audio_path = ?,
                           updated_at = ?
                       WHERE id = ?""",
                    (audio_bytes, remote_path, now, talk_id),
                )

    def save_transcript(self, talk_id: str, transcript: str) -> None:
        """Store the workflow-produced transcript; back to draft for review.

        Uploaded talks land here after the cloud ASR run; pasted talks
        already carry their transcript at creation time.
        """
        clean = str(transcript or "").strip()
        if not clean:
            raise ValueError("转写结果为空")
        if len(clean) > MAX_TRANSCRIPT_CHARS:
            raise ValueError("转写结果超出上限")
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, closing(self._connect()) as db:
            with db:
                db.execute(
                    """UPDATE talks
                       SET transcript = ?, status = 'transcribed',
                           error = '', error_stage = '', updated_at = ?
                       WHERE id = ?""",
                    (clean, now, talk_id),
                )

    def begin_cloud_request(self, talk_id: str) -> str:
        request_id = uuid4().hex
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, closing(self._connect()) as db, db:
            db.execute("UPDATE talks SET cloud_request_id=?, cloud_requested_at=?, "
                       "status='dispatching', error='', error_stage='', updated_at=? WHERE id=?",
                       (request_id, now, now, talk_id))
        return request_id

    def recover_interrupted(self) -> None:
        # Local model keys are memory-only; a restart cannot resume that request.
        with self._lock, closing(self._connect()) as db, db:
            db.execute("UPDATE talks SET status='failed', error_stage='summarize', "
                       "error='服务重启中断了笔记生成，请重试；转写已保留' "
                       "WHERE status='summarizing' AND cloud_request_id=''")

    def save_cloud_result(self, talk_id: str, transcript: str,
                          summary: str = "", ai_title: str = "",
                          model: str = "", *, result_hash: str = "",
                          status: str = "", error: str = "",
                          error_stage: str = "") -> str:
        clean = str(transcript or "").strip()
        body = str(summary or "").strip()
        if not clean and status != "failed":
            raise ValueError("转写结果为空")
        target = status or ("ready" if body else "transcribed")
        if target not in {"ready", "transcribed", "summarizing", "failed"}:
            raise ValueError("云端处理状态无效")
        if target == "ready" and not body:
            raise ValueError("笔记正文为空")
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, closing(self._connect()) as db, db:
            row = db.execute("SELECT * FROM talks WHERE id=?", (talk_id,)).fetchone()
            if row is None:
                raise ValueError("讲座已删除")
            if result_hash and row["cloud_result_hash"] == result_hash:
                return row["status"]
            # Never replace a finished/manual note with an older checkpoint.
            if row["summary"] and not body:
                return row["status"]
            db.execute("UPDATE talks SET transcript=?, summary=?, ai_title=?, "
                       "summary_model=?, status=?, error=?, error_stage=?, "
                       "cloud_result_hash=?, updated_at=? WHERE id=?",
                       (clean, body, ai_title, model, target, error, error_stage,
                        result_hash, now, talk_id))
            if body and (row["summary"] != body or row["summary_model"] != model):
                db.execute("INSERT INTO talk_versions(talk_id,model,summary,generated_at) "
                           "VALUES(?,?,?,?)", (talk_id, model or "cloud", body, now))
        return target

    def list_talks(self) -> list[dict[str, Any]]:
        with self._lock, closing(self._connect()) as db:
            rows = db.execute(
                """SELECT id, title AS custom_title, source, status,
                          LENGTH(transcript) AS transcript_chars,
                          LENGTH(summary) AS summary_chars,
                          summary_model, ai_title, error, error_stage,
                          audio_ext, audio_bytes, upload_total_chunks, uploaded_chunks,
                          created_at, updated_at
                   FROM talks ORDER BY created_at DESC, id DESC"""
            ).fetchall()
        items = []
        for row in rows:
            item = dict(row)
            custom = item.pop("custom_title", "")
            item["display_title"] = (
                custom or item.get("ai_title")
                or auto_talk_title("", custom)
            )
            if not item["display_title"]:
                item["display_title"] = item["id"]
            items.append(item)
        return items

    def note_summaries(self) -> list[dict[str, Any]]:
        """Read current notes in one snapshot without loading audio or versions."""
        with self._lock, closing(self._connect()) as db:
            rows = db.execute(
                """SELECT id, title, ai_title, summary, summary_model, updated_at
                   FROM talks WHERE TRIM(COALESCE(summary, '')) != ''"""
            ).fetchall()
        return [dict(row) for row in rows]

    def get_talk(self, talk_id: str) -> dict[str, Any] | None:
        with self._lock, closing(self._connect()) as db:
            row = db.execute(
                "SELECT * FROM talks WHERE id = ?", (talk_id,)
            ).fetchone()
            if row is None:
                return None
            item = dict(row)
            item["versions"] = [
                dict(version) for version in db.execute(
                    """SELECT model, summary, generated_at
                       FROM talk_versions WHERE talk_id = ?
                       ORDER BY generated_at DESC, id DESC""",
                    (talk_id,),
                )
            ]
        custom = item.pop("title", "") or ""
        item["custom_title"] = custom
        item["display_title"] = (
            custom or item.get("ai_title")
            or auto_talk_title(item.get("summary"), custom)
            or item["id"]
        )
        return item

    def delete_talk(self, talk_id: str) -> bool:
        with self._lock, closing(self._connect()) as db:
            with db:
                db.execute(
                    "DELETE FROM talk_versions WHERE talk_id = ?", (talk_id,)
                )
                cursor = db.execute(
                    "DELETE FROM talks WHERE id = ?", (talk_id,)
                )
                return (cursor.rowcount or 0) > 0

    def rename_talk(self, talk_id: str, name: str) -> dict[str, Any] | None:
        clean = str(name or "").strip()[:MAX_TITLE_CHARS]
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, closing(self._connect()) as db:
            with db:
                cursor = db.execute(
                    "UPDATE talks SET title = ?, updated_at = ? WHERE id = ?",
                    (clean, now, talk_id),
                )
                if not cursor.rowcount:
                    return None
        return self.get_talk(talk_id)

    def set_status(self, talk_id: str, status: str, error: str = "",
                   error_stage: str = "") -> None:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, closing(self._connect()) as db:
            with db:
                db.execute(
                    "UPDATE talks SET status = ?, error = ?,"
                    " error_stage = ?, updated_at = ? WHERE id = ?",
                    (status, error, error_stage, now, talk_id),
                )

    def save_summary(self, talk_id: str, body: str, ai_title: str,
                     model: str) -> None:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, closing(self._connect()) as db:
            with db:
                db.execute(
                    """UPDATE talks
                       SET summary = ?, ai_title = ?, summary_model = ?,
                           status = 'ready', error = '', error_stage = '',
                           updated_at = ?
                       WHERE id = ?""",
                    (body, ai_title, model, now, talk_id),
                )
                db.execute(
                    """INSERT INTO talk_versions
                           (talk_id, model, summary, generated_at)
                       VALUES (?, ?, ?, ?)""",
                    (talk_id, model or "unknown", body, now),
                )

    def update_transcript(self, talk_id: str, transcript: str) -> None:
        now = datetime.now(timezone.utc).isoformat()
        with self._lock, closing(self._connect()) as db:
            with db:
                db.execute(
                    "UPDATE talks SET transcript = ?, updated_at = ?"
                    " WHERE id = ?",
                    (transcript, now, talk_id),
                )


def summarize_talk_text(providers: list[dict], title: str, transcript: str) -> tuple[str, str, str]:
    """Generate via the saved chain; preserve the provider that succeeded."""
    prompt_text, _mode = build_talk_prompt(transcript)
    raw, model_id = complete_talk(providers, SYSTEM_PROMPT,
                                 summary_user_content(title or "未命名讲座", prompt_text))
    ai_title, body = split_summary_output(raw)
    if not body.strip() or (raw.strip().startswith("# ") and not raw.strip().partition("\n")[2].strip()):
        raise TalkLLMError("模型只返回标题，没有笔记正文")
    if not ai_title:
        ai_title = generate_talk_title(providers, transcript)
    return body, ai_title, model_id


class TalkBusyError(RuntimeError):
    pass


def _upload_staging_dir() -> Path:
    """Directory holding encrypted blobs awaiting chunk upload.

    Under the console config dir so it survives restarts but never leaves
    this machine: ``<config>/talk_uploads/<id>.enc`` + ``<id>.json`` sidecar
    (ext/title/total).  Plaintext audio is never staged — only ciphertext.
    """
    override = os.environ.get("ICOURSE_WEB_CONFIG_DIR", "").strip()
    base = Path(override).expanduser() if override else default_config_dir()
    directory = base / "talk_uploads"
    directory.mkdir(parents=True, exist_ok=True)
    return directory


class TalkUploadQueue:
    """One background worker pushing encrypted chunks with resume + retry.

    Why this exists: a 100 MB+ recording cannot be PUT in one request on a
    home uplink — GitHub's write times out (``GitHub API 0``) and the old
    synchronous handler turned that into a dead ``failed/upload`` row with
    no way forward.  The queue instead:

    - stages the ciphertext on local disk (never the plaintext),
    - pushes ≤4 MiB chunks with a bounded retry budget and records
      each confirmed chunk in the DB,
    - survives console restarts (staging dir + DB resume the same queue),
    - only dispatches the workflow after the manifest lands, so the runner
      never sees a half upload.
    """

    def __init__(self, store: TalkStore, make_client,
                 max_workers: int = 1):
        self._store = store
        self._make_client = make_client
        self._max_workers = max(1, max_workers)
        self._lock = threading.RLock()
        self._intake_lock = threading.Lock()
        self._queued: list[str] = []
        self._active: set[str] = set()
        self._phases: dict[str, tuple[str, int, int]] = {}
        self._stopping = threading.Event()
        self._paused: set[str] = set()
        self.directory = store.directory.parent / "talk_uploads"

    # ── intake ──────────────────────────────────────────────────────
    def enqueue_blob(self, encrypted: bytes, ext: str, title: str,
                     audio_bytes: int, upload_token: str = "") -> dict:
        # An intake retry may overlap a request whose HTTP receipt was lost.
        # Serialize registration + staging so it cannot replace active chunks.
        with self._intake_lock:
            created = self._store.create_audio_talk(title, ext, audio_bytes, "", 0, upload_token)
            talk_id = created["id"]
            if created["status"] in {"ready", "transcribing", "transcribed", "dispatching", "summarizing", "paused"} or (
                self.directory / f"{talk_id}.enc"
            ).is_file():
                return {**created, **self.describe(talk_id), "upload_progress": self._store.upload_progress(talk_id)}
            try:
                chunk_bytes = talk_upload_chunk_bytes(len(encrypted))
                total = self.stage_blob(talk_id, encrypted, ext, title, chunk_bytes)
            except OSError:
                self._store.set_status(talk_id, "failed", "本地保存录音失败，请检查磁盘空间并重新上传", "upload")
                raise
            self._store.note_audio_pushed(talk_id, audio_bytes, talk_audio_remote_path(talk_id, ext))
            self._store.bump_upload_attempts(talk_id)
            self._store.set_upload_layout(talk_id, chunk_bytes, total)
            self.submit(talk_id)
            item = self._store.get_talk(talk_id)
            return {**item, **self.describe(talk_id), "upload_progress": self._store.upload_progress(talk_id)}

    def stage_blob(self, talk_id: str, encrypted: bytes,
                   ext: str, title: str, chunk_bytes: int = TALK_AUDIO_CHUNK_BYTES) -> int:
        """Persist ciphertext + sidecar; returns the chunk count."""
        directory = self.directory
        directory.mkdir(parents=True, exist_ok=True)
        temporary = directory / f"{talk_id}.enc.tmp"
        temporary.write_bytes(encrypted)
        temporary.replace(directory / f"{talk_id}.enc")
        total = max(1, (len(encrypted) + chunk_bytes - 1) // chunk_bytes)
        (directory / f"{talk_id}.json").write_text(
            json.dumps({"ext": ext, "title": title, "total": total,
                        "bytes": len(encrypted)}, ensure_ascii=False),
            encoding="utf-8",
        )
        return total

    def staged_blob(self, talk_id: str) -> bytes | None:
        path = self.directory / f"{talk_id}.enc"
        try:
            return path.read_bytes()
        except OSError:
            return None

    def drop_staging(self, talk_id: str) -> None:
        directory = self.directory
        directory.mkdir(parents=True, exist_ok=True)
        for suffix in (".enc", ".json"):
            try:
                (directory / f"{talk_id}{suffix}").unlink()
            except OSError:
                pass

    def pending_staged_ids(self) -> list[str]:
        try:
            return sorted(
                path.name[:-4] for path in self.directory.glob("*.enc")
            )
        except OSError:
            return []

    # ── scheduling ──────────────────────────────────────────────────
    def submit(self, talk_id: str, *, pending_only: bool = False) -> bool:
        """Queue a talk for background upload.  False if already queued."""
        with self._lock:
            if talk_id in self._queued or talk_id in self._active:
                self._pump_locked()
                return False
            item = self._store.get_talk(talk_id)
            if not item or (pending_only and item["status"] not in {"uploading", "dispatching"}):
                return False
            self._paused.discard(talk_id)
            self._queued.append(talk_id)
            self._pump_locked()
            return True

    def is_active(self, talk_id: str) -> bool:
        with self._lock:
            return talk_id in self._active or talk_id in self._queued

    def describe(self, talk_id: str) -> dict:
        with self._lock:
            if talk_id in self._queued:
                return {"queue_state": "queued", "queue_position": self._queued.index(talk_id) + 1,
                        "upload_phase": "queued"}
            active = talk_id in self._active
            phase, index, attempt = self._phases.get(talk_id, ("connecting" if active else "", 0, 0))
            if active and talk_id in self._paused:
                phase = "pausing"
            return {"queue_state": "active" if active else "", "queue_position": 0,
                    "upload_phase": phase, "upload_index": index, "upload_retry": attempt}

    def _set_phase(self, talk_id: str, phase: str, index: int = 0, retry: int = 0) -> None:
        with self._lock:
            self._phases[talk_id] = (phase, index, retry)

    def pause(self, talk_id: str) -> bool:
        with self._lock:
            item = self._store.get_talk(talk_id)
            if not item or item["status"] != "uploading":
                return False
            self._paused.add(talk_id)
            if talk_id in self._queued:
                self._queued.remove(talk_id)
            self._store.set_status(talk_id, "paused")
            return True

    def _check_running(self, talk_id: str) -> None:
        if self._stopping.is_set() or talk_id in self._paused:
            raise InterruptedError("任务已暂停，已完成分片会保留")

    def _pump_locked(self) -> None:
        while not self._stopping.is_set() and self._queued and len(self._active) < self._max_workers:
            # Bound the whole upload → cloud pipeline, not just chunk PUTs.
            rows = {row["id"]: row for row in self._store.list_talks()}
            cloud_states = {"dispatching", "transcribing", "summarizing"}
            reserved = sum(row["source"] == "upload" and row["status"] in cloud_states
                           for row in rows.values())
            reserved += sum(rows.get(talk_id, {}).get("status") not in cloud_states
                            for talk_id in self._active)
            index = 0
            if reserved >= 2:
                # A dispatch interrupted by app exit already owns a cloud slot.
                # Resume it even when new uploads must wait for a free slot.
                index = next((i for i, talk_id in enumerate(self._queued)
                              if rows.get(talk_id, {}).get("status") == "dispatching"), -1)
                if index < 0:
                    break
            talk_id = self._queued.pop(index)
            self._active.add(talk_id)
            thread = threading.Thread(
                target=self._run, args=(talk_id,),
                name=f"talk-upload-{talk_id}", daemon=True,
            )
            thread.start()

    def resume_pending(self) -> int:
        resumed = 0
        for row in sorted(self._store.list_talks(), key=lambda row: row["created_at"]):
            if row["source"] == "upload" and row["status"] in {"uploading", "dispatching"}:
                resumed += int(self.submit(row["id"], pending_only=True))
        return resumed

    def close(self) -> None:
        self._stopping.set()

    def preflight(self, client) -> str:
        branch = client.default_branch()
        if not client.workflow_file_on_ref(TALK_TRANSCRIBE_WORKFLOW, branch):
            raise TalkTranscribeError(
                f"云端转写尚未部署到 {branch}，请先完成讲座工作流部署；录音已保留，可稍后重试"
            )
        return branch

    def _retry(self, operation, attempts: int = TALK_CHUNK_ATTEMPTS, delay: float | None = None, *,
               talk_id: str = "", phase: str = "", index: int = 0):
        for attempt in range(attempts):
            if talk_id:
                self._check_running(talk_id)
            if self._stopping.is_set():
                raise InterruptedError("服务正在退出，重启后继续")
            if phase:
                self._set_phase(talk_id, phase, index, attempt)
            try:
                return operation()
            except GitHubAPIError as exc:
                if not exc.retryable or attempt == attempts - 1:
                    raise
                wait_seconds = delay if delay is not None else min(30, 4 * 2**attempt)
                if phase:
                    self._set_phase(talk_id, "retrying", index, attempt + 1)
                remaining = max(wait_seconds, exc.retry_after)
                while remaining > 0:
                    if talk_id:
                        self._check_running(talk_id)
                    interval = min(remaining, 30)
                    if self._stopping.wait(interval):
                        raise InterruptedError("服务正在退出，重启后继续")
                    remaining -= interval

    def _chunk_layout(self, client, item: dict, size: int) -> tuple[int, int]:
        stored = item["upload_chunk_bytes"]
        chunk_bytes = stored or TALK_AUDIO_CHUNK_BYTES
        talk_id = item["id"]
        if not stored and item["upload_total_chunks"] and not item["uploaded_chunks"] and not item["cloud_request_id"]:
            smaller = talk_upload_chunk_bytes(size)
            if smaller < chunk_bytes:
                directory = talk_audio_remote_path(talk_id, item["audio_ext"])
                exists = self._retry(lambda: client.branch_path_exists(TALK_AUDIO_BRANCH, directory),
                                     talk_id=talk_id, phase="connecting")
                total = max(1, (size + smaller - 1) // smaller)
                with self._lock:
                    self._check_running(talk_id)
                    if not exists and self._store.set_upload_layout(talk_id, smaller, total):
                        return smaller, total
        return chunk_bytes, max(1, (size + chunk_bytes - 1) // chunk_bytes)

    def _upload_parts(self, client, talk_id: str, blob: bytes, chunk_bytes: int, total: int) -> None:
        done = self._store.parse_uploaded_chunks(talk_id)
        pending = [index for index in range(1, total + 1) if index not in done]

        def confirm(index):
            self._store.note_chunk_uploaded(talk_id, index, total)
            done.add(index)
            self._set_phase(talk_id, "sending", min(index + 1, total))

        if pending and hasattr(client, "push_recording_parts"):
            self._set_phase(talk_id, "sending", pending[0])
            client.set_timeout(talk_part_timeout(chunk_bytes))
            try:
                client.push_recording_parts(
                    talk_id, blob, chunk_bytes, pending,
                    lambda op: self._retry(op, talk_id=talk_id),
                    lambda: self._check_running(talk_id), confirm,
                )
            except GitHubAPIError as exc:
                if exc.status not in {403, 404, 405, 501}:
                    raise
                # Older or restricted repositories can still use Contents.
            finally:
                client.reset_timeout()
        for index in pending:
            if index in done:
                continue
            self._check_running(talk_id)
            if self._store.get_talk(talk_id) is None:
                raise InterruptedError("录音任务已删除")
            piece = blob[(index - 1) * chunk_bytes:index * chunk_bytes]
            client.set_timeout(talk_part_timeout(len(piece)))
            try:
                self._retry(lambda: client.write_branch_file(
                    TALK_AUDIO_BRANCH, talk_audio_chunk_path(talk_id, index), piece,
                    message=f"talk audio {talk_id} part {index}/{total}"), talk_id=talk_id,
                    phase="sending", index=index)
            finally:
                client.reset_timeout()
            confirm(index)
            self._check_running(talk_id)

    def _run(self, talk_id: str) -> None:
        stage = "upload"
        try:
            self._check_running(talk_id)
            item = self._store.get_talk(talk_id)
            if item is None:
                return
            client = self._make_client()
            try:
                branch = self._retry(lambda: self.preflight(client), talk_id=talk_id, phase="connecting")
            except TalkTranscribeError:
                stage = "dispatch"
                raise
            self._retry(lambda: client.ensure_branch(TALK_AUDIO_BRANCH, default_branch=branch),
                        talk_id=talk_id, phase="connecting")
            blob = self.staged_blob(talk_id)
            if blob is not None:
                chunk_bytes, total = self._chunk_layout(client, item, len(blob))
                self._upload_parts(client, talk_id, blob, chunk_bytes, total)
            manifest_path = talk_audio_manifest_path(talk_id)
            previous = self._retry(lambda: client.read_branch_file(
                TALK_AUDIO_BRANCH, manifest_path), talk_id=talk_id, phase="manifest")
            if blob is not None:
                manifest = build_talk_audio_manifest(
                    talk_id, item["audio_ext"], total, len(blob), title=item["custom_title"])
                manifest["sha256"] = hashlib.sha256(blob).hexdigest()
                # Keep an existing matching manifest byte-for-byte: rename and
                # retries must not invalidate an already completed ASR checkpoint.
                if previous:
                    old = json.loads(previous)
                    if old.get("sha256") == manifest["sha256"]:
                        manifest = old
                self._retry(lambda: client.write_branch_file(
                    TALK_AUDIO_BRANCH, manifest_path,
                    json.dumps(manifest, ensure_ascii=False).encode(),
                    message=f"talk audio {talk_id} manifest"), talk_id=talk_id, phase="manifest")
                self._store.note_audio_pushed(talk_id, len(blob), talk_audio_remote_path(talk_id, item["audio_ext"]))
            elif previous is None:
                raise TalkTranscribeError("本地暂存与云端录音均不存在，请重新选择录音上传")
            stage = "dispatch"
            # Preserve request identity if an accepted dispatch lost its reply.
            with self._lock:
                self._check_running(talk_id)
                request_id = item.get("cloud_request_id") if item["status"] == "dispatching" else ""
                request_id = request_id or self._store.begin_cloud_request(talk_id)
            self._retry(lambda: client.dispatch_workflow(
                TALK_TRANSCRIBE_WORKFLOW, ref=branch,
                inputs={"talk_id": talk_id, "request_id": request_id}),
                TALK_DISPATCH_ATTEMPTS, TALK_DISPATCH_RETRY_SECONDS, talk_id=talk_id)
            self._store.mark_transcribing(talk_id)
            # Retain staged audio until a complete result is safely in SQLite.
        except InterruptedError:
            pass  # durable state is resumed at the next service startup
        except Exception as exc:
            if talk_id not in self._paused:
                self._store.set_status(talk_id, "failed", str(exc), error_stage=stage)
        finally:
            with self._lock:
                if talk_id in self._paused:
                    self._store.set_status(talk_id, "paused")
                self._active.discard(talk_id)
                self._phases.pop(talk_id, None)
                self._pump_locked()


class TalkJobs:
    """Single-background-worker queue so summaries never block the server.

    One shared instance per process also bounds concurrency: at most
    ``max_workers`` summaries run at once, extras fail fast with
    ``TalkBusyError`` so the UI can ask the user to wait instead of
    silently queueing expensive LLM calls.
    """

    def __init__(self, store: TalkStore, max_workers: int = 2):
        self._store = store
        self._max_workers = max(1, max_workers)
        self._lock = threading.RLock()
        self._running: set[str] = set()

    def is_running(self, talk_id: str) -> bool:
        with self._lock:
            return talk_id in self._running

    def submit(self, talk_id: str, title: str, transcript: str, providers: list[dict]) -> bool:
        """Start a background summary.

        Returns True on launch.  Returns False when this talk already has
        a run in flight; raises TalkBusyError when the worker pool is full.
        """
        with self._lock:
            if talk_id in self._running:
                return False
            if len(self._running) >= self._max_workers:
                raise TalkBusyError(
                    f"已有 {self._max_workers} 个讲座正在生成，请稍后再试"
                )
            self._running.add(talk_id)
        with self._store._lock, closing(self._store._connect()) as db, db:
            db.execute("UPDATE talks SET cloud_request_id='' WHERE id=?", (talk_id,))
        self._store.set_status(talk_id, "summarizing")
        def worker() -> None:
            try:
                body, ai_title, model_id = summarize_talk_text(providers, title, transcript)
                self._store.save_summary(talk_id, body, ai_title, model_id)
            except TalkLLMError as exc:
                self._store.set_status(
                    talk_id, "failed", str(exc), error_stage="summarize"
                )
            except Exception as exc:  # never leave a talk stuck mid-flight
                self._store.set_status(
                    talk_id, "failed", f"{type(exc).__name__}: {exc}",
                    error_stage="summarize",
                )
            finally:
                with self._lock:
                    self._running.discard(talk_id)

        thread = threading.Thread(
            target=worker, name=f"talk-summary-{talk_id}", daemon=True
        )
        thread.start()
        return True


def _default_talk_dir() -> Path:
    override = os.environ.get("ICOURSE_WEB_CONFIG_DIR", "").strip()
    if override:
        return Path(override).expanduser() / "library"
    return default_config_dir() / "library"
