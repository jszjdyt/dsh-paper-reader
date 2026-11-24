#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dsh-paper-reader —— PDF 子进程 worker（PyMuPDF）

协议（见 CONTRACT.md 第 3 节）：
  每次 spawn 一个新进程；stdin 传入 **一个** JSON 命令，stdout 只输出 **一个** JSON；
  stderr 只放诊断日志。

命令：
  {"cmd":"parse","path":"/abs/x.pdf"}
    → {"ok":true,"meta":{...},"pageCount":N,"pages":[...],"outline":[...],
       "sections":[...],"figures":[...],"fullText":"...","fullTextByPage":[...]}
  {"cmd":"render-page","path":"/abs/x.pdf","n":0,"width":1400,"out":"/abs/out.png"}
    → {"ok":true,"width":1400,"height":1980}
  {"cmd":"render-figure","path":"/abs/x.pdf","page":2,"rect":{...},"width":1600,"out":"/abs/out.png"}
    → {"ok":true,"width":1600,"height":N}

失败：stdout 输出 {"ok":false,"error":"人类可读原因"} 并以非零退出码结束。

坐标约定：PDF point（72dpi），原点左上，x0/y0/x1/y1 浮点；页码 n 从 0 开始。
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
import traceback

try:
    import fitz  # PyMuPDF
except Exception as exc:  # pragma: no cover - 只在环境缺依赖时发生
    fitz = None
    _FITZ_IMPORT_ERROR = exc
else:
    _FITZ_IMPORT_ERROR = None

# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------

# 常见“隐形/特殊空格”字符（NFKC 不会全处理，需要手工替换）
_SPACE_MAP = {
    "\xa0": " ",  # NBSP
    "\u2002": " ",  # EN SPACE
    "\u2003": " ",  # EM SPACE
    "\u2009": " ",  # THIN SPACE
    "\u202f": " ",  # NARROW NBSP
}
_ZERO_WIDTH = ("\u200b", "\u200c", "\u200d", "\u2060", "\ufeff")


def log(message: str) -> None:
    """stderr 诊断（stdout 只能有 JSON）。"""
    try:
        print(f"[pdf-worker] {message}", file=sys.stderr, flush=True)
    except Exception:
        pass


def clean_span_text(value: str) -> str:
    """单个 span 的轻量清洗：保留首尾空格（用于 span 拼接判断）。"""
    text = unicodedata_normalize(str(value or ""))
    for ch in _ZERO_WIDTH:
        text = text.replace(ch, "")
    for src, dst in _SPACE_MAP.items():
        text = text.replace(src, dst)
    return text


def normalize_text(value) -> str:
    """通用文本规范化：NFKC + 去零宽字符 + 统一空白 + trim。"""
    text = unicodedata_normalize(str(value or ""))
    for ch in _ZERO_WIDTH:
        text = text.replace(ch, "")
    for src, dst in _SPACE_MAP.items():
        text = text.replace(src, dst)
    return " ".join(text.split())


def unicodedata_normalize(value: str) -> str:
    try:
        import unicodedata

        return unicodedata.normalize("NFKC", value)
    except Exception:  # pragma: no cover
        return value


def finalize_line_text(text: str) -> str:
    """行文本收尾：压空白、去掉标点前的多余空格、去掉左括号后的空格。"""
    text = re.sub(r"[ \t\r\n]+", " ", text)
    text = text.strip()
    text = re.sub(r"\s+([,.;:!?%)\]}>])", r"\1", text)
    text = re.sub(r"([(\[{<])\s+", r"\1", text)
    return text.strip()


def round2(value: float) -> float:
    try:
        number = float(value)
    except Exception:
        return 0.0
    if not math.isfinite(number):
        return 0.0
    return round(number, 2)


def rect_of(value):
    """宽松的 Rect 构造：支持 Rect / (x0,y0,x1,y1) / {x0,y0,x1,y1}。"""
    if value is None:
        return None
    try:
        if isinstance(value, dict):
            if "rect" in value:
                return rect_of(value["rect"])
            if not all(key in value for key in ("x0", "y0", "x1", "y1")):
                return None
            rect = fitz.Rect(
                float(value["x0"]), float(value["y0"]), float(value["x1"]), float(value["y1"])
            )
        else:
            rect = fitz.Rect(value)
    except Exception:
        return None
    if abs(rect) <= 0 and rect.is_empty:
        return None
    return rect


def rect_area(rect) -> float:
    return max(0.0, float(rect.width)) * max(0.0, float(rect.height))


def intersect_area(a, b) -> float:
    x0 = max(a.x0, b.x0)
    y0 = max(a.y0, b.y0)
    x1 = min(a.x1, b.x1)
    y1 = min(a.y1, b.y1)
    if x1 <= x0 or y1 <= y0:
        return 0.0
    return (x1 - x0) * (y1 - y0)


# ---------------------------------------------------------------------------
# 文本行提取
# ---------------------------------------------------------------------------


