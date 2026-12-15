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
