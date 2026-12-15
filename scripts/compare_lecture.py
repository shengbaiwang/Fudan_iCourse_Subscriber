"""Append one blind comparison to the cloud version history without changing the active note."""
import os
from datetime import datetime, timezone

from src.ai.bucketer import assemble
from src.ai.model_policy import generation_policy
from src.ai.summarizer import Summarizer
from src.ai.title import split_generated_title
from src.data.database import Database
from src.runtime.config import resolve_model_providers


def compare(db, sub_id, name, model):
    if not sub_id or "," in sub_id:
        raise ValueError("盲测仅接受单个课次")
    provider = next((p for p in resolve_model_providers()
                     if p["name"] == name and model in p["models"]), None)
    if not provider:
        raise ValueError("所选模型未启用或没有可用的 GitHub 密钥")
    lecture = db.get_lecture(sub_id)
    transcript = str((lecture or {}).get("transcript") or "").strip()
    if not transcript:
        raise ValueError("云端没有该课次的转写，请改用本机生成")
    title = db.conn.execute("SELECT title FROM courses WHERE course_id=?",
                            (lecture["course_id"],)).fetchone()[0]
    material, _ = assemble(transcript, None, db.get_done_ppt_pages(sub_id))
    # One explicit selection permits one request. No retry, fallback, or title call.
    policy = generation_policy(provider.get("generation"))
    policy.update(max_retries=0, max_output_tokens=policy["output_tokens"])
    selected = {**provider, "models": [model], "generation": policy}
    raw, _ = Summarizer([selected]).summarize(title, material)
    _, body = split_generated_title(raw)
    if not body.strip() or (raw.strip().startswith("# ") and not raw.strip().partition("\n")[2].strip()):
        raise ValueError("所选模型没有返回笔记正文")
    with db.conn:
        db.conn.execute("INSERT INTO summary_versions (sub_id,model,summary,generated_at) VALUES (?,?,?,?)",
                        (sub_id, f"{name}/{model}", body, datetime.now(timezone.utc).isoformat()))


if __name__ == "__main__":
    database = Database()
    try:
        compare(database, os.environ["RESUMMARIZE_SUB_IDS"],
                os.environ["COMPARISON_PROVIDER"], os.environ["COMPARISON_MODEL"])
    finally:
        database.conn.close()
