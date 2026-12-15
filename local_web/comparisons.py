"""Independent, exact-model note comparisons using one immutable prompt."""
from __future__ import annotations

from copy import deepcopy
import threading
import time
import uuid

from .github_client import GitHubAPIError
from .talks import complete_talk, split_summary_output


class ComparisonJobs:
    def __init__(self):
        self._lock = threading.RLock()
        self._jobs = {}
        self._slots = threading.Semaphore(2)
        self._stopping = False
        self._stop = threading.Event()

    def list(self, source, source_id):
        with self._lock:
            return deepcopy(self._jobs.get((source, source_id), []))

    def is_running(self, source, source_id):
        return any(row["status"] in {"queued", "running"} for row in self.list(source, source_id))

    def submit(self, source, source_id, providers, system, user, save, *, cloud=None):
        with self._lock:
            if self._stopping or self.is_running(source, source_id):
                raise ValueError("这篇笔记已有对比任务，请等待完成")
            rows = [{"id": uuid.uuid4().hex, "provider": p["name"], "model": p["models"][0],
                     "status": "queued", "error": "", "target": "cloud" if cloud else "local"} for p in providers]
            chosen = {(row["provider"], row["model"]) for row in rows}
            previous = self._jobs.get((source, source_id), [])
            self._jobs[(source, source_id)] = [row for row in previous
                                             if (row["provider"], row["model"]) not in chosen] + rows
            threading.Thread(target=self._run, args=(rows, providers, system, user, save, cloud, source_id),
                             name="note-compare", daemon=True).start()
            return deepcopy(rows)

    def _run(self, rows, providers, system, user, save, cloud, source_id):
        while not self._slots.acquire(timeout=0.2):
            if self._stopping:
                return
        try:
            self._run_models(rows, providers, system, user, save, cloud, source_id)
        finally:
            self._slots.release()

    def _cloud_model(self, client, source_id, row, sync):
        client.dispatch_workflow("single_run.yml", ref="main", inputs={
            "resummarize_sub_ids": source_id, "comparison_id": row["id"],
            "summary_provider": row["provider"], "summary_model": row["model"],
        })
        # Never redispatch a billable request after a lost poll.
        deadline = time.monotonic() + 6 * 3600
        visibility_deadline = time.monotonic() + 300
        while time.monotonic() < deadline and not self._stop.is_set():
            try:
                run = client.comparison_run(row["id"])
            except GitHubAPIError as exc:
                if not exc.retryable:
                    raise
                run = None
            if not run and time.monotonic() >= visibility_deadline:
                raise ValueError("未能确认云端任务状态，请先检查运行记录，避免重复计费")
            if run:
                visibility_deadline = time.monotonic() + 300
                with self._lock:
                    row["run_id"] = run["id"]
                if run.get("status") == "completed":
                    if run.get("conclusion") != "success":
                        raise ValueError(f"云端盲测任务 {run['id']} 未成功（{run.get('conclusion')}），请查看运行记录")
                    try:
                        sync()
                    except Exception:
                        with self._lock:
                            row["sync_pending"] = True
                        return
                    return
            self._stop.wait(8)
        raise ValueError("云端任务可能仍在执行，请先检查运行记录，避免重复计费")

    def _run_models(self, rows, providers, system, user, save, cloud, source_id):
        # Each provider has exactly one selected model. Recovery may retry that
        # model, but can never silently substitute a different comparison entry.
        for row, provider in zip(rows, providers):
            with self._lock:
                if self._stopping:
                    row["status"] = "cancelled"
                    continue
                row["status"] = "running"
            try:
                if cloud:
                    self._cloud_model(cloud, source_id, row, save)
                    with self._lock:
                        row["status"] = "completed"
                    continue
                raw, model = complete_talk([provider], system, user)
                title, body = split_summary_output(raw)
                with self._lock:
                    if self._stopping:
                        row["status"] = "cancelled"
                        continue
                    save(body, title, model)
                    row["status"] = "completed"
            except Exception as exc:
                with self._lock:
                    row["status"] = "failed"
                    key = provider.get("api_key")
                    row["error"] = (str(exc).replace(key, "[已隐藏]") if key else str(exc))[:1500]

    def close(self):
        self._stop.set()
        with self._lock:
            self._stopping = True
            for rows in self._jobs.values():
                for row in rows:
                    if row["status"] == "queued":
                        row["status"] = "cancelled"
