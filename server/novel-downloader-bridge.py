#!/usr/bin/env python3
"""Structured bridge for novel-downloader 3.1.1.

Only public/free pages are requested. The bridge never loads cookies, never logs in,
and explicitly disables inaccessible chapter fetching and OCR.
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any


def emit(event: str, **payload: Any) -> None:
    print(json.dumps({"event": event, **payload}, ensure_ascii=False), flush=True)


def flatten_chapters(info: dict[str, Any]) -> list[dict[str, Any]]:
    chapters: list[dict[str, Any]] = []
    for volume in info.get("volumes", []):
        for chapter in volume.get("chapters", []):
            chapter_id = str(chapter.get("chapterId") or "").strip()
            if chapter_id:
                chapters.append({
                    "id": chapter_id,
                    "title": str(chapter.get("title") or ""),
                    "accessible": chapter.get("accessible", True) is not False,
                })
    return chapters


def normalized_preview(provider: str, book_id: str, source_url: str, info: dict[str, Any]) -> dict[str, Any]:
    chapters = flatten_chapters(info)
    free_indices = [index for index, chapter in enumerate(chapters, start=1) if chapter["accessible"]]
    return {
        "provider": provider,
        "bookId": book_id,
        "sourceUrl": source_url,
        "title": str(info.get("book_name") or book_id),
        "author": str(info.get("author") or ""),
        "summary": str(info.get("summary") or info.get("summary_brief") or ""),
        "coverUrl": info.get("cover_url") or None,
        "chapterCount": len(chapters),
        "freeChapterCount": len(free_indices),
        "freeRangeStart": free_indices[0] if free_indices else None,
        "freeRangeEnd": free_indices[-1] if free_indices else None,
        "firstChapterTitle": chapters[0]["title"] if chapters else None,
        "lastChapterTitle": chapters[-1]["title"] if chapters else None,
        "wordCount": str(info.get("word_count") or "") or None,
        "serialStatus": str(info.get("serial_status") or "") or None,
    }


def make_client(provider: str, work_dir: Path, output_dir: Path):
    from novel_downloader.plugins import registrar
    from novel_downloader.schemas import ClientConfig, FetcherConfig, ParserConfig

    config = ClientConfig(
        request_interval=0.8,
        retry_times=2,
        backoff_factor=2.0,
        cache_dir=str(work_dir / "cache"),
        raw_data_dir=str(work_dir / "raw"),
        output_dir=str(output_dir),
        workers=4,
        cache_book_info=True,
        cache_chapter=True,
        fetch_inaccessible=False,
        save_html=False,
        storage_batch_size=4,
        fetcher_cfg=FetcherConfig(
            request_interval=0.8,
            retry_times=2,
            backoff_factor=2.0,
            timeout=20.0,
            max_connections=4,
            max_rps=2.0,
        ),
        parser_cfg=ParserConfig(enable_ocr=False),
    )
    return registrar.get_client(provider, config)


class PublicOnlyDecryptor:
    """Reject encrypted payloads instead of invoking NovelDownloader's Node helper."""

    def decrypt(self, *_args: Any, **_kwargs: Any) -> None:
        return None


def enforce_public_only(client: Any) -> None:
    parser = client.parser
    if hasattr(parser, "_decryptor"):
        parser._decryptor = PublicOnlyDecryptor()
    evaluator = getattr(parser, "_evaluator", None)
    if evaluator is not None and hasattr(evaluator, "has_node"):
        evaluator.has_node = False


async def do_search(payload: dict[str, Any]) -> None:
    from novel_downloader.plugins.search import search

    provider = str(payload["provider"])
    results = await search(
        keyword=str(payload["query"]),
        sites=[provider],
        limit=int(payload.get("limit", 20)),
        per_site_limit=int(payload.get("limit", 20)),
        timeout=8.0,
    )
    items = []
    for item in results:
        book_id = str(item.get("book_id") or "")
        items.append({
            "provider": str(item.get("site") or provider),
            "bookId": book_id,
            "title": str(item.get("book_name") or item.get("title") or book_id),
            "author": str(item.get("author") or ""),
            "sourceUrl": str(item.get("book_url") or ""),
            "coverUrl": item.get("cover_url") or None,
            "latestChapter": item.get("latest_chapter") or None,
        })
    emit("result", items=items)


async def do_preview(payload: dict[str, Any]) -> None:
    provider = str(payload["provider"])
    book_id = str(payload["bookId"])
    source_url = str(payload.get("sourceUrl") or "")
    work_dir = Path(payload["workDir"])
    work_dir.mkdir(parents=True, exist_ok=True)
    client = make_client(provider, work_dir, work_dir / "preview-output")
    async with client:
        enforce_public_only(client)
        info = await client.get_book_info(book_id=book_id)
    emit("result", preview=normalized_preview(provider, book_id, source_url, info))


