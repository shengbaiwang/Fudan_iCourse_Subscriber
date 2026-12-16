from pathlib import Path
import plistlib
from unittest.mock import patch

from fastapi.testclient import TestClient
from local_web.database import DatabaseManager
from local_web.notebook import Notebook
from local_web.server import create_app
from local_web.state import RuntimeState, SettingsStore


class NoCredentials:
    available = False
    def load(self, settings): return None


def test_desktop_session_token_and_private_notebook_api(tmp_path, monkeypatch):
    monkeypatch.setenv('SEA_DESKTOP_TOKEN', 'isolated-desktop-session')
    monkeypatch.setenv('ICOURSE_WEB_CONFIG_DIR', str(tmp_path))
    state = RuntimeState(store=SettingsStore(tmp_path), credential_store=NoCredentials())
    database = DatabaseManager(tmp_path / 'cache')
    try:
        with TestClient(create_app(state=state, database=database, notebook=Notebook(tmp_path))) as client:
            assert client.get('/').status_code == 200
            assert client.get('/api/local/notebook').status_code == 403
            headers = {'X-Sea-Session':'isolated-desktop-session'}
            created = client.post('/api/local/notebook',json={'title':'书海','body':'第一段'},headers=headers).json()
            assert created['title'] == '书海'
            saved = client.put(f"/api/local/notebook/{created['id']}",json={**created,'body':'第二段'},headers=headers)
            assert saved.status_code == 200
            conflict = client.put(f"/api/local/notebook/{created['id']}",json={**created,'body':'旧窗口'},headers=headers)
            assert conflict.status_code == 409
            archive = client.get('/api/local/notebook/backup',headers=headers)
            assert archive.status_code == 200 and archive.content.startswith(b'PK')
            restored = client.post('/api/local/notebook/restore',files={'file':('backup.zip',archive.content)},headers=headers)
            assert restored.json() == {'imported':0}
            assert client.post('/api/local/notebook/restore',files={'file':('bad.zip',b'invalid')},headers=headers).status_code == 400
            assert client.get('/api/local/notebook',headers=headers).json()[0]['body'] == '第二段'
    finally:
        database.close()


def test_application_branding_and_bundle_identity():
    root = Path(__file__).resolve().parents[1]
    metadata = plistlib.loads((root / 'desktop/Info.plist').read_bytes())
    assert metadata['CFBundleDisplayName'] == '丰饶之海'
    assert metadata['CFBundleIdentifier'] == 'app.seaofabundance.desktop'
    html = (root / 'local_web/static/index.html').read_text()
    assert '<title>丰饶之海</title>' in html
    assert 'branding/icourse-icon-192.png' in html


def test_large_library_unlock_is_streamed_and_atomic(tmp_path):
    import pytest
    from local_web.state import RuntimeCredentials
    from src.data.crypto_box import derive_new_password, encrypt

    database = DatabaseManager(tmp_path)
    credentials = RuntimeCredentials(token='unused', stuid='test', uispsw='test')
    password = derive_new_password(credentials.stuid, credentials.uispsw)
    plain = b'SQLite format 3\0' + bytes(2 * 1024 * 1024 - 32)
    database.library_dir.mkdir()
    encrypted = encrypt(plain, password)
    database.persistent_db_path.write_bytes(encrypted)
    progress = []
    try:
        with patch.object(Path, 'read_bytes', side_effect=AssertionError('whole file read')):
            assert database.unlock_persistent(credentials, progress=progress.append)
        assert progress == sorted(progress) and progress[-1] == 100 and len(progress) > 1
        assert database.db_path.read_bytes() == plain
        assert database.db_path.stat().st_mode & 0o777 == 0o600
        for damaged in (encrypted[:-1], encrypted[:16], encrypt(b'not SQLite', password)):
            database.persistent_db_path.write_bytes(damaged)
            with pytest.raises(ValueError):
                database.unlock_persistent(credentials)
            assert database.db_path.read_bytes() == plain
            assert not (database.db_path.parent / 'icourse.restore.db').exists()
    finally:
        database.close()


