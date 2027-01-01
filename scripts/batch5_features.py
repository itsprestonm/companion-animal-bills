"""Batch 5 deterministic helpers (features 44, 45, 46, 47).

No AI, no network calls of its own. Reads cached data only.
"""
import json
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
CHECKLIST_FILE = os.path.join(HERE, "policy_checklist_rules.json")
BREAKS_FILE = os.path.join(HERE, "session_breaks_2027.json")

TEXT_DOC_CAP = 30000          # chars per cached text version in the payload
TEXT_TOTAL_CAP = 1500000      # chars total across all Priority text versions


def _load(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:  # noqa: BLE001
        return {}


def _norm(s):
    return re.sub(r"\s+", " ", str(s or "")).strip()


def _phrase_hits(text, phrases):
    hits = []
    low = text.lower()
    for p in phrases or []:
        p2 = str(p).lower().strip()
        if not p2:
            continue
        start = 0
        while True:
            i = low.find(p2, start)
            if i < 0:
                break
            before = low[i - 1] if i > 0 else " "
            if not before.isalnum():
                hits.append((i, i + len(p2), p))
                break
            start = i + 1
    return hits


def _regex_hits(text, patterns):
    hits = []
    for rx in patterns or []:
        try:
            m = re.search(rx, text, re.I)
        except re.error:
            continue
        if m:
            hits.append((m.start(), m.end(), rx))
    return hits


def _snippet(text, a, b, pad=90):
    s = max(0, a - pad)
    e = min(len(text), b + pad)
    return ("…" if s > 0 else "") + text[s:e].strip() + ("…" if e < len(text) else "")


def bill_full_text(bill, ec, doc_cache):
    parts = [bill.get("title") or "", bill.get("summary") or ""]
    texts = (ec or {}).get("texts") or []
    if texts and texts[-1].get("doc_id"):
        raw = (doc_cache or {}).get("doc:%s" % texts[-1]["doc_id"]) or ""
        if raw:
            parts.append(raw[:TEXT_DOC_CAP])
    return _norm(" . ".join(p for p in parts if p))


def checklist_applies(bill, text, rules):
    aw = rules.get("applies_when") or {}
    if (bill.get("issue") or "") in (aw.get("issues") or []):
        return True
    return bool(_phrase_hits(text, aw.get("keywords") or []))


def build_policy_checklist(bill, ec, doc_cache, rules=None):
    """#45 Your criteria checklist (spay/neuter & funding bills). Checklist only, never a stance."""
    rules = rules if rules is not None else _load(CHECKLIST_FILE)
    text = bill_full_text(bill, ec, doc_cache)
    if not checklist_applies(bill, text, rules):
        return None
    out = []
    for c in rules.get("criteria") or []:
        no_hits = _phrase_hits(text, c.get("no_phrases") or []) + _regex_hits(text, c.get("no_regex") or [])
        yes_hits = _phrase_hits(text, c.get("yes_phrases") or [])
        deb_hits = _phrase_hits(text, c.get("debatable_phrases") or [])
        note = ""
        if c["id"] == "no_new_tax" and deb_hits:
            result = "Debatable"
            note = c.get("debatable_note") or ""
            use = deb_hits
        elif c["id"] == "providers_not_vouchers" and no_hits:
            result, use = "No", no_hits
        elif c["id"] == "no_proof_of_income" and no_hits and not yes_hits:
            result, use = "No", no_hits
        elif c["id"] == "covers_community_cats" and no_hits:
            result, use = "No", no_hits
        elif c["id"] == "no_new_tax" and no_hits:
            result, use = "No", no_hits
        elif yes_hits:
            result, use = "Yes", yes_hits
        else:
            result, use = c.get("default") or "Unclear", []
            note = c.get("default_note") or ""
        passages = []
        seen = set()
        for a, b, p in use[:3]:
            sn = _snippet(text, a, b)
            if sn not in seen:
                seen.add(sn)
                passages.append({"match": str(p), "snippet": sn})
        out.append({"id": c["id"], "label": c["label"], "result": result, "passages": passages, "note": note})
    return {"label": "Your criteria checklist", "criteria": out}


def build_text_versions(bills, campaign_bills, triage_map, state):
    """#44 Cached text versions for Priority bills only, size-capped."""
    doc_cache = state.get("text_doc_cache") or {}
    enrich = state.get("bill_enrich_cache") or {}
    out = {}
    total = 0
    stats = {"priority_bills": 0, "bills_with_versions": 0, "versions": 0, "chars": 0}
    for b in bills:
        bid = b["id"]
        if triage_map.get(bid, "inbox") != "priority":
            continue
        stats["priority_bills"] += 1
        ec = enrich.get(bid) or {}
        versions = []
        for t in ec.get("texts") or []:
            key = "doc:%s" % t.get("doc_id")
            txt = doc_cache.get(key) or ""
            if not txt:
                continue
            txt = txt[:TEXT_DOC_CAP]
            if total + len(txt) > TEXT_TOTAL_CAP:
                break
            total += len(txt)
            versions.append({"id": key, "kind": "text", "label": t.get("type") or "Text", "date": t.get("date") or "",
                             "url": t.get("state_link") or t.get("url") or "", "text": txt})
        for a in ec.get("amendments") or []:
            key = "am:%s" % a.get("amendment_id")
            txt = doc_cache.get(key) or ""
            if not txt:
                continue
            txt = txt[:TEXT_DOC_CAP]
            if total + len(txt) > TEXT_TOTAL_CAP:
                break
            total += len(txt)
            versions.append({"id": key, "kind": "amendment", "label": (a.get("title") or "Amendment"), "date": a.get("date") or "",
                             "url": a.get("state_link") or a.get("url") or "", "text": txt})
        if versions:
            out[bid] = versions
            stats["bills_with_versions"] += 1
            stats["versions"] += len(versions)
    stats["chars"] = total
    return out, stats


def _agenda_key(h):
    return "%s|%s|%s" % (h.get("date") or "", (h.get("time") or "")[:5], _norm(h.get("committee") or h.get("description") or "").lower()[:60])


def update_agenda_watch(bills, campaign_bills, triage_map, state, today_iso):
    """#47 Compare Priority bill agenda/hearing membership with the previous sweep."""
    prev = state.get("agenda_snapshot")
    cur = {}
    changes_all = []
    for b in bills:
        bid = b["id"]
        if triage_map.get(bid, "inbox") != "priority":
            continue
        items = []
        for h in (campaign_bills.get(bid) or {}).get("hearings") or []:
            if (h.get("date") or "") < today_iso:
                continue
            items.append({
                "key": _agenda_key(h),
                "date": h.get("date") or "",
                "time": h.get("time") or "",
                "committee": h.get("committee") or h.get("description") or "",
                "agenda_url": h.get("agenda_url") or "",
                "source": h.get("source") or "",
            })
        cur[bid] = items
        ch = []
        if isinstance(prev, dict) and bid in prev:
            old = {x["key"]: x for x in prev.get(bid) or []}
            new = {x["key"]: x for x in items}
            for k, x in new.items():
                if k not in old:
                    ch.append(dict(x, kind="added"))
            for k, x in old.items():
                if k not in new and (x.get("date") or "") >= today_iso:
                    ch.append(dict(x, kind="removed"))
        (campaign_bills.get(bid) or {})["agenda_changes"] = ch
        for c in ch:
            changes_all.append(dict(c, bill_id=bid, state=b.get("jurisdiction"), number=b.get("number")))
    # keep previous entries for bills no longer priority so re-prioritizing doesn't fire false "added"
    merged = dict(prev or {})
    merged.update(cur)
    state["agenda_snapshot"] = merged
    return changes_all


def legiscan_session_flags(state):
    """#46 sine_die flags for 2027 regular sessions from cached LegiScan getSessionList (0 queries)."""
    out = {}
    for s in ((state.get("legiscan_sessions") or {}).get("sessions") or []):
        try:
            ys = int(s.get("year_start") or 0)
        except Exception:  # noqa: BLE001
            ys = 0
        if ys != 2027 or int(s.get("special") or 0):
            continue
        out[str(s.get("state_abbr") or "").upper()] = {"sine_die": int(s.get("sine_die") or 0), "session_name": s.get("session_name") or ""}
    return out


def session_breaks():
    return (_load(BREAKS_FILE).get("breaks") or [])