def join_spans(spans) -> str:
    """把一行的 span 文本拼起来。

    契约要求“行 text 用空格连接 span 文本”。这里做的是同等语义的智能拼接：
    span 之间 x 间隙明显（> ~0.16 em）或 span 自带前后空格时加空格，紧挨着的
    span（上标、字距切分）直接相连。这样既保证词之间不断开，也避免把 “CD4+”
    拼成 “CD4 +”，对划词/翻译更友好。
    """
    parts = []
    prev_x1 = None
    for span in spans or []:
        raw = clean_span_text(span.get("text") or "")
        if not raw:
            continue
        if not raw.strip():
            if parts and not parts[-1].endswith(" "):
                parts.append(" ")
            continue
        try:
            size = float(span.get("size") or 0.0)
            bbox = span.get("bbox") or (0, 0, 0, 0)
            x0 = float(bbox[0])
            x1 = float(bbox[2])
        except Exception:
            size, x0, x1 = 0.0, 0.0, 0.0
        if prev_x1 is not None and parts and not parts[-1].endswith(" ") and not raw[:1].isspace():
            gap = x0 - prev_x1
            if gap > max(1.0, 0.16 * max(size, 1.0)) and raw[0] not in ",.;:!?%)]}":
                parts.append(" ")
        parts.append(raw)
        prev_x1 = x1
    return finalize_line_text("".join(parts))


def extract_page_lines(page) -> list[dict]:
    """提取一页的所有文本行（按块序 → 行序）。

    用 TEXTFLAGS_TEXT（不含 TEXT_PRESERVE_IMAGES）取 dict：位图块由
    page.get_image_info() 单独拿 bbox——大图页上速度快一个数量级。
    """
    lines: list[dict] = []
    flags = getattr(
        fitz,
        "TEXTFLAGS_TEXT",
        fitz.TEXT_PRESERVE_LIGATURES | fitz.TEXT_PRESERVE_WHITESPACE | fitz.TEXT_MEDIABOX_CLIP,
    )
    try:
        data = page.get_text("dict", flags=flags)
    except Exception as exc:  # pragma: no cover
        log(f"get_text 失败 page={page.number}: {exc}")
        return lines
    for block in data.get("blocks") or []:
        if block.get("type") != 0:
            continue
        for line in block.get("lines") or []:
            spans = line.get("spans") or []
            text = join_spans(spans)
            if not text:
                continue
            rect = rect_of(line.get("bbox"))
            if rect is None:
                rect = None
                for span in spans:
                    span_rect = rect_of(span.get("bbox"))
                    if span_rect is None:
                        continue
                    rect = span_rect if rect is None else (rect | span_rect)
            if rect is None or rect.width <= 0.5 or rect.height < 0.5:
                continue
            sizes = []
            for span in spans:
                try:
                    sizes.append(float(span.get("size") or 0.0))
                except Exception:
                    pass
            lines.append(
                {
                    "text": text,
                    "bbox": rect,
                    "size": max(sizes) if sizes else 0.0,
                }
            )
    return lines


# ---------------------------------------------------------------------------
# 页眉/页脚、页码、版权等“版式噪音”
# ---------------------------------------------------------------------------

PAGE_NUMBER_RES = [
    re.compile(r"^page\s+\d+(?:\s*(?:of|/)\s*\d+)?$", re.I),
    re.compile(r"^\d+\s*(?:of|/)\s*\d+$"),
    re.compile(r"^\d+\s*\(\s*\d+\s+of\s+\d+\s*\)$", re.I),
    re.compile(r"^\d{1,4}$"),
    re.compile(r"^(?:page\s*)?\d+\s*(?:of|/)\s*\d+$", re.I),
]

NOISE_WORDS_RE = re.compile(
    r"(?:^©|^\(c\)\s*\d{4}|^doi\b|^https?://doi\.org|^doi\.org|"
    r"^(?:received|accepted|revised|published(?:\s+online)?|online)\b[:\s]|"
    r"ORCID identification number|This article is licensed|Creative Commons|"
    r"creativecommons|Public Domain Dedication|credit line to the data|CC BY|"
    r"licen[cs]e, visit|wileyonlinelibrary\.com|advancedsciencenews\.com|"
    r"^www\.|^https?://)",
    re.I,
)


def detect_margin_noise(pages_lines: list[list[dict]], page_heights: list[float]) -> list[set[int]]:
    """找出每页的页眉/页脚/页码行（返回每页要丢弃的行下标集合）。

    规则：
      1. 位于上下 8% 版心外且在整份文档里重复出现的同一行（跑动页眉/页脚）；
      2. 明显是页码的行（Page 3 of 24 / 2203298 (6 of 13) / 3）；
      3. 图注行永不丢（避免把页面底部的 caption 当页脚）。
    """
    page_count = len(pages_lines)
    counts: dict[str, int] = {}
    for page_index, lines in enumerate(pages_lines):
        height = page_heights[page_index]
        for line in lines:
            if not is_margin_line(line, height):
                continue
            key = line["text"].lower()
            counts[key] = counts.get(key, 0) + 1
    threshold = max(3, int(page_count * 0.3))

    noise: list[set[int]] = []
    for page_index, lines in enumerate(pages_lines):
        height = page_heights[page_index]
        drop: set[int] = set()
        for index, line in enumerate(lines):
            if not is_margin_line(line, height):
                continue
            text = line["text"]
            if CAPTION_RE.match(text):
                continue
            if any(pattern.match(text) for pattern in PAGE_NUMBER_RES):
                drop.add(index)
                continue
            if counts.get(text.lower(), 0) >= threshold:
                drop.add(index)
        noise.append(drop)
    return noise