def test_persist_streams_library_and_keeps_previous_file_on_failure(tmp_path):
    import pytest
    from src.data.crypto_box import decrypt, derive_new_password
    from local_web.state import RuntimeCredentials
    db = DatabaseManager(tmp_path)
    cred = RuntimeCredentials("token", "student", "password")
    try:
        for size in (1024 * 1024, 1024 * 1024 + 3):
            plain = b"x" * size
            db.db_path.write_bytes(plain)
            with patch.object(Path, "read_bytes", side_effect=AssertionError("whole library read")):
                db._persist_encrypted(cred)
            previous = db.persistent_db_path.read_bytes()
            assert decrypt(previous, derive_new_password("student", "password")) == plain
        with patch("local_web.database.encrypt_stream", side_effect=OSError("disk full")), pytest.raises(OSError):
            db._persist_encrypted(cred)
        assert db.persistent_db_path.read_bytes() == previous
    finally:
        db.close()


def test_shell_available_while_desktop_library_unlocks(tmp_path):
    import threading
    from local_web.state import RuntimeCredentials
    from local_web.github_client import GitHubAPIError
    db = DatabaseManager(tmp_path)
    db.library_dir.mkdir()
    db.persistent_db_path.touch()
    state = RuntimeState(store=SettingsStore(tmp_path), credential_store=NoCredentials())
    state.credentials = RuntimeCredentials("token", "student", "password")
    started, release = threading.Event(), threading.Event()

    def slow_unlock(credentials, *, progress):
        progress(35)
        started.set()
        assert release.wait(10)

    try:
        with patch.object(db, "unlock_persistent", side_effect=slow_unlock), \
                patch.object(db, "sync", side_effect=GitHubAPIError(404, "offline")):
            app = create_app(state=state, database=db, startup_progress=lambda _: None)
            with TestClient(app) as client:
                try:
                    assert started.wait(3)
                    assert client.get("/").status_code == 200
                    assert client.get("/api/local/status").json()["unlock_percent"] == 35
                finally:
                    release.set()
                assert client.get("/api/local/notebook").status_code == 200
                assert client.get("/api/local/status").json()["unlock_percent"] is None
    finally:
        db.close()


def test_hidden_desktop_retries_without_webkit_and_stops_on_exit(tmp_path, monkeypatch):
    import threading
    from local_web.state import RuntimeCredentials
    monkeypatch.setattr("local_web.server.DESKTOP_SYNC_INTERVAL", 0.05)
    state = RuntimeState(store=SettingsStore(tmp_path), credential_store=NoCredentials())
    state.credentials = RuntimeCredentials("token", "student", "password")
    db = DatabaseManager(tmp_path)
    recovered = threading.Event()
    exited, unexpected_sync = threading.Event(), threading.Event()

    def sync(*args):
        if exited.is_set():
            unexpected_sync.set()
        if not state.last_sync_error and not recovered.is_set():
            raise OSError("disconnected")
        recovered.set()
        return {"unchanged": True}

    try:
        with patch.object(db, "sync", side_effect=sync):
            app = create_app(state=state, database=db, startup_progress=lambda _: None)
            with TestClient(app):
                assert recovered.wait(3)
            exited.set()
            assert state.auto_update_state == "current"
            assert not state.last_sync_error
            assert not unexpected_sync.wait(0.15)
    finally:
        db.close()


def test_keychain_timeout_does_not_abort_startup():
    import subprocess
    from local_web.keychain import MacOSKeychainStore
    from local_web.state import RepositorySettings
    store = MacOSKeychainStore()
    with patch.object(store, "_read", side_effect=subprocess.TimeoutExpired("security", 10)):
        assert store.load(RepositorySettings()) is None
