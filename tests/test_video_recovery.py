"""Availability failures must not strand lectures or persist partial transcripts."""
import json
import sqlite3
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

import main
from src.api.icourse import ICourseClient, VideoAccessError, VideoLookupError, VideoNotReadyError
from src.data.database import Database
from src.data.sharder import shard_database, reassemble_database
from src.pipeline.lecture_runner import LectureRunner
from src.runtime import config
from src.runtime.scheduler import AudioDownloader
from scripts.merge_db import merge


def client(info, detail=None):
    value = ICourseClient(Mock())
    value.get_sub_info = Mock(return_value=info)
    value.get_sub_detail = Mock(return_value=detail or {})
    value.sign_video_url = Mock(side_effect=lambda url, now: url)
    return value


@pytest.mark.parametrize('source', [
    {'video_list': [{'preview_url': 'https://cdn.example/lecture.MP4?token=abc'}]},
    {'video_list': json.dumps({'1': {'preview_url': '//cdn.example/lecture.MP4?token=abc'}})},
    {'playurl': ['https://cdn.example/lecture.MP4?token=abc']},
    {'content': json.dumps({'playback': [{'url': 'https://cdn.example/lecture.MP4?token=abc'}]})},
])
def test_video_query_list_and_json_variants(source):
    value = client(dict(source, now='invalid-clock'))
    assert value.get_video_url('1', '10') == 'https://cdn.example/lecture.MP4?token=abc'
    value.sign_video_url.assert_called_once_with('https://cdn.example/lecture.MP4?token=abc', now=None)
    value.get_sub_detail.assert_not_called()


def test_permission_denial_is_explicit_and_never_signed():
    value = client({'can_watch': False, 'watch_rule': 'not_student',
                    'content': {'playback': {'url': 'https://cdn.example/lecture.mp4'}}})
    with pytest.raises(VideoAccessError, match='未选'):
        value.get_video_url('1', '10')
    value.get_sub_detail.assert_not_called()
    value.sign_video_url.assert_not_called()


def test_empty_sources_differ_from_failed_metadata():
    value = client({'video_list': {'now': 123}, 'playurl': {'now': 123},
                    'content': {'process_type': 'processing', 'playback': []}})
    with pytest.raises(VideoNotReadyError, match='处理中'):
        value.get_video_url('1', '10')
    value.get_sub_info.side_effect = ValueError('secret signed URL must not be logged')
    value.get_sub_detail.side_effect = RuntimeError('private-cookie')
    with pytest.raises(VideoLookupError) as error:
        value.get_video_url('1', '10')
    assert 'secret' not in str(error.value) and 'private-cookie' not in str(error.value)
    assert 'ValueError' in str(error.value)


def test_detail_can_recover_a_transient_info_failure():
    value = client({}, {'content': {'playback': {'url': 'https://cdn.example/lecture.mp4'}}})
    value.get_sub_info.side_effect = TimeoutError()
    assert value.get_video_url('1', '10') == 'https://cdn.example/lecture.mp4'


def test_audio_spawn_preserves_failure_and_does_not_refetch(tmp_path):
    downloader = AudioDownloader(str(tmp_path), max_concurrent=1)
    value = SimpleNamespace(get_video_url=Mock(side_effect=VideoAccessError('未选课')))
    downloader.schedule(value, '1', '10')
    with pytest.raises(VideoAccessError):
        downloader.get('10', timeout=2)
    downloader.schedule(value, '1', '10')
    with pytest.raises(VideoAccessError):
        downloader.get('10', timeout=2)
    assert value.get_video_url.call_count == 1
    downloader.release('10')
    value.get_video_url = Mock(return_value=None)
    downloader.schedule(value, '1', '11')
    assert downloader.get('11', timeout=2) is None
    downloader.release('11')


@pytest.fixture
def db(tmp_path):
    value = Database(str(tmp_path / 'course.db'))
    value.upsert_course('1', '课程', '老师')
    value.insert_lecture('10', '1', '第一课', '2026-09-11')
    yield value
    value.conn.close()