def is_margin_line(line: dict, height: float) -> bool:
    bbox = line["bbox"]
    return bbox.y1 <= height * 0.09 or bbox.y0 >= height * 0.92


# 出现在行中间也算噪音的版权/许可片段
INLINE_NOISE_RE = re.compile(
    r"creativecommons|Public Domain Dedication|credit line to the data|"
    r"unless otherwise stated in a credit line|licensed under a Creative Commons|"
    r"Creative Commons|permission directly from the copyright|"
    r"permits use, sharing, adaptation",
    re.I,
)

EMAIL_LINE_RE = re.compile(r"^(?:[\w.+-]+@[\w.-]+\.[a-z]{2,})(?:[\s,;]+[\w.+-]+@[\w.-]+\.[a-z]{2,})*$", re.I)


def is_noise_line(text: str) -> bool:
    """供全文/章节正文使用的内容噪音过滤（版权、DOI、页眉页脚、网址、邮箱等）。"""
    stripped = text.strip()
    if not stripped:
        return True
    if NOISE_WORDS_RE.match(stripped):
        return True
    if INLINE_NOISE_RE.search(stripped):
        return True
    if any(pattern.match(stripped) for pattern in PAGE_NUMBER_RES):
        return True
    if EMAIL_LINE_RE.match(stripped):
        return True
    return False



# ---------------------------------------------------------------------------
# 图注 / figures 检测
# ---------------------------------------------------------------------------

CAPTION_RE = re.compile(
    r"^(?P<prefix>(?:Extended\s+Data\s+|Supplementary\s+)?(?:Fig(?:ure)?|Table|Scheme))"
    r"\s*\.?\s*(?P<num>\d+)(?=\s|$|[.:;,\-–—])",
    re.I,
)

STUB_RE = re.compile(
    r"^(?:Fig(?:ure)?|Table|Scheme)\s*\.?\s*\d+\s*[.,:]?\s*"
    r"(?:\(?\s*(?:see|See)\s+(?:the\s+)?legend\s+on\s+(?:the\s+)?(?:previous|next)\s+page|"
    r"continued|cont\.)",
    re.I,
)


def caption_label(text: str) -> str:
    match = CAPTION_RE.match(text or "")
    if not match:
        return ""
    prefix = " ".join(match.group("prefix").split()).lower()
    number = match.group("num")
    lead = ""
    if "extended" in prefix:
        lead = "Extended Data "
    elif "supplementary" in prefix:
        lead = "Supplementary "
    if "table" in prefix:
        name = "Table "
    elif "scheme" in prefix:
        name = "Scheme "
    else:
        name = "Fig. "
    return f"{lead}{name}{number}".strip()


def join_caption_parts(parts: list[str]) -> str:
    """把图注的多行拼成一段：行尾连字符 + 小写开头 → 直接连（保留连字符）。"""
    out = ""
    for part in parts:
        part = part.strip()
        if not part:
            continue
        if not out:
            out = part
            continue
        if out.endswith("-") and part[:1].islower():
            out += part
        else:
            out += " " + part
    return out


def caption_paragraph(lines: list[dict], index: int) -> dict:
    """从 caption 首行出发，向下合并同段落的续行。"""
    first = lines[index]
    parts = [first["text"]]
    last = first
    x0 = first["bbox"].x0
    consumed = [index]
    cursor = index + 1
    while cursor < len(lines) and len(parts) < 80:
        nxt = lines[cursor]
        if CAPTION_RE.match(nxt["text"]):
            break
        if nxt["bbox"].y0 < last["bbox"].y0 - 1.0:
            break
        gap = nxt["bbox"].y0 - last["bbox"].y1
        if gap > 6.5:
            break
        if abs(nxt["bbox"].x0 - x0) > 30:
            break
        if nxt["size"] > last["size"] + 2.5:
            break
        parts.append(nxt["text"])
        consumed.append(cursor)
        last = nxt
        cursor += 1
    text = join_caption_parts(parts)
    return {"text": text, "label": caption_label(first["text"]), "line": first, "indexes": consumed}


def build_caption_index(lines: list[dict]) -> list[dict]:
    """返回本页所有图注段落（caption 行 + 续行）。"""
    captions: list[dict] = []
    consumed: set[int] = set()
    for index, line in enumerate(lines):
        if index in consumed:
            continue
        if not CAPTION_RE.match(line["text"]):
            continue
        paragraph = caption_paragraph(lines, index)
        consumed.update(paragraph["indexes"])
        captions.append(paragraph)
    return captions


def is_stub_caption(text: str) -> bool:
    lowered = (text or "").lower()
    if "legend on previous page" in lowered or "legend on the previous page" in lowered:
        return True
    if "legend on next page" in lowered or "legend on the next page" in lowered:
        return True
    return bool(STUB_RE.match(text or ""))


# --- 位图 / 矢量 figure 候选 ---


def rects_should_merge(a, b) -> bool:
    inter = intersect_area(a, b)
    area_a = rect_area(a)
    area_b = rect_area(b)
    union = area_a + area_b - inter
    if union <= 0:
        return False
    if inter / union > 0.6:
        return True
    overlap_y = min(a.y1, b.y1) - max(a.y0, b.y0)
    overlap_x = min(a.x1, b.x1) - max(a.x0, b.x0)
    gap_x = max(a.x0, b.x0) - min(a.x1, b.x1)
    gap_y = max(a.y0, b.y0) - min(a.y1, b.y1)
    if overlap_y > 0.4 * min(a.height, b.height) and 0 <= gap_x <= 8:
        return True
    if overlap_x > 0.4 * min(a.width, b.width) and 0 <= gap_y <= 8:
        return True
    return False


