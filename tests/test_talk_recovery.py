from __future__ import annotations

import asyncio
import base64
import hashlib
import http.client
import importlib.util
import json
import os
import sys
import tempfile
import threading
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from local_web.github_client import GitHubAPIError, GitHubClient, TalkUploadGitHubClient
from local_web.talks import TalkStore, TalkUploadQueue, encrypt_talk_blob, decrypt_talk_blob, summarize_talk_text, TalkLLMError, talk_upload_chunk_bytes
from local_web.talk_cloud import TalkCloudSync
from local_web.state import RuntimeCredentials
from scripts import transcribe_talk as pipeline


class MemoryGitHub:
    def __init__(self):
        self.files = {}
        self.runs = None
        self.dispatches = []
    def default_branch(self): return "main"
    def workflow_file_on_ref(self, *args): return True
    def ensure_branch(self, *args, **kwargs): return "sha"
    def read_branch_file(self, branch, path): return self.files.get(path)
    def branch_path_exists(self, branch, path):
        return any(name.startswith(path + "/") for name in self.files)
    def write_branch_file(self, branch, path, data, message): self.files[path] = data
    def set_timeout(self, timeout): pass
    def reset_timeout(self): pass
    def dispatch_workflow(self, name, **kwargs): self.dispatches.append(kwargs)
    def talk_workflow_run(self, *args): return self.runs


class TalkRecoveryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = TalkStore(Path(self.tmp.name) / "library")
        self.client = MemoryGitHub()
        self.queue = TalkUploadQueue(self.store, lambda: self.client)
        self.item = self.store.create_audio_talk("讲座", "mp3", 0, "")
        self.id = self.item["id"]
        self.credentials = RuntimeCredentials("token", "student", "password")
        self.cloud = TalkCloudSync(self.store, self.queue, lambda: self.client, lambda: self.credentials)

    def test_unexpected_upload_error_is_visible_and_resumable(self):
        self.queue.stage_blob(self.id, b"audio", "mp3", "讲座")
        self.client.ensure_branch = Mock(side_effect=TimeoutError("timeout"))
        self.queue._run(self.id)
        self.assertEqual(self.store.get_talk(self.id)["status"], "failed")
        self.assertEqual(self.store.get_talk(self.id)["error_stage"], "upload")
        self.assertEqual(self.queue.staged_blob(self.id), b"audio")

    def test_no_staging_can_resume_from_cloud_manifest(self):
        self.client.files[f"talk_audio/{self.id}/manifest.json"] = b'{}'
        self.queue._run(self.id)
        self.assertEqual(self.store.get_talk(self.id)["status"], "transcribing")
        self.assertEqual(len(self.client.dispatches), 1)

    def test_legacy_layout_changes_only_before_any_remote_write(self):
        original = b"\x1a\x45\xdf\xa3" + b"webm" * (1024 * 1024)
        blob = encrypt_talk_blob(original, "student", "password")
        for remote_has_first_chunk, expected in ((False, 1024 * 1024), (True, 4 * 1024 * 1024)):
            with self.subTest(remote_has_first_chunk=remote_has_first_chunk):
                item = self.store.create_audio_talk("旧录音", "webm", len(original), "")
                talk_id = item["id"]
                directory = f"talk_audio/{talk_id}"
                total = self.queue.stage_blob(talk_id, blob, "webm", "旧录音")
                self.store.note_chunk_uploaded(talk_id, 0, total)
                if remote_has_first_chunk:
                    self.client.files[f"{directory}/0001.part.enc"] = blob[:expected]
                self.queue._run(talk_id)
                saved = self.store.get_talk(talk_id)
                self.assertEqual(saved["status"], "transcribing")
                self.assertEqual(saved["upload_chunk_bytes"], 0 if remote_has_first_chunk else expected)
                manifest = json.loads(self.client.files[f"{directory}/manifest.json"])
                pipeline.validate_manifest(manifest, talk_id)
                chunks = [self.client.files[f"{directory}/{name}"] for name in manifest["chunks"]]
                self.assertEqual(len(chunks[0]), expected)
                self.assertEqual(hashlib.sha256(b"".join(chunks)).hexdigest(), manifest["sha256"])
                self.assertEqual(decrypt_talk_blob(b"".join(chunks), "student", "password"), original)
                self.assertEqual(self.queue.staged_blob(talk_id), blob)

    def test_git_object_upload_reuses_existing_blob_and_retries_ref_race(self):
        from local_web.talk_git import push_recording_parts
        client = TalkUploadGitHubClient("owner", "repo", "fixture")
        parts = [b"aaaa", b"bbbb"]
        shas = [hashlib.sha1(b"blob 4\0" + part).hexdigest() for part in parts]
        published = []
        def request(path, method):
            if not path.endswith(shas[0]):
                raise GitHubAPIError(404, "missing")
        def api(path, method="GET", payload=None):
            if path.endswith("/blobs"):
                self.assertEqual(base64.b64decode(payload["content"]), parts[1])
                return {"sha": shas[1]}
            if method == "GET":
                return {"tree": {"sha": "base"}}
            if path.endswith("/trees"):
                for entry in payload["tree"]:
                    index = int(entry["path"].split("/")[-1][:4])
                    self.assertEqual(entry["sha"], shas[index - 1])
            if method == "PATCH":
                self.assertFalse(payload["force"])
                published.append(payload["sha"])
                if len(published) == 1:
                    raise GitHubAPIError(422, "not fast forward")
            return {"sha": "new"}
        confirmed = []
        with patch.object(client, "_request", side_effect=request), patch.object(client, "_json", side_effect=api), \
                patch.object(client, "get_branch_sha", side_effect=["first", "other", "other", "merged"]), \
                patch.object(self.queue._stopping, "wait", return_value=False):
            push_recording_parts(client, "t1", b"".join(parts), 4, [1, 2], self.queue._retry,
                                 lambda: None, confirmed.append)
        self.assertCountEqual(confirmed, [1, 2])
        self.assertEqual(len(published), 3)

    def test_rejected_blob_does_not_hide_or_publish_unverified_bytes(self):
        from local_web.talk_git import push_recording_parts
        client = TalkUploadGitHubClient("owner", "repo", "fixture")
        good_sha = hashlib.sha1(b"blob 1\0a").hexdigest()
        confirmed, trees = [], []
        def head(path, method):
            if not path.endswith(good_sha):
                raise GitHubAPIError(404, "missing")
        def api(path, method="GET", payload=None):
            if path.endswith("/blobs"):
                return {"sha": "wrong"}
            if method == "GET":
                return {"tree": {"sha": "base"}}
            if path.endswith("/trees"):
                trees.append(payload["tree"])
            return {"sha": "new"}
        with patch.object(client, "_request", side_effect=head), patch.object(client, "_json", side_effect=api), \
                patch.object(client, "get_branch_sha", return_value="parent"):
            with self.assertRaisesRegex(GitHubAPIError, "校验值"):
                push_recording_parts(client, "t1", b"ab", 1, [1, 2], lambda op: op(),
                                     lambda: None, confirmed.append)
        self.assertEqual(confirmed, [1])
        self.assertEqual([row["sha"] for row in trees[0]], [good_sha])

    def test_partial_git_push_resumes_remaining_parts_via_contents_api(self):
        blob = b"z" * (8 * 1024 * 1024)
        total = self.queue.stage_blob(self.id, blob, "mp3", "讲座")
        def partial(talk_id, data, size, pending, retry, check, confirm):
            self.client.files[f"talk_audio/{talk_id}/0001.part.enc"] = data[:size]
            confirm(1)
            raise GitHubAPIError(405, "Git database unavailable")
        self.client.push_recording_parts = partial
        self.client.write_branch_file = Mock(wraps=self.client.write_branch_file)
        self.queue._run(self.id)
        paths = [call.args[1] for call in self.client.write_branch_file.call_args_list]
        self.assertNotIn(f"talk_audio/{self.id}/0001.part.enc", paths)
        self.assertEqual(self.store.upload_progress(self.id), {"done": total, "total": total})
        self.assertEqual(len(self.client.dispatches), 1)

    def test_adaptive_layout_respects_existing_workflow_limits(self):
        for size, expected in ((147_295_200, 1_310_720), (500 * 1024 * 1024 + 23, 4_194_304)):
            chunk_bytes = talk_upload_chunk_bytes(size)
            self.assertEqual(chunk_bytes, expected)
            self.assertLessEqual((size + chunk_bytes - 1) // chunk_bytes, 128)

    def test_recording_writes_get_full_timeout_on_each_retry(self):
        from curl_cffi import CurlOpt
        from curl_cffi.requests.exceptions import Timeout
        client = TalkUploadGitHubClient("owner", "repo", "fixture")
        client.set_timeout(226)
        ok = types.SimpleNamespace(status_code=200, content=b"ok")
        with patch("curl_cffi.requests.Session") as session, \
                patch.object(self.queue._stopping, "wait", return_value=False):
            send = session.return_value.__enter__.return_value.request
            send.side_effect = [ok, Timeout("Operation timed out"), ok, ok]
            self.assertEqual(client._request("/metadata"), b"ok")
            self.assertEqual(self.queue._retry(
                lambda: client._request("/part", method="PUT", payload={"content": "YQ=="})
            ), b"ok")
            client.reset_timeout()
            self.assertEqual(client._request("/manifest", method="PUT", payload={}), b"ok")
            self.assertEqual(
                [call.kwargs["curl_options"][CurlOpt.TIMEOUT_MS] for call in session.call_args_list],
                [30_000, 226_000, 226_000, 30_000],
            )

    def test_disconnects_during_setup_and_manifest_read_resume(self):
        self.queue.stage_blob(self.id, b"audio", "mp3", "讲座")
        eof = GitHubAPIError(0, "[SSL: UNEXPECTED_EOF_WHILE_READING]")
        self.client.workflow_file_on_ref = Mock(side_effect=[eof, True])
        self.client.ensure_branch = Mock(side_effect=[eof, "sha"])
        self.client.read_branch_file = Mock(side_effect=[eof, None])
        self.client.write_branch_file = Mock(wraps=self.client.write_branch_file)
        with patch.object(self.queue._stopping, "wait", return_value=False) as wait:
            self.queue._run(self.id)
        self.assertEqual(wait.call_count, 3)
        self.assertEqual(self.client.write_branch_file.call_count, 2)
        self.assertEqual(len(self.client.dispatches), 1)
        self.assertEqual(self.store.get_talk(self.id)["status"], "transcribing")

    def test_truncated_put_response_reuses_accepted_blob(self):
        client = GitHubClient("owner", "repo", "token")
        # Git's blob ID for the bytes b"hello\n".
        same = {"sha": "ce013625030ba8dba906f756967f9e9ca394464a"}
        with patch.object(client, "_json", side_effect=[GitHubAPIError(404, "missing"), same]), \
                patch("urllib.request.urlopen") as send, \
                patch.object(self.queue._stopping, "wait", return_value=False):
            send.return_value.__enter__.return_value.read.side_effect = http.client.IncompleteRead(b"")
            self.queue._retry(lambda: client.write_branch_file("talk-audio", "part.enc", b"hello\n", "part"))
            send.assert_called_once()

    def test_startup_only_resumes_incomplete_uploads(self):
        self.store.set_status(self.id, "transcribing")
        self.queue.stage_blob(self.id, b"audio", "mp3", "讲座")
        with patch.object(self.queue, "submit", return_value=True) as submit:
            self.assertEqual(self.queue.resume_pending(), 0)
            submit.assert_not_called()
            self.store.set_status(self.id, "dispatching")
            self.assertEqual(self.queue.resume_pending(), 1)

    def test_deleted_talk_is_not_recreated_by_cloud_save(self):
        self.store.delete_talk(self.id)
        with self.assertRaises(ValueError):
            self.store.save_cloud_result(self.id, "转写", "正文")

    def test_duplicate_sync_preserves_versions_and_newer_manual_note(self):
        request = self.store.begin_cloud_request(self.id)
        data = {"talk_id": self.id, "request_id": request, "status": "ready",
                "transcript": "转写", "summary": "云端正文", "ai_title": "标题", "summary_model": "p/m"}
        self.client.files[f"talk_transcripts/{self.id}.json.enc"] = encrypt_talk_blob(json.dumps(data).encode(), "student", "password")
        self.cloud.sync(self.id)
        self.cloud.sync(self.id)
        self.assertEqual(len(self.store.get_talk(self.id)["versions"]), 1)
        self.store.save_summary(self.id, "人工重新生成", "", "p/m2")
        self.cloud.sync(self.id)
        self.assertEqual(self.store.get_talk(self.id)["summary"], "人工重新生成")

    def test_old_failed_result_does_not_cancel_retry(self):
        self.store.begin_cloud_request(self.id)
        data = {"talk_id": self.id, "request_id": "old", "status": "failed", "error": "old failure"}
        self.client.files[f"talk_transcripts/{self.id}.json.enc"] = encrypt_talk_blob(json.dumps(data).encode(), "student", "password")
        self.assertEqual(self.cloud.sync(self.id)["status"], "dispatching")

    def test_actions_failure_before_script_is_visible(self):
        self.store.begin_cloud_request(self.id)
        self.store.mark_transcribing(self.id)
        self.client.runs = {"status": "completed", "conclusion": "failure"}
        result = self.cloud.sync(self.id)
        self.assertEqual(result["status"], "failed")
        self.assertIn("failure", result["error"])

    def test_workflow_approval_is_visible_and_resumes_without_reupload(self):
        self.store.begin_cloud_request(self.id)
        self.store.mark_transcribing(self.id)
        self.client.runs = {"status": "completed", "conclusion": "action_required"}
        result = self.cloud.sync(self.id)
        self.assertEqual(result["status"], "transcribing")
        self.assertEqual(result["error_stage"], "approval")
        self.client.runs = {"status": "in_progress", "conclusion": None}
        self.assertEqual(self.cloud.sync(self.id)["error_stage"], "")

    def test_generic_security_gate_does_not_match_old_requests(self):
        client = GitHubClient("owner", "repo", "token")
        run = {"display_title": "Transcribe Talk Recording", "conclusion": "action_required",
               "created_at": "2026-09-20T00:00:10Z"}
        with patch.object(client, "_json", return_value={"workflow_runs": [run]}):
            result = client.talk_workflow_run("talk", "request", "2026-09-20T00:00:00+00:00")
            self.assertTrue(result["workflow_approval_required"])
            self.assertIsNone(client.talk_workflow_run("talk", "new", "2026-09-20T00:01:00+00:00"))

    def test_summary_failure_preserves_transcript(self):
        request = self.store.begin_cloud_request(self.id)
        data = {"talk_id": self.id, "request_id": request, "status": "failed", "error": "model offline",
                "error_stage": "summarize", "transcript": "完整转写"}
        self.client.files[f"talk_transcripts/{self.id}.json.enc"] = encrypt_talk_blob(json.dumps(data).encode(), "student", "password")
        self.assertEqual(self.cloud.sync(self.id)["transcript"], "完整转写")
        self.assertEqual(self.store.get_talk(self.id)["error_stage"], "summarize")

    def test_local_summary_interrupted_on_restart_can_retry(self):
        paste = self.store.create_talk("", "转写")
        self.store.set_status(paste["id"], "summarizing")
        self.store.recover_interrupted()
        self.assertEqual(self.store.get_talk(paste["id"])["status"], "failed")

    def test_title_only_is_not_a_note(self):
        with patch("local_web.talks.chat_complete", return_value="# 标题"):
            with self.assertRaises(TalkLLMError):
                summarize_talk_text([{"name": "p", "base_url": "https://example.com", "models": ["model"], "api_key": "key"}], "讲座", "转写")


class CloudPipelineTest(unittest.TestCase):
    def test_full_upload_failure_retry_and_duplicate_run(self):
        """Encrypted real envelope, >1 MB chunk, failed LLM, checkpoint reuse."""
        with tempfile.TemporaryDirectory() as tmp:
            store = TalkStore(Path(tmp) / "library")
            client = MemoryGitHub()
            queue = TalkUploadQueue(store, lambda: client)
            item = store.create_audio_talk("讲座", "mp3", 0, "")
            talk_id = item["id"]
            audio = b"ID3" + b"x" * (5 * 1024 * 1024)
            blob = encrypt_talk_blob(audio, "student", "password")
            queue.stage_blob(talk_id, blob, "mp3", "讲座")
            queue._run(talk_id)
            self.assertEqual(store.get_talk(talk_id)["status"], "transcribing")
            outputs = []
            def write(branch, path, data, message):
                client.files[path] = data
                outputs.append(json.loads(decrypt_talk_blob(data, "student", "password")))
            transcriber = Mock()
            transcriber.transcribe_video.return_value = ("可重用的转写内容", [{"text": "语音"}])
            summarizer = Mock()
            summarizer.summarize.side_effect = RuntimeError("model unavailable")
            asr_module = types.SimpleNamespace(Transcriber=Mock(return_value=transcriber))
            llm_module = types.SimpleNamespace(Summarizer=Mock(return_value=summarizer))
            env = {"TALK_ID": talk_id, "TALK_REQUEST_ID": store.get_talk(talk_id)["cloud_request_id"],
                   "STUID": "student", "UISPSW": "password"}
            with patch.dict(os.environ, env), patch.dict(sys.modules, {"src.ai.transcriber": asr_module, "src.ai.summarizer": llm_module}), patch.object(pipeline, "read_branch_file", client.read_branch_file), patch.object(pipeline, "write_branch_file", write):
                self.assertEqual(pipeline.run(), 1)
                self.assertEqual(outputs[-1]["status"], "failed")
                self.assertEqual(outputs[-1]["transcript"], "可重用的转写内容")
                self.assertEqual(outputs[0]["status"], "summarizing")
                summarizer.summarize.side_effect = None
                summarizer.summarize.return_value = ("# 笔记标题\n\n完整笔记", "p/m")
                self.assertEqual(pipeline.run(), 0)
                self.assertEqual(pipeline.run(), 0)
            self.assertEqual(transcriber.transcribe_video.call_count, 1)
            self.assertEqual(summarizer.summarize.call_count, 2)
            self.assertNotIn("以下是课程", summarizer.summarize.call_args.args[1])
            cloud = TalkCloudSync(store, queue, lambda: client, lambda: RuntimeCredentials("token", "student", "password"))
            self.assertEqual(cloud.sync(talk_id)["summary"], "完整笔记")
            self.assertIsNone(queue.staged_blob(talk_id))
            self.assertEqual(len(store.get_talk(talk_id)["versions"]), 1)

    def test_large_file_uses_raw_contents_api(self):
        with patch.object(pipeline, "_api", return_value=b"large audio") as api:
            with patch.dict(os.environ, {"GITHUB_REPOSITORY": "owner/repo"}):
                self.assertEqual(pipeline.read_branch_file("talk-audio", "part.enc"), b"large audio")
            self.assertTrue(api.call_args.kwargs["raw"])
        gh = GitHubClient("owner", "repo", "token")
        with patch.object(gh, "_json", return_value={"type": "file", "encoding": "none", "content": ""}), patch.object(gh, "_request", return_value=b"large result") as raw:
            self.assertEqual(gh.read_branch_file("talk-audio", "large.enc"), b"large result")
            self.assertEqual(raw.call_args.kwargs["accept"], "application/vnd.github.raw+json")

    def test_invalid_manifest_cannot_escape_audio_directory(self):
        with self.assertRaises(ValueError):
            pipeline.validate_manifest({"talk_id": "t1", "version": 1, "ext": "mp3", "bytes": 42,
                                        "chunks": ["../../secret"]}, "t1")


class TranscriberProcessTest(unittest.TestCase):
    def transcriber(self):
        import array
        numpy = types.SimpleNamespace(float32="float32", frombuffer=lambda data, dtype: array.array("f", data))
        with patch.dict(sys.modules, {"numpy": numpy, "sherpa_onnx": types.ModuleType("sherpa_onnx")}):
            spec = importlib.util.spec_from_file_location("test_transcriber_runtime", Path("src/ai/transcriber.py"))
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
        obj = module.Transcriber()
        obj._init = lambda: None
        obj._reset_vad = lambda: None
        obj._vad = Mock()
        obj._vad.empty.return_value = True
        return obj

    def test_stalled_process_has_a_real_deadline(self):
        import time
        obj = self.transcriber()
        start = time.monotonic()
        with self.assertRaises(TimeoutError):
            obj._transcribe_with_inline_ffmpeg([sys.executable, "-c", "import time; time.sleep(20)"], timeout=0.2)
        self.assertLess(time.monotonic() - start, 3)

    def test_nonzero_decoder_exit_never_counts_as_success(self):
        obj = self.transcriber()
        with self.assertRaises(RuntimeError):
            obj._transcribe_with_inline_ffmpeg([sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'\\0'*64000); sys.exit(7)"], timeout=3)

    def test_unaligned_read_and_final_flush_are_preserved(self):
        obj = self.transcriber()
        blocks = iter([b"\0", b"\0\0\0", b"", b"\0\0\0\0", b"", b""])
        obj._consume_pcm_stream(lambda n: next(blocks), lambda: True, lambda: b"", lambda: 0, 3)
        self.assertEqual(obj._last_duration, 2 / 16000)
