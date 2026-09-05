#!/usr/bin/env python3
"""Isolated text-provider adapter for DramaFlow screenplay stages.

The adapter has no project-file discovery or tool access. It accepts only the
explicit prompt on stdin/a prompt file and writes one new output plus a
metadata-only receipt. Secrets stay in the private user profile.
"""
from __future__ import annotations

import argparse
import fcntl
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import time
import urllib.error
import urllib.request

PROVIDERS = {
    "sensenova": {
        "profile": Path.home() / ".hermes/profiles/sensenova-screenwriting",
        "key_name": "SENSENOVA_API_KEY",
        "endpoint": "https://token.sensenova.cn/v1/chat/completions",
        "models": {"glm-5.2", "deepseek-v4-flash"},
        "metered_local_window": True,
    },
}
LIMIT = 500
WINDOW_SECONDS = 18_000
# Full-range novel analysis and season architecture are intentionally larger
# than a five-episode prose packet. Keep a hard bound, but do not force normal
# long-form projects through the old five-episode-sized 180 KB ceiling.
MAX_PROMPT_BYTES = 900_000
# SenseNova's current OpenAI-compatible documentation permits up to 65,536
# generated tokens. Long structured source analysis needs that headroom; the
# completion is still rejected unless the SSE stream ends with finish_reason=stop.
MAX_OUTPUT_TOKENS = 65_536


class ProviderFailure(RuntimeError):
    def __init__(self, category: str, *, status: int | None = None, provider_code: str | None = None,
                 retry_after: int | None = None, diagnostics: dict | None = None):
        super().__init__(category)
        self.category, self.status, self.provider_code, self.retry_after = category, status, provider_code, retry_after
        self.diagnostics = diagnostics or {}


def private_key(profile: Path, key_name: str) -> str:
    secret = profile / ".env"
    if not profile.is_dir() or not secret.is_file():
        raise ProviderFailure("credential_missing")
    if profile.stat().st_mode & 0o077 or secret.stat().st_mode & 0o077:
        raise ProviderFailure("credential_permissions_unsafe")
    values: dict[str, str] = {}
    for raw in secret.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            values[key.strip()] = value.strip().strip('"').strip("'")
    result = values.get(key_name, "").strip()
    if not result:
        raise ProviderFailure("credential_missing")
    return result


def read_usage(usage: Path) -> dict:
    try:
        data = json.loads(usage.read_text(encoding="utf-8"))
    except (FileNotFoundError, UnicodeError, json.JSONDecodeError):
        data = {}
    if data.get("schema") != "sensenova-screenwriting-usage/v1":
        data = {"schema": "sensenova-screenwriting-usage/v1", "limit": LIMIT,
                "window_seconds": WINDOW_SECONDS, "count_boundary": "local observed attempts only; remote usage remains authoritative", "models": {}}
    data["limit"], data["window_seconds"] = LIMIT, WINDOW_SECONDS
    return data