def merge_rects(rects) -> list:
    """合并重叠 / 紧邻的位图块（多面板图常被切成多块）。"""
    result = []
    for rect in rects:
        rect = rect_of(rect)
        if rect is None:
            continue
        placed = False
        for index, existing in enumerate(result):
            if rects_should_merge(existing, rect):
                result[index] = existing | rect
                placed = True
                break
        if not placed:
            result.append(rect)
    changed = True
    while changed and len(result) > 1:
        changed = False
        merged: list = []
        for rect in result:
            placed = False
            for index, existing in enumerate(merged):
                if rects_should_merge(existing, rect):
                    merged[index] = existing | rect
                    changed = True
                    placed = True
                    break
            if not placed:
                merged.append(rect)
        result = merged
    return result


def bitmap_candidates(page_rect, image_info_rects) -> list:
    """位图 figure 候选：合并后过滤（<80x80pt、过小、整页大图、页眉页脚小图标）。"""
    page_area = rect_area(page_rect)
    if page_area <= 0:
        return []
    merged = merge_rects(list(image_info_rects))
    keep = []
    for rect in merged:
        width, height = rect.width, rect.height
        area = rect_area(rect)
        if width < 80 and height < 80:
            continue
        if width < 40 or height < 40:
            continue
        if area < 0.004 * page_area:
            continue
        if area >= 0.92 * page_area:
            continue  # 整页大图（扫描页）
        in_header = rect.y1 <= page_rect.height * 0.10
        in_footer = rect.y0 >= page_rect.height * 0.92
        if (in_header or in_footer) and area < 0.03 * page_area:
            continue
        keep.append(rect)
    return keep


def vector_candidates(page, page_rect) -> list:
    """矢量 figure 候选：cluster_drawings() 的簇，区域内绘图对象 ≥15 且面积 ≥3%。"""
    page_area = rect_area(page_rect)
    if page_area <= 0:
        return []
    try:
        drawings = page.get_drawings()
    except Exception as exc:  # pragma: no cover
        log(f"get_drawings 失败 page={page.number}: {exc}")
        return []
    if len(drawings) < 15:
        return []
    try:
        clusters = page.cluster_drawings()
    except Exception as exc:  # pragma: no cover
        log(f"cluster_drawings 失败 page={page.number}: {exc}")
        return []
    result = []
    for cluster in clusters:
        rect = rect_of(cluster)
        if rect is None:
            continue
        rect = rect & page_rect
        if rect is None or rect.is_empty:
            continue
        area = rect_area(rect)
        if area < 0.03 * page_area or area >= 0.92 * page_area:
            continue
        count = 0
        for drawing in drawings:
            drawing_rect = drawing.get("rect")
            if drawing_rect is None:
                continue
            if intersect_area(drawing_rect, rect) > 0:
                count += 1
        if count < 15:
            continue
        result.append({"rect": rect, "drawings": count})
    return result


def dedupe_candidates(candidates: list[dict]) -> list[dict]:
    """IoU>0.5 视为同一 figure；近完全包含时按面积比判断是“子面板”还是“外框”。"""
    ordered = sorted(candidates, key=lambda c: (c["rect"].y0, c["rect"].x0, c["priority"]))
    result: list[dict] = []
    for candidate in ordered:
        rect = candidate["rect"]
        area = rect_area(rect)
        absorbed = False
        for index, other in enumerate(result):
            other_rect = other["rect"]
            other_area = rect_area(other_rect)
            inter = intersect_area(rect, other_rect)
            if inter <= 0:
                continue
            union = area + other_area - inter
            iou = inter / union if union > 0 else 0.0
            if iou > 0.5:
                # 同图：位图（priority 1）优先，保持裁剪更紧的矩形
                if candidate["priority"] < other["priority"]:
                    result[index] = candidate
                absorbed = True
                break
            containment = inter / min(area, other_area) if min(area, other_area) > 0 else 0.0
            if containment > 0.85:
                ratio = max(area, other_area) / min(area, other_area)
                if ratio >= 1.8:
                    keeper = candidate if area > other_area else other
                elif candidate["priority"] < other["priority"]:
                    keeper = candidate
                elif other["priority"] < candidate["priority"]:
                    keeper = other
                else:
                    keeper = candidate if area >= other_area else other
                if keeper is candidate:
                    result[index] = candidate
                absorbed = True
                break
        if not absorbed:
            result.append(candidate)
    return result


def attach_caption(figure_rect, page_index: int, pages_captions: list[list[dict]]):
    """给 figure 找 caption：同页就近（下方优先），找不到就看下一页。"""
    best_score = None
    best_caption = None
    for caption in pages_captions[page_index]:
        cap_rect = caption["line"]["bbox"]
        below = cap_rect.y0 - figure_rect.y1
        above = figure_rect.y0 - cap_rect.y1
        if -6 <= below <= 90:
            score = below
        elif -6 <= above <= 45:
            score = above + 30
        else:
            continue
        if best_score is None or score < best_score:
            best_score = score
            best_caption = caption
    if best_caption is not None:
        return best_caption
    next_index = page_index + 1
    if next_index < len(pages_captions) and pages_captions[next_index]:
        lowered = min(pages_captions[next_index], key=lambda cap: cap["line"]["bbox"].y0)
        return lowered
    return None


