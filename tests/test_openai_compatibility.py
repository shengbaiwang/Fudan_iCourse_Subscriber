"""Exercise the real SDK serializer and both urllib routes without calling an API."""
import json
from io import BytesIO

import httpx2 as httpx
import pytest
from openai import OpenAI

from local_web.provider_test import test_provider as probe
from local_web.talks import complete_talk
from src.ai.model_policy import request_options
from src.ai.summarizer import Summarizer
from src.runtime.model_config import config_json, runtime_providers


def test_openai_auto_for_probe_course_title_and_talk(monkeypatch):
    model = "gpt-6.3-astra"
    base = "https://api.openai.com/v1"
    saved = {"name": "ChatGPT", "base_url": base, "models": [model],
             "api_key": "synthetic", "generation": {"token_parameter": "auto",
                                                     "reasoning_efforts": {model: "high"}}}
    calls = []

    def reply(url, body):
        assert str(url) == base + "/chat/completions"
        data = json.loads(body)
        assert data["model"] == model
        assert data["reasoning_effort"] == "high"
        assert "max_tokens" not in data and "thinking" not in data and "timeout" not in data
        calls.append(data["max_completion_tokens"])
        content = "OK" if len(calls) == 1 else "标题" if len(calls) == 3 else "# 课堂\n\n完整笔记"
        return {"id": "test", "object": "chat.completion", "created": 123, "model": model,
                "choices": [{"index": 0, "finish_reason": "stop",
                             "message": {"role": "assistant", "content": content}}]}

    def urlopen(request, **kwargs):
        return BytesIO(json.dumps(reply(request.full_url, request.data)).encode())

    monkeypatch.setattr("urllib.request.urlopen", urlopen)
    assert probe(base, model, "synthetic", generation=saved["generation"])["reply"] == "OK"
    transport = httpx.MockTransport(lambda req: httpx.Response(200, json=reply(req.url, req.content)))
    with OpenAI(base_url=base, api_key="synthetic", http_client=httpx.Client(transport=transport)) as client:
        course = Summarizer.__new__(Summarizer)
        course.providers = [saved]
        course._clients = {"ChatGPT": client}
        assert "完整笔记" in course.summarize("课程", "测试材料")[0]
        assert course.generate_title("测试材料")[0] == "标题"
    assert "完整笔记" in complete_talk([saved], "提示", "讲座材料")[0]
    assert calls == [256, 32768, 256, 32768]


def test_auto_matches_only_official_host_and_respects_explicit_override():
    provider = {"name": "ChatGPT", "models": ["gpt-test"],
                "default_base_url": "https://api.openai.com.example.test/v1"}
    assert "max_tokens" in request_options(provider, "gpt-test")
    provider["default_base_url"] = "https://api.openai.com/v1"
    assert "max_completion_tokens" in request_options(provider, "gpt-test")
    provider["generation"] = {"token_parameter": "max_tokens"}
    for probe_mode in (True, False):
        assert "max_tokens" in request_options(provider, "gpt-test", probe=probe_mode)


def test_effort_is_per_model_and_preserves_provider_options():
    provider = {"name": "test", "models": ["a", "b", "c"], "api_key_env": "LLM_TEST_API_KEY",
                "base_url": "https://api.openai.com/v1",
                "generation": {"reasoning_efforts": {"a": "xhigh", "b": "none"}}}
    saved = runtime_providers(config_json([provider]))[0]
    assert request_options(saved, "a")["reasoning_effort"] == "xhigh"
    assert request_options(saved, "b")["reasoning_effort"] == "none"
    assert "reasoning_effort" not in request_options(saved, "c")
    provider["base_url"] = "https://openrouter.ai/api/v1"
    assert request_options(provider, "a")["extra_body"] == {"models": ["a"], "reasoning": {"effort": "xhigh"}}
    provider["base_url"] = "https://token-plan-cn.xiaomimimo.com/v1"
    with pytest.raises(ValueError):
        config_json([provider])
    provider["generation"]["reasoning_efforts"]["a"] = "enabled"
    assert request_options(provider, "a")["extra_body"]["thinking"]["type"] == "enabled"
    assert request_options(provider, "c")["extra_body"]["thinking"]["type"] == "disabled"
    for invalid in ({"a": "unknown"}, ["high"], {"a": []}):
        provider["generation"]["reasoning_efforts"] = invalid
        with pytest.raises(ValueError):
            config_json([provider])
