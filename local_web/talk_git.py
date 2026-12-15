"""Publish encrypted recording chunks through GitHub's Git database API."""

from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor, as_completed

from .github_client import GitHubAPIError, RetryableGitHubError, git_blob_sha
from .talks import TALK_AUDIO_BRANCH, talk_audio_chunk_path


def push_recording_parts(client, talk_id, blob, chunk_bytes, pending, retry, check_running, confirmed):
    root = client._repo_path + "/git"
    branch = TALK_AUDIO_BRANCH

    def store_part(index):
        piece = blob[(index - 1) * chunk_bytes:index * chunk_bytes]
        sha = git_blob_sha(piece)

        def upload():
            check_running()
            # A previous write may have succeeded before its response or the
            # subsequent ref update was lost. A HEAD verifies it without a download.
            try:
                client._request(f"{root}/blobs/{sha}", method="HEAD")
            except GitHubAPIError as exc:
                if exc.status != 404:
                    raise
            else:
                return
            payload = {"encoding": "base64", "content": base64.b64encode(piece).decode("ascii")}
            try:
                result = client._json(root + "/blobs", method="POST", payload=payload)
            except GitHubAPIError as exc:
                if exc.status == 400 and "resubmitting your request" in str(exc):
                    raise RetryableGitHubError(400, "GitHub 要求重新提交分片") from exc
                if exc.status != 401:
                    raise
                # A large body can lose its authenticated response in transit.
                # A genuinely expired login fails the small identity check as well.
                client.authenticated_user()
                raise RetryableGitHubError(401, "分片写入返回 401，登录仍有效，重新核对分片") from exc
            if result.get("sha") != sha:
                raise GitHubAPIError(502, "GitHub 返回的分片校验值不符")
        retry(upload)
        return {"mode": "100644", "type": "blob", "path": talk_audio_chunk_path(talk_id, index), "sha": sha}

    def publish(entries, group):
        check_running()
        parent = client.get_branch_sha(branch)
        if not parent:
            raise GitHubAPIError(404, "找不到录音分支")
        base = client._json(f"{root}/commits/{parent}")["tree"]["sha"]
        tree = client._json(root + "/trees", method="POST",
                            payload={"base_tree": base, "tree": entries})["sha"]
        if tree == base:
            return
        commit = client._json(root + "/commits", method="POST", payload={
            "message": f"talk audio {talk_id} parts {group[0]}-{group[-1]}",
            "tree": tree, "parents": [parent],
        })["sha"]
        try:
            client._json(f"{root}/refs/heads/{branch}", method="PATCH",
                         payload={"sha": commit, "force": False})
        except GitHubAPIError as exc:
            if exc.status == 422 and client.get_branch_sha(branch) != parent:
                raise GitHubAPIError(409, "录音分支已更新，重新合并分片") from exc
            raise

    # Keep other transfers moving while one object is retried. Only this
    # coordinator updates the ref and records confirmed parts in SQLite.
    batch = {}
    def checkpoint():
        if batch:
            indices = sorted(batch)
            entries = [batch[index] for index in indices]
            retry(lambda: publish(entries, indices))
            for index in indices:
                confirmed(index)
            batch.clear()

    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = {pool.submit(store_part, index): index for index in pending}
        first_checkpoint = True
        failures = []
        consecutive_failures = 0
        try:
            for future in as_completed(futures):
                check_running()
                try:
                    batch[futures[future]] = future.result()
                except GitHubAPIError as exc:
                    failures.append(exc)
                    consecutive_failures += 1
                    if not exc.retryable or consecutive_failures >= 4:
                        break
                else:
                    consecutive_failures = 0
                    if first_checkpoint or len(batch) >= 4:
                        # Give the first completed part a durable checkpoint immediately.
                        checkpoint()
                        first_checkpoint = False
                del futures[future]
            checkpoint()
            if failures:
                raise failures[-1]
        finally:
            for future in futures:
                future.cancel()