def resolve_stub_caption(caption: dict | None, page_index: int, pages_captions: list[list[dict]]):
    """“Fig. 1 (See legend on previous page.)” 这类占位图注，换成完整图注。"""
    if caption is None or not is_stub_caption(caption["text"]):
        return caption
    label = caption["label"]
    for direction in (-1, 1):
        candidate_index = page_index + direction
        if not 0 <= candidate_index < len(pages_captions):
            continue
        for other in pages_captions[candidate_index]:
            if other["label"] == label and not is_stub_caption(other["text"]):
                return other
    return caption


def detect_page_figures(page, page_index: int, pages_captions):
    """检测本页的 figure 候选 + caption，返回 [{rect, page, label, caption, kind}]。"""
    page_rect = page.rect
    page_area = rect_area(page_rect)
    if page_area <= 0:
        return []
    try:
        image_info = page.get_image_info(xrefs=True)
    except Exception:
        image_info = []
    info_rects = []
    for info in image_info:
        rect = rect_of(info.get("bbox"))
        if rect is not None:
            info_rects.append(rect)

    bitmaps = bitmap_candidates(page_rect, info_rects)
    candidates = [{"rect": rect, "priority": 1, "bitmap": True} for rect in bitmaps]
    for vector in vector_candidates(page, page_rect):
        candidates.append({"rect": vector["rect"], "priority": 2, "bitmap": False})
    candidates = dedupe_candidates(candidates)
    if not candidates:
        return []

    figures = []
    for candidate in candidates:
        rect = candidate["rect"]
        area = rect_area(rect)
        caption = resolve_stub_caption(
            attach_caption(rect, page_index, pages_captions), page_index, pages_captions
        )
        caption_text = caption["text"] if caption else ""
        label = caption["label"] if caption else ""
        if not caption_text and not (candidate["bitmap"] and area >= 0.05 * page_area):
            # 宁缺勿滥：没有图注、又不够大的位图不当 figure（页眉 logo / 小图标）
            continue
        if "table" in label.lower():
            kind = "table"
        else:
            kind = "image" if candidate["bitmap"] else "chart"
            if kind == "chart":
                for bitmap_rect in bitmaps:
                    if intersect_area(rect, bitmap_rect) >= 0.05 * area:
                        kind = "image"
                        break
        figures.append(
            {
                "rect": rect,
                "page": page_index,
                "label": label,
                "caption": caption_text,
                "kind": kind,
            }
        )
    # 每页最多 6 个（按阅读顺序：从上到下）
    figures.sort(key=lambda f: (f["rect"].y0, f["rect"].x0))
    return figures[:6]


# ---------------------------------------------------------------------------
# 章节识别
# ---------------------------------------------------------------------------

KNOWN_HEADING_RE = re.compile(
    r"""^(?:
        abstract | summary | synopsis | keywords? |
        introduction | background |
        results?(?:\s+and\s+discussion)? |
        discussion(?:\s+and\s+conclusions?)? |
        conclusions?(?:\s+and\s+[\w\s\-]+)? |
        methods? | materials\s+and\s+methods | experimental(?:\s+section|\s+procedures)? |
        references | bibliography | literature\s+cited | works\s+cited |
        acknowledg(?:e)?ments? | author\s+contributions? | authors['’]?\s+contributions? |
        competing\s+interests? | conflict\s+of\s+interest | declarations? |
        data\s+availability(?:\s+statement)? |
        availability\s+of\s+data(?:\s+and\s+materials)? |
        funding | supplementary\s+(?:information|materials|data) |
        supporting\s+information | additional\s+(?:files?|information) |
        ethics\s+approval(?:\s+and\s+consent\s+to\s+participate)? |
        consent\s+for\s+publication | author\s+details |
        publisher['’]?s\s+note | review\s+history | peer\s+review\s+information |
        abbreviations | list\s+of\s+abbreviations | glossary
    )\s*:?\s*$""",
    re.I | re.X,
)

NUMBERING_RE = re.compile(r"^(?:\d+(?:\.\d+)*\.?|[IVXLC]+[.)])\s+")

REFERENCE_LIKE_RE = re.compile(
    r"^(?:references?|bibliography|literature\s+cited|works\s+cited|"
    r"supplementary\s+information|supporting\s+information|additional\s+(?:files?|information))$",
    re.I,
)


def is_section_heading(line: dict) -> bool:
    text = line["text"].strip()
    if not text or len(text) > 110:
        return False
    stripped = NUMBERING_RE.sub("", text).strip().rstrip(":").strip()
    if not KNOWN_HEADING_RE.match(stripped):
        return False
    # 正文句子不太可能刚好等于 “Results.”，但为稳妥，句末句号+超长直接排除
    if stripped.endswith((".", "?", "!")) and len(stripped.split()) > 3:
        return False
    return True


