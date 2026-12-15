"""Offline integration coverage for serialized subscription jobs."""
import json
import time
from unittest.mock import Mock

import pytest

import main
from scripts.merge_db import merge
from src.data.database import Database
from src.data.sharder import reassemble_database, shard_database
from src.runtime import config, lecture_process
from src.runtime.check_round import CheckRound, CHECK_META


@pytest.fixture
def check(tmp_path, monkeypatch):
    db = Database(str(tmp_path / 'job.db'))
    client = Mock()
    client.check_alive.return_value = True

    def detail(cid):
        return dict(title='课程' + cid, teacher='老师', lectures=[
            dict(sub_id=cid + str(i), sub_title=str(i), date=day, has_playback=True)
            for i, day in enumerate(['2099-01-01', '2020-01-03', '2020-01-02', '2020-01-01'])])

    client.get_course_detail.side_effect = detail
    monkeypatch.setattr(config, 'COURSE_IDS', ['a', 'b', 'a'])
    monkeypatch.setattr(config, 'LECTURE_ORDER', 'oldest')
    monkeypatch.setattr(config, 'AUTO_CHECK_ENABLED', False)
    monkeypatch.setattr(config, 'AUTO_CHECK_PAUSES', {})
    monkeypatch.setattr(main, 'Database', lambda: db)
    monkeypatch.setattr(main, 'login_with_retry', Mock())
    monkeypatch.setattr(main, 'ICourseClient', lambda *_: client)
    monkeypatch.setattr(main, '_crawl_semester_catalog', Mock())
    monkeypatch.setenv('GITHUB_OUTPUT', str(tmp_path / 'output'))
    monkeypatch.setenv('GITHUB_RUN_ID', '54321')
    monkeypatch.setenv('ICOURSE_JOB_STARTED', str(int(time.time())))
    monkeypatch.setenv('ICOURSE_CHECK_ROUND', '1')
    monkeypatch.setenv('PUBLISH_NOTE_PROGRESS', '0')
    yield db, client
    db.conn.close()


def ids(queue):
    return [row['sub_id'] for _, _, row in queue]


def test_real_rotation_and_clock_stop_then_resume_without_rescan(check, monkeypatch, tmp_path):
    db, client = check
    clock = [time.time()]
    monkeypatch.setattr(lecture_process.time, 'time', lambda: clock[0])
    monkeypatch.setattr(lecture_process, 'session_payload', lambda _: {})
    done = []

    def worker(payload, timeout):
        sid = payload['lecture']['sub_id']
        done.append(sid)
        db.update_summary(sid, '课堂笔记', 'test')
        if len(done) == 3:
            clock[0] += 18001
        return 0

    monkeypatch.setattr(lecture_process, 'run_lecture_process', worker)
    main.run()
    assert done == ['a3', 'a2', 'b3']
    assert (tmp_path / 'output').read_text() == 'resume=true\n'
    state = json.loads(db.read_meta(CHECK_META))
    assert state['pending'] == [['b', 'b2'], ['a', 'a1'], ['b', 'b1']]
    assert db.get_lecture('a0')  # future rows still block premature end-of-term retirement
    client.get_course_detail.reset_mock()
    main._crawl_semester_catalog.reset_mock()
    db.insert_lecture('later', 'a', '另一次发现', '2020-02-01')
    db.mark_processed('a1')
    monkeypatch.setenv('ICOURSE_CHECK_ROUND', '2')
    monkeypatch.setenv('ICOURSE_JOB_STARTED', str(int(clock[0])))
    main.run()
    assert done[3:] == ['b2', 'b1']
    assert (tmp_path / 'output').read_text().endswith('resume=false\n')
    client.get_course_detail.assert_not_called()
    main._crawl_semester_catalog.assert_not_called()