@pytest.mark.parametrize('paused', [True, False])
@pytest.mark.parametrize('stage', ['no_video', 'video', 'video_access', 'process_timeout'])
def test_unavailable_backlog_retries_on_every_check(db, monkeypatch, paused, stage):
    monkeypatch.setattr(config, 'COURSE_IDS', ['1'])
    monkeypatch.setattr(config, 'AUTO_CHECK_PAUSES', {'1': 'paused'} if paused else {})
    monkeypatch.setattr(config, 'LECTURE_ORDER', 'api')
    with db.conn:
        db.conn.execute("UPDATE lectures SET error_stage=?, error_count=78, retry_after=2000000000", (stage,))
    if paused:
        db.write_meta('auto_check_pause_scans', '{"1":"paused"}')
    value = Mock()
    value.check_alive.return_value = True
    value.get_course_detail.return_value = {'title':'课程', 'teacher':'老师', 'lectures':[
        {'sub_id':'10', 'sub_title':'第一课', 'date':'2026-09-11', 'has_playback':True}]}
    assert [row[2]['sub_id'] for row in main._enumerate_lectures(value, db, Mock())] == ['10']
    db.update_error('10', stage, '来源仍不可用')
    assert db.get_lecture('10')['retry_after'] is None
    assert db.get_exhausted_sub_ids('1') == set()
    assert [row['sub_id'] for row in db.get_unprocessed_lectures('1')] == ['10']
    assert [row[2]['sub_id'] for row in main._enumerate_lectures(value, db, Mock())] == ['10']
    db.update_error('10', stage, '来源仍不可用')
    assert [row[2]['sub_id'] for row in main._enumerate_lectures(value, db, Mock())] == ['10']


@pytest.mark.parametrize('stage', ['no_video', 'video', 'video_access', 'process_timeout'])
def test_opening_legacy_database_clears_waits_and_preserves_checkpoints(db, stage):
    db.update_error('10', stage, '来源仍不可用')
    db.update_transcript('10', '已保存的转录')
    db.update_ppt_warning('10', '课件暂不可读')
    with db.conn:
        db.conn.execute("UPDATE lectures SET error_count=78, retry_after=2000000000 WHERE sub_id='10'")
    reopened = Database(db.db_path)
    try:
        row = reopened.get_lecture('10')
        assert row['retry_after'] is None
        assert (row['error_stage'], row['error_count']) == (stage, 78)
        assert row['transcript'] == '已保存的转录' and row['ppt_warning'] == '课件暂不可读'
        assert [lecture['sub_id'] for lecture in reopened.get_unprocessed_lectures('1')] == ['10']
    finally:
        reopened.conn.close()


def make_runner(db, error, segments, duration=3600):
    downloader = Mock()
    downloader.get.side_effect = error
    value = LectureRunner(SimpleNamespace(get_transcript_segments=lambda _:segments,
        get_recording_duration=lambda *_:{'seconds':duration, 'source':'sub-info.video_duration_seconds'} if duration else None), db,
        SimpleNamespace(audio_downloader=downloader), Mock(), Mock(), Mock())
    return value


def full_segments():
    return [{'start_ms':n*60000, 'end_ms':(n+1)*60000, 'text':'课堂完整文字内容' * 10} for n in range(60)]


def test_restricted_video_uses_checked_official_text_with_asr_preferred(db, monkeypatch):
    monkeypatch.setattr(config, 'USE_OFFICIAL_TRANSCRIPT', False)
    value = make_runner(db, VideoAccessError('未选课'), full_segments())
    text, segments = value._get_transcript(db.get_lecture('10'), '1', '10')
    assert text and len(segments) == 60
    assert db.get_lecture('10')['transcript'] == text
    value._transcriber.transcribe_tail.assert_not_called()


@pytest.mark.parametrize('kind', ['empty','blank','short','tail','head','gap'])
def test_recovery_uses_any_nonempty_official_text(db, monkeypatch, kind):
    monkeypatch.setattr(config, 'USE_OFFICIAL_TRANSCRIPT', False)
    segments = full_segments()
    duration = 3600
    if kind == 'empty': segments = []
    if kind == 'blank': segments = [{**s, 'text':''} for s in segments]
    if kind == 'short': segments = [{'start_ms':0,'end_ms':0,'text':'平台仅提供这段文字'}]
    if kind == 'tail': segments = segments[:30]
    if kind == 'head': segments = segments[10:]
    if kind == 'gap': segments = segments[:10] + segments[35:]
    value = make_runner(db, VideoAccessError('未选课'), segments, duration)
    text, _ = value._get_transcript(db.get_lecture('10'), '1', '10')
    row = db.get_lecture('10')
    if kind in ('empty','blank'):
        assert text is None and not row['transcript'] and row['error_stage'] == 'video_access'
        assert row['retry_after'] is None
    else:
        assert text == ' '.join(s['text'] for s in segments) and row['transcript_source'] == 'official'


def test_api_failure_can_recover_with_independently_verified_official_text(db, monkeypatch):
    monkeypatch.setattr(config, 'USE_OFFICIAL_TRANSCRIPT', False)
    value = make_runner(db, VideoLookupError('临时异常'), full_segments())
    assert value._get_transcript(db.get_lecture('10'), '1', '10')[0]
    assert db.get_lecture('10')['transcript_source'] == 'official'