def join_body_lines(lines: list[dict]) -> str:
    """把章节正文行拼成段落：页内换行 → 空格/段落换行，跨页 → 空行。"""
    out = ""
    previous = None
    for line in lines:
        text = line["text"]
        if not text:
            continue
        if previous is None:
            out = text
            previous = line
            continue
        same_page = line["page"] == previous["page"]
        gap = line["bbox"].y0 - previous["bbox"].y1
        height = min(previous["bbox"].height, line["bbox"].height) or 8.0
        new_paragraph = (
            (not same_page)
            or gap > max(3.0, 1.5 * height)
            or abs(line["bbox"].x0 - previous["bbox"].x0) > 80
        )
        if not same_page:
            out += "\n\n" + text
        elif new_paragraph:
            out += "\n" + text
        elif out.endswith("-") and text[:1].islower():
            out += text  # 保留连字符，直接接上
        else:
            out += " " + text
        previous = line
    return out


REFERENCE_ITEM_RE = re.compile(
    r"^(?:\[\d{1,3}\]|\d{1,3}[.)](?:\s|$)|Additional\s+file|Supplementary\s+(?:Fig|Table|Movie|Data|Information)|"
    r"Fig(?:ure)?\.?\s*S\d|Table\s*S\d)",
    re.I,
)


def join_reference_lines(lines: list[dict]) -> str:
    """参考文献 / 附录清单：每条 entry 一行；续行合并到当前 entry。"""
    groups: list[str] = []
    for line in lines:
        text = line["text"]
        if not text:
            continue
        if not groups or REFERENCE_ITEM_RE.match(text):
            groups.append(text)
            continue
        previous = groups[-1]
        if previous.endswith("-") and text[:1].islower():
            groups[-1] = previous + text
        else:
            groups[-1] = previous + " " + text
    return "\n".join(groups)


def find_virtual_references(flat_lines: list[dict], positions: list[int]) -> int | None:
    """有些 PDF（如 Advanced Science 模板）没有 "References" 标题行。

    兜底：连续出现 ≥10 条 "[n] ..." 参考文献行、且全文没有 References 标题时，
    把第一条的位置当作虚拟 References 标题。
    """
    real_refs = re.compile(r"^(?:references?|bibliography|literature\s+cited|works\s+cited)$", re.I)
    for position in positions:
        title = flat_lines[position]["text"].strip().rstrip(":").strip()
        if real_refs.match(title):
            return None
    starts = [index for index, line in enumerate(flat_lines) if re.match(r"^\[\d{1,3}\]", line["text"])]
    if len(starts) < 10:
        return None
    return starts[0]


def build_sections(flat_lines: list[dict]) -> list[dict]:
    """在全文档行流上按已知标题切分章节。"""
    positions = [index for index, line in enumerate(flat_lines) if is_section_heading(line)]
    # 去掉紧挨着的同名重复标题（标题跨行重复匹配）
    cleaned = []
    for position in positions:
        if (
            cleaned
            and position - cleaned[-1] <= 1
            and flat_lines[position]["text"].strip().lower()
            == flat_lines[cleaned[-1]]["text"].strip().lower()
        ):
            continue
        cleaned.append(position)
    entries = [(position, None) for position in cleaned]
    virtual = find_virtual_references(flat_lines, cleaned)
    if virtual is not None:
        entries.append((virtual, "References"))
        entries.sort(key=lambda item: item[0])
    sections = []
    for order, (position, forced_title) in enumerate(entries):
        end = entries[order + 1][0] if order + 1 < len(entries) else len(flat_lines)
        heading_line = flat_lines[position]
        title = forced_title or heading_line["text"].strip().rstrip(":").strip()
        start = position if forced_title else position + 1
        body = flat_lines[start:end]
        if REFERENCE_LIKE_RE.match(title):
            text = join_reference_lines(body)
        else:
            text = join_body_lines(body)
        text = text.strip()
        if not text:
            continue
        sections.append(
            {
                "title": title,
                "page": heading_line["page"],
                "text": text[:20000],
            }
        )
    return sections


# ---------------------------------------------------------------------------
# 元数据 / 目录
# ---------------------------------------------------------------------------


def derive_title(lines: list[dict]) -> str:
    if not lines:
        return ""
    largest = max(line["size"] for line in lines)
    if largest <= 0:
        return ""
    picked = [line["text"] for line in lines if line["size"] >= largest - 0.5]
    return normalize_text(" ".join(picked))[:300]


def derive_authors(lines: list[dict]) -> str:
    """元数据缺作者时，从首页大字号行里猜（只做保守兜底）。"""
    if not lines:
        return ""
    largest = max(line["size"] for line in lines)
    if largest <= 0:
        return ""
    candidates = []
    for line in lines:
        text = line["text"]
        if not (largest - 8.0 <= line["size"] <= largest - 1.0):
            continue
        if len(text) < 20 or len(text) > 400:
            continue
        if text.count(",") < 1 and " and " not in text:
            continue
        lowered = text.lower()
        if "www." in lowered or "@" in text or "doi" in lowered:
            continue
        if text.isupper():
            continue
        candidates.append(text)
        if len(candidates) >= 3:
            break
    if not candidates:
        return ""
    joined = normalize_text(" ".join(candidates))
    return joined.strip(" ,;.*")[:500]