async def do_health(payload: dict[str, Any]) -> None:
    from novel_downloader.infra.persistence.chapter_storage import ChapterStorage
    from novel_downloader.schemas import BookConfig

    provider = str(payload["provider"])
    book_id = str(payload["bookId"])
    work_dir = Path(payload["workDir"])
    work_dir.mkdir(parents=True, exist_ok=True)
    client = make_client(provider, work_dir, work_dir / "health-output")
    async with client:
        enforce_public_only(client)
        info = await client.get_book_info(book_id=book_id)
        chapters = flatten_chapters(info)
        first = next((chapter for chapter in chapters if chapter["accessible"]), None)
        if first is None:
            raise LookupError("目录中没有可检查的公开免费章节")
        book = BookConfig(book_id=book_id, start_id=first["id"], end_id=first["id"])
        await client.download_book(book, ui=JsonDownloadUI())

    storage_path = work_dir / "raw" / provider / book_id
    with ChapterStorage(storage_path, filename="chapter.raw.sqlite") as storage:
        chapter = storage.get_chapters([first["id"]]).get(first["id"])
    if not str((chapter or {}).get("content") or "").strip():
        raise RuntimeError("首个公开章节为空、被加密或平台结构已变化")
    emit("result", health={
        "ok": True,
        "provider": provider,
        "bookId": book_id,
        "title": str(info.get("book_name") or book_id),
        "chapterTitle": first["title"],
    })


class JsonDownloadUI:
    async def on_start(self, _book: Any) -> None:
        emit("stage", message="开始读取公开免费章节")

    async def on_progress(self, done: int, total: int) -> None:
        emit("progress", current=done, total=total)

    async def on_complete(self, _book: Any) -> None:
        emit("stage", message="章节下载完成，正在导出文件")


async def do_download(payload: dict[str, Any]) -> None:
    from novel_downloader.infra.persistence.chapter_storage import ChapterStorage
    from novel_downloader.schemas import BookConfig, ExporterConfig

    provider = str(payload["provider"])
    book_id = str(payload["bookId"])
    source_url = str(payload.get("sourceUrl") or "")
    work_dir = Path(payload["workDir"])
    output_dir = Path(payload["outputDir"])
    work_dir.mkdir(parents=True, exist_ok=True)
    output_dir.mkdir(parents=True, exist_ok=True)
    client = make_client(provider, work_dir, output_dir)

    async with client:
        enforce_public_only(client)
        info = await client.get_book_info(book_id=book_id)
        chapters = flatten_chapters(info)
        if not chapters:
            raise LookupError("没有读取到公开章节目录")
        start = max(1, int(payload.get("rangeStart") or 1))
        end = min(len(chapters), int(payload.get("rangeEnd") or len(chapters)))
        if start > end:
            raise ValueError("章节范围无效")
        selected = chapters[start - 1 : end]
        book = BookConfig(
            book_id=book_id,
            start_id=selected[0]["id"],
            end_id=selected[-1]["id"],
        )
        preview = normalized_preview(provider, book_id, source_url, info)
        emit("metadata", preview=preview, selectedTotal=len(selected))
        await client.download_book(book, ui=JsonDownloadUI())

    exporter = ExporterConfig(
        render_missing_chapter=False,
        append_timestamp=False,
        filename_template="{title}_{author}",
        include_picture=False,
        split_mode="book",
    )
    results = client.export_book(
        book,
        cfg=exporter,
        formats=[str(value) for value in payload.get("formats", ["txt"])],
    )
    files = [str(path.resolve()) for paths in results.values() for path in paths if path.is_file()]

    plan_ids = [chapter["id"] for chapter in selected]
    storage_path = work_dir / "raw" / provider / book_id
    missing: list[int] = []
    with ChapterStorage(storage_path, filename="chapter.raw.sqlite") as storage:
        stored = storage.get_chapters(plan_ids)
        for offset, chapter_id in enumerate(plan_ids):
            chapter = stored.get(chapter_id)
            content = str((chapter or {}).get("content") or "").strip()
            if not content:
                missing.append(start + offset)

    if not files:
        raise RuntimeError("章节已抓取，但没有生成可用的 TXT/EPUB 文件")
    emit(
        "complete",
        files=files,
        missingChapters=missing,
        downloadedChapters=len(selected) - len(missing),
        total=len(selected),
    )


async def main() -> None:
    if len(sys.argv) != 3:
        raise ValueError("usage: bridge.py <search|preview|download> <json-payload>")
    operation = sys.argv[1]
    payload = json.loads(sys.argv[2])
    if operation == "search":
        await do_search(payload)
    elif operation == "preview":
        await do_preview(payload)
    elif operation == "health":
        await do_health(payload)
    elif operation == "download":
        await do_download(payload)
    else:
        raise ValueError(f"unsupported operation: {operation}")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception as exc:
        emit("error", message=str(exc), errorType=type(exc).__name__)
        raise SystemExit(1)
