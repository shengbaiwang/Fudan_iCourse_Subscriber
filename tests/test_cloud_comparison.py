from unittest.mock import patch
import pytest

from scripts.compare_lecture import compare
from src.data.database import Database


def test_one_cloud_request_no_fallback_no_overwrite(tmp_path):
    db = Database(str(tmp_path / "course.db"))
    db.upsert_course("c", "全球史导论", "教师")
    db.insert_lecture("l", "c", "第五节", "2026-09-11")
    db.update_transcript("l", "测试材料")
    db.update_summary("l", "原文", "old/one")
    saved = [{"name":"ChatGPT", "models":["first","selected"], "base_url":"https://api.openai.com/v1",
              "api_key":"synthetic", "generation":{"reasoning_efforts":{"selected":"high"}}}]
    with patch("scripts.compare_lecture.resolve_model_providers", return_value=saved), \
         patch("scripts.compare_lecture.Summarizer") as create:
        for sid, name, model in [("l,l","ChatGPT","selected"), ("l","no","selected"), ("l","ChatGPT","unknown")]:
            with pytest.raises(ValueError):
                compare(db, sid, name, model)
        create.assert_not_called()
        create.return_value.summarize.return_value = ("# 标题\n\n另一份正文", "ChatGPT/selected")
        compare(db,"l","ChatGPT","selected")
        selected, = create.call_args.args[0]
        assert selected["models"] == ["selected"]
        assert selected["generation"]["reasoning_efforts"]["selected"] == "high"
        assert selected["generation"]["max_retries"] == 0
        assert selected["generation"]["output_tokens"] == selected["generation"]["max_output_tokens"]
        create.return_value.summarize.assert_called_once()
        assert create.return_value.summarize.call_args.args[0] == "全球史导论"
        assert db.get_lecture("l")["summary"] == "原文"
        assert {tuple(r) for r in db.conn.execute("SELECT model,summary FROM summary_versions")} == {
            ("old/one","原文"), ("ChatGPT/selected","另一份正文")}
    db.conn.close()


def test_cloud_version_survives_merge_and_encrypted_shards(tmp_path, monkeypatch):
    import json
    import httpx2 as httpx
    from openai import OpenAI
    from scripts.merge_db import merge
    from scripts.publish_progress import snapshot_database
    from src.runtime import config
    from src.runtime.model_config import runtime_providers
    from src.data.sharder import shard_database, reassemble_database
    from local_web.database import DatabaseManager

    model = "gpt-6.3-astra"
    providers = runtime_providers([{"name": "ChatGPT", "api_key_env": "LLM_FIXTURE_API_KEY",
        "base_url": "https://api.openai.com/v1", "models": ["first", model],
        "generation": {"reasoning_efforts": {model: "high"}}}])
    monkeypatch.setattr(config, "MODEL_PROVIDERS", providers)
    monkeypatch.setenv("LLM_FIXTURE_API_KEY", "synthetic")
    db = Database(str(tmp_path / "local.db"))
    db.upsert_course("course", "测试历史课", "教师")
    db.insert_lecture("lecture", "course", "第一节", "2026-09-11")
    db.update_transcript("lecture", "测试材料")
    db.update_summary("lecture", "原文", "old/one")
    db.mark_processed("lecture")
    remote = tmp_path / "remote.db"
    snapshot_database(db.db_path, remote)
    requests = []

    def answer(request):
        body = json.loads(request.content)
        requests.append(body)
        assert body["model"] == model and body["reasoning_effort"] == "high"
        assert body["max_completion_tokens"] == 32768 and "max_tokens" not in body
        return httpx.Response(200, json={"id":"test", "object":"chat.completion", "created":1,
            "model":model, "choices":[{"index":0, "finish_reason":"stop",
                "message":{"role":"assistant","content":"# 标题\n\n新笔记"}}]})

    with OpenAI(api_key="synthetic", max_retries=0,
                http_client=httpx.Client(transport=httpx.MockTransport(answer))) as client:
        with patch("src.ai.summarizer.OpenAI", return_value=client):
            compare(db, "lecture", "ChatGPT", model)
    assert len(requests) == 1
    db.conn.close()
    merge(str(tmp_path / "local.db"), str(remote))
    output = tmp_path / "shards"
    output.mkdir()
    index = shard_database(str(remote), str(output), "fixture-password")
    manager = DatabaseManager(tmp_path / "cache")
    try:
        reassemble_database(index, str(output / "shards"), str(manager.db_path), "fixture-password")
        item = manager.lecture("lecture")
        assert item["summary"] == "原文"
        assert {v["summary"] for v in item["summary_versions"]} == {"原文", "新笔记"}
    finally:
        manager.close()