def decode_entities(value: str) -> str:
    """PDF 元数据里偶尔出现 HTML 实体（如 &#x02010;），解一下。"""
    text = str(value or "")

    def hex_repl(match):
        try:
            return chr(int(match.group(1), 16))
        except Exception:
            return match.group(0)

    def dec_repl(match):
        try:
            return chr(int(match.group(1), 10))
        except Exception:
            return match.group(0)

    text = re.sub(r"&#x([0-9a-fA-F]+);", hex_repl, text)
    text = re.sub(r"&#(\d+);", dec_repl, text)
    for raw, decoded in (("&amp;", "&"), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", '"'), ("&apos;", "'")):
        text = text.replace(raw, decoded)
    return text


def extract_meta(doc, first_page_lines: list[dict], page_count: int) -> dict:
    metadata = {}
    try:
        metadata = doc.metadata or {}
    except Exception:
        metadata = {}
    title = normalize_text(decode_entities(metadata.get("title") or ""))
    authors = normalize_text(decode_entities(metadata.get("author") or ""))
    subject = normalize_text(decode_entities(metadata.get("subject") or ""))
    if not title:
        title = derive_title(first_page_lines)
    if not authors:
        authors = derive_authors(first_page_lines)
    return {
        "title": title,
        "authors": authors,
        "subject": subject,
        "pageCount": page_count,
    }


def extract_outline(doc, sections: list[dict]) -> list[dict]:
    entries = []
    try:
        toc = doc.get_toc(simple=True) or []
    except Exception:
        toc = []
    seen = set()
    page_count = doc.page_count
    for entry in toc:
        try:
            _, raw_title, raw_page = entry
        except Exception:
            continue
        title = normalize_text(raw_title)
        if not title:
            continue
        try:
            page = int(raw_page) - 1
        except Exception:
            continue
        if page < 0 or page >= page_count:
            continue
        key = (title.lower(), page)
        if key in seen:
            continue
        seen.add(key)
        entries.append({"title": title, "page": page})
    if not entries:
        entries = [{"title": section["title"], "page": section["page"]} for section in sections]
    return entries


# ---------------------------------------------------------------------------
# parse 主流程
# ---------------------------------------------------------------------------


def parse_document(path: str) -> dict:
    doc = open_document(path)
    try:
        if doc.page_count <= 0:
            raise RuntimeError("PDF 没有可读页面")
        pages_lines: list[list[dict]] = []
        pages_captions: list[list[dict]] = []
        pages_rects: list = []

        # 第一遍：文本行 / 图注索引（图注可能在“下一页”，所以先收齐再看图）
        for page_index in range(doc.page_count):
            page = doc[page_index]
            pages_rects.append(page.rect)
            lines = extract_page_lines(page)
            pages_lines.append(lines)
            pages_captions.append(build_caption_index(lines))

        # 第二遍：figures（需要整份文档的 caption 索引，支持跨页图注）
        figures: list[dict] = []
        for page_index in range(doc.page_count):
            page = doc[page_index]
            try:
                page_figures = detect_page_figures(page, page_index, pages_captions)
            except Exception as exc:  # 单页失败不拖垮整篇
                log(f"figure 检测失败 page={page_index}: {exc}")
                page_figures = []
            figures.extend(page_figures)

        # 第三遍：页眉/页脚噪音 + 章节 + 全文
        heights = [rect.height for rect in pages_rects]
        margin_noise = detect_margin_noise(pages_lines, heights)

        pages_output = []
        full_text_pages = []
        full_text_by_page = []
        flat_lines: list[dict] = []
        for page_index, lines in enumerate(pages_lines):
            noise = margin_noise[page_index]
            pages_output.append(
                {
                    "n": page_index,
                    "width": round2(pages_rects[page_index].width),
                    "height": round2(heights[page_index]),
                    "lines": [
                        {
                            "text": line["text"],
                            "x0": round2(line["bbox"].x0),
                            "y0": round2(line["bbox"].y0),
                            "x1": round2(line["bbox"].x1),
                            "y1": round2(line["bbox"].y1),
                        }
                        for line in lines
                    ],
                }
            )
            content_lines = []
            for index, line in enumerate(lines):
                if index in noise:
                    continue
                if is_noise_line(line["text"]):
                    continue
                record = {
                    "text": line["text"],
                    "bbox": line["bbox"],
                    "size": line["size"],
                    "page": page_index,
                }
                content_lines.append(record)
                flat_lines.append(record)
            page_text = "\n".join(record["text"] for record in content_lines)
            full_text_pages.append(page_text)
            full_text_by_page.append({"page": page_index, "text": page_text})

        sections = build_sections(flat_lines)
        outline = extract_outline(doc, sections)
        meta = extract_meta(doc, pages_lines[0] if pages_lines else [], doc.page_count)

        figures.sort(key=lambda figure: (figure["page"], figure["rect"].y0, figure["rect"].x0))
        figures_output = []
        for index, figure in enumerate(figures):
            rect = figure["rect"]
            figures_output.append(
                {
                    "id": f"fig-{index + 1}",
                    "page": figure["page"],
                    "label": figure["label"],
                    "caption": figure["caption"],
                    "kind": figure["kind"],
                    "rect": {
                        "x0": round2(rect.x0),
                        "y0": round2(rect.y0),
                        "x1": round2(rect.x1),
                        "y1": round2(rect.y1),
                    },
                }
            )

        return {
            "ok": True,
            "meta": meta,
            "pageCount": doc.page_count,
            "pages": pages_output,
            "outline": outline,
            "sections": sections,
            "figures": figures_output,
            "fullText": "\f".join(full_text_pages),
            "fullTextByPage": full_text_by_page,
        }
    finally:
        try:
            doc.close()
        except Exception:
            pass


def open_document(path: str):
    if fitz is None:
        raise RuntimeError(f"PyMuPDF 不可用（import fitz 失败）：{_FITZ_IMPORT_ERROR}")
    if not path or not isinstance(path, str):
        raise RuntimeError("缺少 PDF 路径")
    absolute = os.path.abspath(os.path.expanduser(path))
    if not os.path.isfile(absolute):
        raise RuntimeError(f"PDF 不存在：{absolute}")
    try:
        doc = fitz.open(absolute)
    except Exception as exc:
        raise RuntimeError(f"无法打开 PDF：{absolute}（{exc}）") from exc
    if getattr(doc, "needs_pass", False):
        doc.close()
        raise RuntimeError("PDF 已加密，需要密码，暂不支持")
    return doc


# ---------------------------------------------------------------------------
# render 命令
# ---------------------------------------------------------------------------


def ensure_parent_dir(out_path: str) -> None:
    parent = os.path.dirname(os.path.abspath(out_path))
    if parent and not os.path.isdir(parent):
        os.makedirs(parent, exist_ok=True)


def save_pixmap(pixmap, out_path: str) -> dict:
    ensure_parent_dir(out_path)
    pixmap.save(out_path)
    size = os.path.getsize(out_path) if os.path.exists(out_path) else 0
    if size <= 0:
        raise RuntimeError(f"PNG 写入失败：{out_path}")
    return {"ok": True, "width": int(pixmap.width), "height": int(pixmap.height), "bytes": size}


def render_page(path: str, page_number, width, out_path: str) -> dict:
    doc = open_document(path)
    try:
        try:
            number = int(page_number)
        except Exception:
            raise RuntimeError(f"非法页码：{page_number}")
        if number < 0 or number >= doc.page_count:
            raise RuntimeError(f"页码越界：{number}（共 {doc.page_count} 页）")
        try:
            target_width = float(width) if width is not None else 1400.0
        except Exception:
            target_width = 1400.0
        if target_width <= 0:
            target_width = 1400.0
        page = doc[number]
        page_width = float(page.rect.width) or 595.0
        zoom = min(max(target_width / page_width, 0.05), 8.0)
        pixmap = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
        return save_pixmap(pixmap, out_path)
    finally:
        try:
            doc.close()
        except Exception:
            pass


def render_figure(path: str, page_number, rect_payload, width, out_path: str) -> dict:
    doc = open_document(path)
    try:
        try:
            number = int(page_number)
        except Exception:
            raise RuntimeError(f"非法页码：{page_number}")
        if number < 0 or number >= doc.page_count:
            raise RuntimeError(f"页码越界：{number}（共 {doc.page_count} 页）")
        page = doc[number]
        rect = rect_of(rect_payload)
        if rect is None:
            raise RuntimeError("缺少合法的 rect")
        clip = rect & page.rect
        if clip is None or clip.is_empty or clip.width < 1 or clip.height < 1:
            raise RuntimeError(f"rect 与页面无交集：{rect_payload}")
        try:
            target_width = float(width) if width is not None else 1600.0
        except Exception:
            target_width = 1600.0
        if target_width <= 0:
            target_width = 1600.0
        zoom = min(max(target_width / float(clip.width), 0.05), 8.0)
        pixmap = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), clip=clip, alpha=False)
        return save_pixmap(pixmap, out_path)
    finally:
        try:
            doc.close()
        except Exception:
            pass


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------