def test_only_owning_final_publish_transfers_queue_and_drops_unsubscribed(check, monkeypatch, tmp_path):
    db, client = check
    queue = main._enumerate_lectures(client, db, Mock())
    CheckRound(db, Mock()).finish(queue, 0, 0)
    remote = Database(str(tmp_path / 'remote.db'))
    try:
        merge(db.db_path, remote.db_path)
        assert remote.read_meta(CHECK_META) is None
        monkeypatch.setenv('PUBLISH_CHECK_ROUND', '1')
        merge(db.db_path, remote.db_path)
        assert remote.read_meta(CHECK_META) == db.read_meta(CHECK_META)
        monkeypatch.setenv('ICOURSE_CHECK_ROUND', '2')
        second = CheckRound(remote, Mock())
        assert ids(second.resume_queue(['a'])) == ['a3', 'a2', 'a1']
        monkeypatch.setenv('GITHUB_RUN_ID', 'other')
        with pytest.raises(ValueError, match='上一轮进度'):
            CheckRound(remote, Mock())
    finally:
        remote.conn.close()


def test_two_stalled_rounds_and_four_round_limit(check, monkeypatch):
    db, client = check
    queue = main._enumerate_lectures(client, db, Mock())
    for number in (1, 2):
        monkeypatch.setenv('ICOURSE_CHECK_ROUND', str(number))
        batch = CheckRound(db, Mock())
        batch.finish(queue, 0, 0)
        assert json.loads(db.read_meta(CHECK_META))['resume'] == (number == 1)
    for number in (1, 2):
        monkeypatch.setenv('ICOURSE_CHECK_ROUND', str(number))
        batch = CheckRound(db, Mock())
        batch.finish(queue, 1, 0)
        assert json.loads(db.read_meta(CHECK_META))['resume'] == (number == 1)
    monkeypatch.setenv('ICOURSE_CHECK_ROUND', '1')
    main.run()
    main.login_with_retry.assert_not_called()


def test_only_due_transient_failures_can_retry_once(check, monkeypatch):
    db, client = check
    queue = main._enumerate_lectures(client, db, Mock())
    for sid, stage in zip(ids(queue), ('no_video', 'video_access', 'video', 'process_timeout', 'transcribe', 'summarize')):
        db.update_error(sid, stage, '失败')
    with db.conn:
        db.conn.execute("UPDATE lectures SET retry_after=1 WHERE error_stage='transcribe'")
    CheckRound(db, Mock()).finish(queue, 0, len(queue))
    monkeypatch.setenv('ICOURSE_CHECK_ROUND', '2')
    second = CheckRound(db, Mock())
    retry = second.resume_queue(['a', 'b'])
    assert ids(retry) == ['a1']
    second.finish(retry, 0, 1)
    assert not json.loads(db.read_meta(CHECK_META))['resume']


def test_manual_order_still_includes_future_and_has_no_deadline(check, monkeypatch):
    db, client = check
    monkeypatch.delenv('ICOURSE_CHECK_ROUND')
    assert ids(main._enumerate_lectures(client, db, Mock(), force_video_recheck=True)) == [
        'a3', 'a2', 'b3', 'b2', 'a1', 'a0', 'b1', 'b0']


def test_continuation_survives_encrypted_shards_and_ends_at_midnight(check, monkeypatch, tmp_path):
    from datetime import timedelta
    from src.runtime import check_round

    db, client = check
    queue = main._enumerate_lectures(client, db, Mock())
    first = CheckRound(db, Mock())
    first.finish(queue, 1, 0)
    output = tmp_path / 'encrypted'
    index = shard_database(db.db_path, str(output), 'synthetic-password')
    restored = tmp_path / 'restored.db'
    reassemble_database(index, str(output / 'shards'), str(restored), 'synthetic-password')
    second = Database(str(restored))
    try:
        monkeypatch.setenv('ICOURSE_CHECK_ROUND', '2')
        assert ids(CheckRound(second, Mock()).resume_queue(['a', 'b'])) == ids(queue)[1:]
        monkeypatch.setattr(check_round, 'course_today', lambda: first.day + timedelta(days=1))
        next_day = CheckRound(second, Mock())
        assert not next_day.resume_queue(['a', 'b'])
        assert not next_day.limit_reached()
    finally:
        second.conn.close()
