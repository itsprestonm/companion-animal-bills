#!/usr/bin/env python3
"""Free deterministic bill text extraction and diff summarization for Priority bills.

Extracts plain text from LegiScan base64 HTML/text/PDF documents (using pdftotext
if available) and summarizes additions/removals with difflib—no paid LLM APIs.
"""
import base64
import difflib
import html
import re
import shutil
import subprocess
import tempfile

SECTION_RE = re.compile(
    r"^(?:SECTION|SEC\.?|ARTICLE|CHAPTER|SUBCHAPTER|TITLE|§+)\s+[A-Z0-9\.\-\(\)]+",
    re.I,
)


def extract_plain_text(doc_b64, mime=""):
    if not doc_b64:
        return ""
    try:
        raw = base64.b64decode(doc_b64)
    except Exception:
        return ""
    m = (mime or "").lower()
    if "pdf" in m or raw[:4] == b"%PDF":
        if shutil.which("pdftotext"):
            try:
                with tempfile.NamedTemporaryFile(suffix=".pdf") as tf:
                    tf.write(raw)
                    tf.flush()
                    out = subprocess.check_output(
                        ["pdftotext", "-nopgbrk", tf.name, "-"],
                        stderr=subprocess.DEVNULL,
                        timeout=15,
                    )
                    return _clean_text(out.decode("utf-8", "ignore"))
            except Exception:
                return ""
        return ""
    text = raw.decode("utf-8", "ignore")
    if "html" in m or "<html" in text[:400].lower() or "<body" in text[:800].lower():
        text = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", text, flags=re.I | re.S)
        text = re.sub(r"<(?:br|p|div|li|tr|h[1-6])[^>]*>", "\n", text, flags=re.I)
        text = re.sub(r"<[^>]+>", " ", text)
        text = html.unescape(text)
    return _clean_text(text)


def _clean_text(text):
    lines = []
    for raw in (text or "").splitlines():
        # Strip leading bill line numbers (e.g., " 12  Section 1...")
        line = re.sub(r"^\s*\d{1,3}\s{2,}", "", raw)
        line = re.sub(r"\s+", " ", line).strip()
        if line:
            lines.append(line)
    return "\n".join(lines)


def _clip(s, limit=110):
    s = re.sub(r"\s+", " ", (s or "").strip())
    if len(s) <= limit:
        return s
    return s[:limit].rsplit(" ", 1)[0].rstrip(",;:") + "..."


def _meaningful(line):
    if len(line) < 18:
        return False
    if re.match(r"^(?:page\s+\d+|\d+\s+of\s+\d+|bill\s+no\.?|session\s+\d+)", line, re.I):
        return False
    return bool(re.search(r"[a-zA-Z]{4,}", line))


def summarize_text_diff(old_text, new_text, new_label="New version", old_label=""):
    """Produce a concise plain-language summary of what changed between two bill versions."""
    old_lines = [l for l in (old_text or "").splitlines() if l.strip()]
    new_lines = [l for l in (new_text or "").splitlines() if l.strip()]

    if not old_lines and not new_lines:
        return {
            "summary": "New text version posted (%s); full text unavailable for automated diff." % new_label,
            "words_added": 0,
            "words_removed": 0,
            "sections_changed": [],
            "added_phrases": [],
            "removed_phrases": [],
        }

    if not old_lines:
        wc = len(" ".join(new_lines).split())
        secs = [l[:60] for l in new_lines if SECTION_RE.match(l)][:4]
        return {
            "summary": "New text version posted (%s, ~%d words%s)." % (
                new_label, wc, ("; sections: " + ", ".join(secs)) if secs else ""
            ),
            "words_added": wc,
            "words_removed": 0,
            "sections_changed": secs,
            "added_phrases": [_clip(l) for l in new_lines if _meaningful(l)][:3],
            "removed_phrases": [],
        }

    sm = difflib.SequenceMatcher(None, old_lines, new_lines, autojunk=True)
    added, removed, sections = [], [], []
    words_added = 0
    words_removed = 0
    cur_section = ""

    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            for l in new_lines[j1:j2]:
                if SECTION_RE.match(l):
                    cur_section = l[:55]
            continue
        if tag in ("insert", "replace"):
            for l in new_lines[j1:j2]:
                words_added += len(l.split())
                if SECTION_RE.match(l):
                    cur_section = l[:55]
                    if cur_section not in sections:
                        sections.append(cur_section)
                elif cur_section and cur_section not in sections:
                    sections.append(cur_section)
                if _meaningful(l) and len(added) < 4:
                    added.append(_clip(l))
        if tag in ("delete", "replace"):
            for l in old_lines[i1:i2]:
                words_removed += len(l.split())
                if _meaningful(l) and len(removed) < 4:
                    removed.append(_clip(l))

    parts = ["%s%s: +%d / -%d words" % (
        new_label,
        (" vs. " + old_label) if old_label else "",
        words_added,
        words_removed,
    )]
    if sections:
        parts[0] += " across %d section%s (%s)" % (
            len(sections), "s" if len(sections) != 1 else "", ", ".join(sections[:3])
        )
    if added:
        parts.append('Added: "%s"' % added[0])
    if removed:
        parts.append('Removed: "%s"' % removed[0])

    return {
        "summary": "; ".join(parts),
        "words_added": words_added,
        "words_removed": words_removed,
        "sections_changed": sections[:5],
        "added_phrases": added[:3],
        "removed_phrases": removed[:3],
    }