def test_legacy_waiting_times_do_not_return_from_shards_and_merge(db, tmp_path):
    db.update_error('10', 'no_video', '等待发布')
    db.update_recording_duration('10', 3600, 'sub-info.video_duration_seconds')
    db.update_ppt_warning('10', '课件清单读取失败（TimeoutError）')
    with db.conn:
        db.conn.execute("UPDATE lectures SET retry_after=2000000000 WHERE sub_id='10'")
    directory = tmp_path / 'shards'
    index = shard_database(db.db_path, str(directory), 'synthetic-password')
    restored = tmp_path / 'restored.db'
    reassemble_database(index, str(directory / 'shards'), str(restored), 'synthetic-password')
    with sqlite3.connect(restored) as conn:
        assert conn.execute('SELECT retry_after FROM lectures').fetchone()[0] == 2000000000
    # Exercise both existing-row merges and inserts from old snapshots.
    db.insert_lecture('11', '1', '第二课', '2026-09-18')
    db.update_error('11', 'video_access', '等待权限')
    with db.conn:
        db.conn.execute("UPDATE lectures SET retry_after=2000000000 WHERE sub_id='11'")
    merge(db.db_path, str(restored))
    with sqlite3.connect(restored) as conn:
        assert conn.execute('SELECT sub_id, retry_after FROM lectures ORDER BY sub_id').fetchall() == [('10', None), ('11', None)]
    db.update_transcript('10', '完整转录', source='official')
    db.update_summary('10', '恢复笔记', 'test/model')
    db.mark_processed('10')
    db.clear_error('10')
    merge(db.db_path, str(restored))
    with sqlite3.connect(restored) as conn:
        assert conn.execute("SELECT error_stage, error_count, retry_after FROM lectures WHERE sub_id='10'").fetchone() == (None, 0, None)
        assert conn.execute("SELECT summary FROM lectures WHERE sub_id='10'").fetchone()[0] == '恢复笔记'
        assert conn.execute("SELECT recording_duration, recording_duration_source, transcript_source, ppt_warning FROM lectures WHERE sub_id='10'").fetchone() == (
            3600, 'sub-info.video_duration_seconds', 'official', '课件清单读取失败（TimeoutError）')


def test_class_break_does_not_look_like_head_or_tail_truncation(db, monkeypatch):
    monkeypatch.setattr(config, 'USE_OFFICIAL_TRANSCRIPT', False)
    segments = full_segments()
    segments = segments[:20] + segments[28:]
    value = make_runner(db, VideoAccessError('未选课'), segments)
    assert value._get_transcript(db.get_lecture('10'), '1', '10')[0]


def test_local_recovery_persists_official_source_checkpoint(db, monkeypatch):
    from scripts.local_pipeline import LocalLectureRunner
    monkeypatch.setattr(config, 'USE_OFFICIAL_TRANSCRIPT', False)
    metadata = {}
    local = SimpleNamespace(
        meta=lambda _db, sid, kind:metadata.get((sid,kind)),
        save_meta=lambda _db, sid, kind, value:metadata.update({(sid,kind):value}))
    downloader = Mock()
    downloader.get.side_effect = VideoAccessError('未选课')
    checkpoint = Mock()
    value = LocalLectureRunner(SimpleNamespace(get_transcript_segments=lambda _:full_segments(),
        get_recording_duration=lambda *_:{'seconds':3600, 'source':'sub-info.video_duration_seconds'}), db,
        SimpleNamespace(audio_downloader=downloader), Mock(), Mock(),
        checkpoint=checkpoint, runner=local, summary_worker=None)
    assert value._get_transcript(db.get_lecture('10'), '1', '10')[0]
    assert metadata['10','audio']['asr_backend'] == 'official'
    assert len(metadata['10','segments']) == 60
    checkpoint.assert_called_once()
    value._transcriber.transcribe_tail.assert_not_called()


@pytest.mark.parametrize('cancelled', [False, True])
def test_local_spawn_failures_retry_but_cancellation_propagates(db, cancelled):
    from scripts.local_pipeline import LocalLectureRunner
    downloader = Mock()
    downloader.get.side_effect = InterruptedError('停止') if cancelled else OSError('private-url')
    checkpoint = Mock()
    value = LocalLectureRunner(Mock(), db, SimpleNamespace(audio_downloader=downloader), Mock(), Mock(),
        checkpoint=checkpoint, runner=SimpleNamespace(meta=lambda *_:None), summary_worker=None)
    if cancelled:
        with pytest.raises(InterruptedError):
            value._get_transcript(db.get_lecture('10'), '1', '10')
        checkpoint.assert_not_called()
    else:
        assert value._get_transcript(db.get_lecture('10'), '1', '10') == (None, None)
        assert db.get_lecture('10')['error_stage'] == 'video'
        assert 'private-url' not in db.get_lecture('10')['error_msg']
        checkpoint.assert_called_once()


