"""Bound an Actions check to one immutable discovery and up to four jobs.

Only a boolean is exported to Actions. Queue identities stay encrypted.
Later workflows can prioritize unvisited IDs but must rediscover eligibility.
"""
from __future__ import annotations

from datetime import date, datetime, timezone
import json
import os
import time

from src.runtime.auto_check import course_today
from src.runtime.run_order import rotate_courses

CHECK_META = "subscription_check_round"
MAX_ROUNDS = 4


def due_date(lecture, today):
    try:
        return date.fromisoformat(lecture.get("date") or "") <= today
    except (TypeError, ValueError):
        # Unknown dates can still have a usable recording or transcript.
        return True


class CheckRound:
    def __init__(self, db, reporter):
        self.db = db
        self.reporter = reporter
        self.run_id = os.environ["GITHUB_RUN_ID"]
        self.number = int(os.environ["ICOURSE_CHECK_ROUND"])
        if not 1 <= self.number <= MAX_ROUNDS:
            raise ValueError("无效的订阅轮次")
        self.day = course_today()
        self.deadline = int(os.environ["ICOURSE_JOB_STARTED"]) + 5 * 3600
        previous = json.loads(db.read_meta(CHECK_META) or "{}")
        self.unvisited = {sid for _, sid in previous.get("pending", [])}
        self.last_checkpoint = time.monotonic()
        self.waiting = 0
        self.used = previous["used"] if previous.get("day") == self.day.isoformat() else 0
        self.stalled = 0
        self.pending = []
        self.retried = set()
        if self.number > 1:
            if (previous.get("run_id") != self.run_id or previous.get("round") != self.number - 1
                    or not previous.get("resume")):
                raise ValueError("未找到本次订阅检查的上一轮进度，停止续跑")
            self.stalled = previous["stalled"]
            self.pending = previous["pending"]
            self.retried = set(previous["retries"])
            if previous["day"] != self.day.isoformat():
                self.pending = []

    def limit_reached(self):
        return self.used >= MAX_ROUNDS

    def prioritize(self, queue):
        """Start with untried work, reserving turns for old material checks.

        Previous IDs are only ranking hints for a *fresh* discovery. They
        cannot add old subscriptions or override today's eligibility.
        """
        material = self.db.get_material_waits()
        rank = {cid: i for i, cid in enumerate(dict.fromkeys(cid for cid, _, _ in queue))}
        fresh, revisit = [], []
        for item in queue:
            (revisit if str(item[2]["sub_id"]) in material else fresh).append(item)

        def ordered(items):
            # Retain rotation within each tier. Last time's untouched tail
            # goes first so a short run cannot always visit the same courses.
            ahead, rest = [], []
            for item in sorted(items, key=lambda item: rank[item[0]]):
                (ahead if str(item[2]["sub_id"]) in self.unvisited else rest).append(item)
            return rotate_courses(ahead) + rotate_courses(rest)

        fresh, revisit = ordered(fresh), ordered(revisit)
        result = []
        for turn in range(max((len(fresh) + 7) // 8, (len(revisit) + 1) // 2)):
            result.extend(fresh[turn * 8:turn * 8 + 8])
            result.extend(revisit[turn * 2:turn * 2 + 2])
        self.reporter.info(f"[订阅检查] 常规处理 {len(fresh)} 节，复查材料或超时 {len(revisit)} 节。")
        return result

    def resume_queue(self, subscriptions):
        """Never rescan the catalog or add newly discovered lectures mid-run."""
        queue = []
        allowed = set(subscriptions)
        titles = {}
        for cid, sid in self.pending:
            if cid not in allowed:
                continue
            row = self.db.get_lecture(sid)
            if (not row or row["course_id"] != cid or row["processed_at"]
                    or not due_date(row, self.day)):
                continue
            if row["retry_after"] and row["retry_after"] > time.time():
                continue
            if cid not in titles:
                titles[cid] = (self.db.get_course(cid) or {}).get("title") or cid
            queue.append((cid, titles[cid], {k: row[k] for k in ("sub_id", "sub_title", "date")}))
        return queue

    def _save(self, remaining, completed, failed, *, final=False, resume=False, retries=()):
        state = dict(run_id=self.run_id, round=self.number, day=self.day.isoformat(),
                     used=self.used + 1, stalled=0 if completed else self.stalled + int(final),
                     resume=resume, pending=remaining, retries=sorted(retries),
                     final=final, completed=completed, failed=failed, waiting=self.waiting,
                     remaining=len(remaining), updated_at=datetime.now(timezone.utc).isoformat())
        self.db.write_meta(CHECK_META, json.dumps(state))

    def checkpoint(self, queue, completed, failed, row):
        """Record progress before publishing a note or a periodic failure update."""
        if not (row.get("summary") or "").strip():
            if row.get("error_stage") in {"no_video", "video_access", "video"}:
                self.waiting += 1
            if time.monotonic() - self.last_checkpoint < 600:
                return False
        self.last_checkpoint = time.monotonic()
        remaining = [(cid, str(lec["sub_id"])) for cid, _, lec in queue[completed + failed:]]
        self._save(remaining, completed, failed)
        return True

    def finish(self, queue, completed, failed):
        attempted = completed + failed
        remaining = [(cid, str(lec["sub_id"])) for cid, _, lec in queue[attempted:]]
        # At most one extra attempt for a due transient failure. A missing
        # recording, an isolated worker timeout or a cooling failure can wait
        # for the next daily scan. Always drain untouched work first.
        retries = self.retried.intersection(sid for _, sid in remaining)
        for cid, _, lecture in queue[:attempted]:
            sid = str(lecture["sub_id"])
            row = self.db.get_lecture(sid)
            if (sid not in self.retried and row and not row["processed_at"]
                    and row["error_stage"] in ("summarize", "transcribe")
                    and row["retry_after"] and row["retry_after"] <= time.time()):
                remaining.append((cid, sid))
                retries.add(sid)
        stalled = 0 if completed else self.stalled + 1
        used = self.used + 1
        resume = bool(remaining and stalled < 2 and used < MAX_ROUNDS
                      and self.number < MAX_ROUNDS and course_today() == self.day)
        self._save(remaining, completed, failed, final=True, resume=resume, retries=retries)
        self.reporter.info(f"[订阅检查] 第 {self.number} 轮，生成 {completed} 节，"
                           f"未成功 {failed} 节，队列剩余 {len(remaining)} 节。"
                           + ("发布成功后续跑。" if resume else "本次结束，未完成课次留待下次检查。"))
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print(f"resume={str(resume).lower()}", file=output)