def run(command: dict) -> dict:
    kind = command.get("cmd")
    if kind == "parse":
        return parse_document(str(command.get("path") or ""))
    if kind == "render-page":
        out_path = str(command.get("out") or "")
        if not out_path:
            raise RuntimeError("缺少 out 路径")
        return render_page(
            str(command.get("path") or ""),
            command.get("n"),
            command.get("width"),
            out_path,
        )
    if kind == "render-figure":
        out_path = str(command.get("out") or "")
        if not out_path:
            raise RuntimeError("缺少 out 路径")
        return render_figure(
            str(command.get("path") or ""),
            command.get("page"),
            command.get("rect"),
            command.get("width"),
            out_path,
        )
    raise RuntimeError(f"未知命令：{kind!r}（支持 parse / render-page / render-figure）")


def main() -> int:
    try:
        raw = sys.stdin.buffer.read()
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"读取 stdin 失败：{exc}"}, ensure_ascii=False))
        return 1
    if not raw or not raw.strip():
        print(json.dumps({"ok": False, "error": "stdin 为空，需要一个 JSON 命令"}, ensure_ascii=False))
        return 1
    try:
        command = json.loads(raw.decode("utf-8", "replace"))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": f"命令不是合法 JSON：{exc}"}, ensure_ascii=False))
        return 1
    if not isinstance(command, dict):
        print(json.dumps({"ok": False, "error": "命令必须是 JSON 对象"}, ensure_ascii=False))
        return 1
    try:
        result = run(command)
    except Exception as exc:
        log(traceback.format_exc())
        message = str(exc).strip() or exc.__class__.__name__
        print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
        return 1
    try:
        sys.stdout.write(json.dumps(result, ensure_ascii=False))
        sys.stdout.flush()
    except BrokenPipeError:  # pragma: no cover - 父进程提前退出
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