def test_new_processing_stage_gets_its_own_attempt_budget(db, tmp_path):
    remote = tmp_path / 'remote.db'
    for _ in range(4): db.update_error('10', 'no_video', '等待录播')
    with sqlite3.connect(remote) as conn:
        db.conn.backup(conn)
    db.update_error('10', 'summarize', '模型暂时失败')
    assert db.get_lecture('10')['error_count'] == 1
    merge(db.db_path, str(remote))
    with sqlite3.connect(remote) as conn:
        assert conn.execute('SELECT error_stage,error_count,retry_after FROM lectures').fetchone() == ('summarize',1,db.get_lecture('10')['retry_after'])


def test_resigning_retains_business_query_and_replaces_old_auth():
    from urllib.parse import urlparse, parse_qs
    value = ICourseClient(Mock())
    value.get_userinfo = lambda: {'id':123,'tenant_id':4,'phone':'12345'}
    url = value.sign_video_url('https://cdn.example/lecture.mp4?quality=hd&t=old&clientUUID=old#marker', now=100)
    query = parse_qs(urlparse(url).query)
    assert query['quality'] == ['hd']
    assert len(query['t']) == len(query['clientUUID']) == 1
    assert query['t'][0].startswith('123-100-')
    assert query['clientUUID'] != ['old']


@pytest.mark.parametrize('manual', [False, True])
def test_checks_ignore_legacy_waiting_times(db, monkeypatch, manual):
    monkeypatch.setattr(config, 'COURSE_IDS', ['1'])
    monkeypatch.setattr(config, 'AUTO_CHECK_PAUSES', {})
    monkeypatch.setattr(config, 'LECTURE_ORDER', 'api')
    db.update_error('10','video_access','等待观看权限')
    with db.conn:
        db.conn.execute("UPDATE lectures SET retry_after=2000000000 WHERE sub_id='10'")
    value = Mock()
    value.check_alive.return_value = True
    value.get_course_detail.return_value = {'title':'课程','teacher':'老师','lectures':[
        {'sub_id':'10','sub_title':'第一课','date':'2026-09-11','has_playback':True}]}
    assert [row[2]['sub_id'] for row in main._enumerate_lectures(value, db, Mock(), force_video_recheck=manual)] == ['10']


@pytest.mark.parametrize('audio', ['silent', 'no_stream'])
@pytest.mark.parametrize('official', [False, True])
def test_missing_audio_never_finishes_without_a_note(db, monkeypatch, audio, official):
    from src.pipeline.lecture_runner import NoAudioStreamError
    monkeypatch.setattr(config, 'USE_OFFICIAL_TRANSCRIPT', False)
    value = make_runner(db, None, full_segments() if official else [])
    value._transcriber = Mock()
    value._summarizer = Mock()
    value._summarizer.summarize.return_value = ('# 标题\n\n笔记', 'test')
    value._ppt = Mock()
    if audio == 'silent':
        value._transcriber.transcribe_tail.return_value = ('  ', [])
    else:
        value._transcriber.transcribe_tail.side_effect = NoAudioStreamError('无声轨')
    value.run('1', '课', {'sub_id': '10'})
    row = db.get_lecture('10')
    if official:
        assert row['summary'] == '笔记' and row['processed_at']
        assert row['transcript_source'] == 'official'
    else:
        assert not row['summary'] and not row['processed_at'] and row['error_stage'] == 'no_video'
        assert db.get_unprocessed_lectures('1')
        value._summarizer.summarize.assert_not_called()


@pytest.mark.parametrize("blank", [None, "", " \n\t"])
def test_old_empty_completion_reopens_and_stale_merge_cannot_restore_it(db, tmp_path, blank):
    remote = tmp_path / 'remote.db'
    db.mark_processed('10')
    with db.conn:
        db.conn.execute("UPDATE lectures SET summary=? WHERE sub_id='10'", (blank,))
    db.insert_lecture('11', '1', '第二讲', '2026-09-12')
    db.update_summary('11', '已完成', 'test')
    db.mark_processed('11')
    merge(db.db_path, str(remote))
    reopened = Database(str(remote))
    try:
        assert reopened.get_processed_sub_ids('1') == {'11'}
        assert reopened.get_lecture('10')['summary'] is None
        assert [row['sub_id'] for row in reopened.get_unprocessed_lectures('1')] == ['10']
        assert reopened.get_lecture('11')['summary'] == '已完成'
    finally:
        reopened.conn.close()
