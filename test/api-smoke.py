#!/usr/bin/env python3
"""dsh-paper-reader 安装后的真实 HTTP 冒烟测试。

用法：
  python3 test/api-smoke.py [--base http://127.0.0.1:49289] [--pdf ../../huang2021_genomebiol_gastric_promoter.pdf]

逐项检查：health / upload / page / page-image / figure-image / search / translate(SSE)
/ chat(SSE) / xray(SSE, 可能 30-90s，成功后会写缓存，第二次应秒回 _cached=true)。
"""
import argparse
import json
import os
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

PASS = 0
FAIL = 0
NOTES = []


def report(name, ok, detail=""):
    global PASS, FAIL
    if ok:
        PASS += 1
        print(f"  ✓ {name}" + (f"  [{detail}]" if detail else ""))
    else:
        FAIL += 1
        print(f"  ✗ {name}  {detail}")
        NOTES.append(f"{name}: {detail}")


def request(base, path, method="GET", body=None, headers=None, timeout=300):
    url = base.rstrip("/") + path
    data = None
    hdrs = dict(headers or {})
    if body is not None:
        if isinstance(body, (dict, list)):
            data = json.dumps(body).encode()
            hdrs.setdefault("content-type", "application/json")
        else:
            data = body
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.status, resp.headers, resp.read()


def json_request(base, path, **kwargs):
    status, headers, raw = request(base, path, **kwargs)
    return status, json.loads(raw.decode())


def sse_request(base, path, body, timeout=300):
    """返回 (frames, elapsed)。"""
    started = time.time()
    status, headers, _ = (None, None, None)
    req = urllib.request.Request(
        base.rstrip("/") + path,
        data=json.dumps(body).encode(),
        method="POST",
        headers={"content-type": "application/json"},
    )
    frames = []
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        ctype = resp.headers.get("content-type", "")
        if "text/event-stream" not in ctype:
            raise AssertionError(f"不是 SSE 响应: {ctype}")
        for raw_line in resp:
            line = raw_line.decode("utf-8", "replace").strip()
            if not line.startswith("data: "):
                continue
            try:
                frame = json.loads(line[6:])
            except json.JSONDecodeError:
                continue
            frames.append(frame)
            if frame.get("type") == "done":
                break
    return frames, round(time.time() - started, 2)


def png_ok(raw):
    return len(raw) > 8 and raw[:8] == b"\x89PNG\r\n\x1a\n"