def atomic_json(path: Path, data: dict, profile: Path) -> None:
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=profile)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(data, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
        os.replace(temporary, path)
    except Exception:
        try: os.unlink(temporary)
        except FileNotFoundError: pass
        raise


def reserve_attempt(profile: Path, model: str, now: float) -> int:
    usage = profile / "usage.json"
    data = read_usage(usage)
    bucket = data["models"].setdefault(model, {"attempts": []})
    attempts = [float(value) for value in bucket.get("attempts", []) if now - float(value) < WINDOW_SECONDS]
    if len(attempts) >= LIMIT:
        raise ProviderFailure("quota_exhausted_local_window")
    attempts.append(now)
    bucket["attempts"] = attempts
    atomic_json(usage, data, profile)
    return len(attempts)


def classify_http(error: urllib.error.HTTPError) -> ProviderFailure:
    retry_after = error.headers.get("Retry-After") if error.headers else None
    retry = int(retry_after) if retry_after and retry_after.isdigit() else None
    try:
        body = json.loads(error.read(32_000).decode("utf-8"))
    except (UnicodeError, json.JSONDecodeError):
        body = {}
    detail = body.get("error", {}) if isinstance(body, dict) else {}
    code = str(detail.get("code")) if isinstance(detail, dict) and detail.get("code") is not None else None
    message = str(detail.get("message", "")).lower() if isinstance(detail, dict) else ""
    explicit_quota = any(word in message for word in ("quota", "额度", "次数", "exhausted", "用尽", "5 hour", "5-hour", "五小时"))
    if error.code == 429 and explicit_quota:
        category = "quota_exhausted_remote"
    elif error.code == 429:
        category = "rate_limited"
    elif error.code in (401, 403):
        category = "authorization_or_permission"
    elif error.code in (408, 504):
        category = "provider_timeout"
    elif error.code >= 500:
        category = "provider_unavailable"
    else:
        category = "provider_rejected_request"
    return ProviderFailure(category, status=error.code, provider_code=code, retry_after=retry)


def parse_sse(lines) -> tuple[str, dict]:
    parts: list[str] = []
    done = False
    finish_reason = None
    response_model = None
    response_id = None
    usage: dict = {}
    content_chunks = 0
    for raw in lines:
        try:
            line = raw.decode("utf-8").strip()
        except UnicodeDecodeError:
            raise ProviderFailure("stream_invalid_utf8") from None
        if not line or line.startswith(":") or not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if payload == "[DONE]":
            done = True
            break
        try:
            event = json.loads(payload)
        except json.JSONDecodeError:
            raise ProviderFailure("stream_invalid_json") from None
        if not isinstance(event, dict) or event.get("error"):
            raise ProviderFailure("stream_provider_error")
        response_model = event.get("model") or response_model
        response_id = event.get("id") or response_id
        if isinstance(event.get("usage"), dict): usage = event["usage"]
        choices = event.get("choices")
        if not isinstance(choices, list):
            continue
        for choice in choices:
            if not isinstance(choice, dict) or choice.get("index", 0) != 0:
                continue
            if choice.get("finish_reason") is not None: finish_reason = choice["finish_reason"]
            delta = choice.get("delta")
            content = delta.get("content") if isinstance(delta, dict) else None
            # reasoning_content is intentionally ignored and never written.
            if isinstance(content, str) and content:
                parts.append(content); content_chunks += 1
    if not done or finish_reason != "stop":
        diagnostics = {"response_model": response_model, "response_id": response_id,
                       "stream_done": done, "finish_reason": finish_reason, "content_chunks": content_chunks}
        if isinstance(usage, dict) and usage: diagnostics["usage"] = usage
        if finish_reason in {"length", "content_filter", "sensitive", "tool_calls"}:
            category = f"stream_incomplete_{finish_reason}"
        elif finish_reason == "stop" and not done:
            category = "stream_missing_done"
        elif done:
            category = "stream_missing_finish_reason"
        else:
            category = "stream_closed_without_terminal_event"
        raise ProviderFailure(category, diagnostics=diagnostics)
    content = "".join(parts).strip()
    if not content:
        raise ProviderFailure("stream_empty_content")
    return content, {"response_model": response_model, "response_id": response_id, "usage": usage,
                     "stream_done": True, "finish_reason": finish_reason, "content_chunks": content_chunks}


def call(provider: str, endpoint: str, model: str, prompt: str, api_key: str, timeout: int) -> tuple[str, dict]:
    payload = {"model": model, "messages": [
        {"role": "system", "content": "你是纯文本剧本工作器。只处理本次明确提供的资料，不调用工具，不声称读取未提供的文件；必须遵守输出格式。"},
        {"role": "user", "content": prompt}], "temperature": 0.75, "max_tokens": MAX_OUTPUT_TOKENS, "stream": True}
    effort = "max" if model == "glm-5.2" else "provider_default_maximum_available"
    if model == "glm-5.2":
        payload["reasoning_effort"] = "max"
    request = urllib.request.Request(endpoint, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"), method="POST",
        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json", "Accept": "text/event-stream", "User-Agent": "dramaflow-screenplay-text-provider/1.0"})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            content, metadata = parse_sse(response)
    except urllib.error.HTTPError as error:
        raise classify_http(error) from None
    except (urllib.error.URLError, TimeoutError, socket.timeout):
        raise ProviderFailure("connection_error") from None
    metadata["reasoning_effort"] = effort
    return content, metadata


def write_receipt(path: Path, data: dict) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with path.open("x", encoding="utf-8") as stream:
        json.dump(data, stream, ensure_ascii=False, indent=2)
        stream.write("\n")


def main() -> int:
    parser = argparse.ArgumentParser(description="片场引擎隔离剧本文本适配器")
    parser.add_argument("--provider", required=True, choices=sorted(PROVIDERS))
    parser.add_argument("--model", required=True)
    parser.add_argument("--prompt-file", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument("--timeout", type=int, default=1200)
    args = parser.parse_args()
    config = PROVIDERS[args.provider]
    if args.model not in config["models"]: parser.error("所选提供商不允许该模型")
    profile: Path = config["profile"]
    if args.output.exists() or args.receipt.exists(): parser.error("输出或回执路径已存在")
    prompt = args.prompt_file.read_text(encoding="utf-8") if args.prompt_file else sys.stdin.read()
    if not prompt.strip(): parser.error("提示词不能为空")
    if len(prompt.encode("utf-8")) > MAX_PROMPT_BYTES: parser.error("提示词超过900KB；请缩小明确取材范围或先分卷分析，不能静默截断")
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    lock_path = profile / ".writing.lock"
    lock_path.touch(mode=0o600, exist_ok=True); os.chmod(lock_path, 0o600)
    started = time.time()
    receipt = {"schema": "dramaflow-text-transport/v1", "provider": args.provider, "requested_model": args.model,
               "response_model": None, "reasoning_effort": "max" if args.model == "glm-5.2" else "provider_default_maximum_available",
               "transport": "sse_stream", "started_at": started, "completed_at": None, "status": "failed", "failure_category": None}
    with lock_path.open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            receipt["failure_category"] = "provider_busy"; receipt["completed_at"] = time.time(); write_receipt(args.receipt, receipt); return 42
        try:
            if config["metered_local_window"]:
                receipt["local_window_count"] = reserve_attempt(profile, args.model, started)
            content, metadata = call(args.provider, config["endpoint"], args.model, prompt,
                                     private_key(profile, config["key_name"]), args.timeout)
            response_model = metadata.pop("response_model")
            if not response_model:
                raise ProviderFailure("response_model_missing")
            if response_model != args.model:
                raise ProviderFailure("silent_model_fallback")
            with args.output.open("x", encoding="utf-8") as stream: stream.write(content + "\n")
            receipt.update(metadata); receipt.update({"response_model": response_model, "status": "completed", "failure_category": None})
            result = 0
        except ProviderFailure as error:
            receipt.update(error.diagnostics)
            receipt.update({"failure_category": error.category, "http_status": error.status, "provider_code": error.provider_code, "retry_after_seconds": error.retry_after})
            result = 40 if error.category in {"quota_exhausted_local_window", "quota_exhausted_remote"} else 42 if error.category in {"rate_limited", "provider_busy"} else 43 if error.category in {"authorization_or_permission", "credential_missing", "credential_permissions_unsafe"} else 44 if error.category in {"connection_error", "provider_timeout", "provider_unavailable"} else 46
        receipt["completed_at"] = time.time()
        write_receipt(args.receipt, receipt)
    print(json.dumps({"ok": result == 0, "model": args.model, "status": receipt["status"], "failure_category": receipt["failure_category"]}, ensure_ascii=False))
    return result


if __name__ == "__main__":
    try: sys.exit(main())
    except (OSError, UnicodeError):
        print('{"ok":false,"failure_category":"local_io_error"}')
        sys.exit(46)