def find_frame(frames, kind):
    for frame in frames:
        if frame.get("type") == kind:
            return frame
    return None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://127.0.0.1:49289")
    parser.add_argument("--pdf", default=os.path.join(os.path.dirname(__file__), "..", "..", "..", "huang2021_genomebiol_gastric_promoter.pdf"))
    args = parser.parse_args()
    base = args.base

    pdf_path = os.path.abspath(args.pdf)
    if not os.path.isfile(pdf_path):
        print(f"找不到测试 PDF：{pdf_path}")
        return 2

    print(f"base: {base}\nPDF:  {pdf_path}\n")

    # 1. health
    try:
        status, health = json_request(base, "/paper-reader/health")
        engine = health.get("engine") or {}
        model = health.get("model") or {}
        report("GET /health", status == 200 and health.get("ok") is True,
               f"pymupdf={engine.get('pymupdf')} model={model.get('model')} vision={model.get('vision')}")
        if not engine.get("pymupdf"):
            NOTES.append(f"PDF 引擎不可用: {engine}")
        if not model.get("available"):
            NOTES.append(f"模型不可用: {model}")
    except Exception as exc:  # noqa: BLE001
        report("GET /health", False, repr(exc))
        print("\n宿主不可达，后续测试跳过。")
        return 1

    # 2. upload
    doc = None
    try:
        with open(pdf_path, "rb") as handle:
            payload = handle.read()
        name = urllib.parse.quote(os.path.basename(pdf_path))
        status, doc = json_request(
            base,
            "/paper-reader/upload",
            method="POST",
            body=payload,
            headers={"content-type": "application/pdf", "x-paper-name": name},
            timeout=300,
        )
        page_count = (doc.get("doc") or {}).get("pageCount")
        report("POST /upload", status == 200 and doc.get("ok") is True and bool(page_count), f"pages={page_count} cached={doc.get('cached')}")
    except Exception as exc:  # noqa: BLE001
        report("POST /upload", False, repr(exc))
        return 1

    doc = doc["doc"]
    doc_id = doc["docId"]

    # 3. page
    try:
        lines = 0
        status, page_body = json_request(base, f"/paper-reader/page?docId={doc_id}&n=0")
        page = page_body.get("page") or {}
        lines = len(page.get("lines") or [])
        sample = ((page.get("lines") or [{}])[0] or {}).get("text", "")[:60]
        report("GET /page", status == 200 and lines > 5, f"lines={lines} sample={sample!r}")
    except Exception as exc:  # noqa: BLE001
        report("GET /page", False, repr(exc))

    # 4. page image
    try:
        status, headers, raw = request(base, f"/paper-reader/page-image?docId={doc_id}&n=0&w=1200", timeout=120)
        report("GET /page-image", status == 200 and png_ok(raw), f"{len(raw)} bytes")
    except Exception as exc:  # noqa: BLE001
        report("GET /page-image", False, repr(exc))

    # 5. figure image（如果有图）
    figures = doc.get("figures") or []
    if not figures:
        report("GET /figure-image", False, "文档没检测到图（figures=0）")
    else:
        try:
            figure = figures[0]
            status, headers, raw = request(
                base,
                f"/paper-reader/figure-image?docId={doc_id}&fig={urllib.parse.quote(figure['id'])}",
                timeout=120,
            )
            report("GET /figure-image", status == 200 and png_ok(raw), f"{figure.get('label')} page={figure.get('page')} {len(raw)} bytes")
        except Exception as exc:  # noqa: BLE001
            report("GET /figure-image", False, repr(exc))

    # 6. search
    try:
        status, body = json_request(base, f"/paper-reader/search?docId={doc_id}&q=promoter&limit=5")
        hits = body.get("hits") or []
        report("GET /search", status == 200 and len(hits) > 0, f"hits={len(hits)}")
    except Exception as exc:  # noqa: BLE001
        report("GET /search", False, repr(exc))

    page_text = ""
    try:
        status, page_body = json_request(base, f"/paper-reader/page?docId={doc_id}&n=1")
        page_text = " ".join(line.get("text", "") for line in (page_body.get("page") or {}).get("lines") or [])[:400]
    except Exception:
        page_text = "Long-read transcriptome sequencing reveals promoter diversity in gastric cancer."

    # 7. translate
    try:
        frames, elapsed = sse_request(base, "/paper-reader/translate", {"docId": doc_id, "text": page_text or "promoter diversity"}, timeout=180)
        result = find_frame(frames, "result")
        deltas = [f for f in frames if f.get("type") == "delta"]
        ok = bool(result and result.get("translation")) and len(deltas) > 0
        report("POST /translate (SSE)", ok, f"deltas={len(deltas)} {elapsed}s → {(result or {}).get('translation', '')[:40]!r}")
    except Exception as exc:  # noqa: BLE001
        report("POST /translate (SSE)", False, repr(exc))

    # 8. chat
    try:
        frames, elapsed = sse_request(
            base,
            "/paper-reader/chat",
            {
                "docId": doc_id,
                "messages": [{"role": "user", "content": "这篇论文里 promoter diversity 具体指什么？用中文解释。"}],
                "focus": {"page": 0},
            },
            timeout=180,
        )
        result = find_frame(frames, "result")
        reply = (result or {}).get("reply", "")
        report("POST /chat (SSE)", bool(reply) and len(reply) > 10, f"{elapsed}s → {reply[:50]!r}")
    except Exception as exc:  # noqa: BLE001
        report("POST /chat (SSE)", False, repr(exc))

    # 9. xray（两次，第二次应为缓存）
    try:
        frames, elapsed = sse_request(base, "/paper-reader/xray", {"docId": doc_id}, timeout=420)
        result = find_frame(frames, "result")
        xray = (result or {}).get("xray") or {}
        statuses = [f for f in frames if f.get("type") == "status"]
        ok = bool(xray.get("one_liner")) and len(xray.get("tldr") or []) > 0 and len(xray.get("terms") or []) > 0
        if xray.get("_cached"):
            NOTES.append("X-ray 是缓存结果（之前生成过），建议加 force 重新验证生成链路")
        report(
            "POST /xray (SSE)",
            ok,
            f"status={len(statuses)} {elapsed}s tldr={len(xray.get('tldr') or [])} findings={len(xray.get('key_findings') or [])} terms={len(xray.get('terms') or [])} cached={xray.get('_cached')}",
        )
        if xray.get("one_liner"):
            print(f"     one_liner: {xray['one_liner']}")
        frames2, elapsed2 = sse_request(base, "/paper-reader/xray", {"docId": doc_id}, timeout=120)
        xray2 = (find_frame(frames2, "result") or {}).get("xray") or {}
        report("POST /xray 缓存命中", xray2.get("_cached") is True, f"{elapsed2}s")
    except Exception as exc:  # noqa: BLE001
        report("POST /xray (SSE)", False, repr(exc))

    # 10. 错误分支（500 走 urllib 的 HTTPError，需要从异常里读 body）
    try:
        status, body = None, None
        try:
            status, body = json_request(base, f"/paper-reader/page?docId={doc_id}&n=9999")
        except urllib.error.HTTPError as exc:
            status = exc.code
            body = json.loads(exc.read().decode() or "{}")
        report("错误分支: 页码越界", status == 500 and body.get("ok") is False, str(body.get("error", ""))[:60])
    except Exception as exc:  # noqa: BLE001
        report("错误分支: 页码越界", False, repr(exc))

    print(f"\n{PASS} passed, {FAIL} failed")
    if NOTES:
        print("\n注意事项:")
        for note in NOTES:
            print(f"  - {note}")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
