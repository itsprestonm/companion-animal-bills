#!/usr/bin/env python3
"""LegiScan bulk dataset scanner (2025-2026) for Past Champions, Filing Trends, and Sponsor Turnover.

Uses LegiScan getDatasetList (1 query) + getDataset (1 query per state-session zip,
cached 30 days in api_sweep_state.json, max 6 datasets per run to keep query cost minimal).
Also computes 2027 weekly filing trends directly from live bills.json (0 API calls).
"""
import base64
import datetime
import io
import json
import os
import re
import time
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
KW_FILE = os.path.join(HERE, "keywords.json")
DATASET_TTL = 30 * 86400  # refresh at most monthly


def _load_keywords():
    try:
        kw = json.load(open(KW_FILE, encoding="utf-8"))
    except Exception:
        return {}, []
    inc = kw.get("include") or {}
    hard_exc = [x.lower() for x in (kw.get("hard_exclude") or kw.get("exclude") or [])]
    return inc, hard_exc


def _match_topic(title, desc, inc, hard_exc):
    blob = ((title or "") + " " + (desc or "")).lower()
    if any(ex in blob for ex in hard_exc):
        return ""
    for topic, terms in inc.items():
        if any(t.lower() in blob for t in terms):
            return topic
    return ""


def _iso_week(date_str):
    m = re.search(r"(\d{4})-(\d{2})-(\d{2})", str(date_str or ""))
    if not m:
        return None, None
    try:
        d = datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        yr, wk, _ = d.isocalendar()
        return yr, wk
    except ValueError:
        return None, None


def update_bulk_datasets(state, api_sweep_mod, log, daily_budget=250, max_datasets_per_run=5):
    """Incrementally fetch & cache 2025-2026 LegiScan bulk datasets (at most monthly)."""
    key = os.environ.get("LEGISCAN_API_KEY", "").strip()
    cache = state.setdefault("bulk_dataset_cache", {})
    if not key:
        return cache

    today_utc = api_sweep_mod.utc_today()
    used = int(state.setdefault("legiscan_usage", {}).get(today_utc, 0))
    if used >= daily_budget:
        return cache

    now_ts = time.time()
    # 1. Refresh dataset list at most monthly (1 query)
    ds_list = state.get("bulk_dataset_list") or {}
    if not ds_list.get("items") or (now_ts - float(ds_list.get("fetched_at") or 0)) > DATASET_TTL:
        try:
            res = api_sweep_mod.legiscan_call(key, {"op": "getDatasetList"})
            state["legiscan_usage"][today_utc] = int(state["legiscan_usage"].get(today_utc, 0)) + 1
            raw = (res or {}).get("datasetlist") or []
            # Keep 2025-2026 regular state sessions
            keep = [
                {
                    "session_id": d.get("session_id"),
                    "state": d.get("state") or "",
                    "year_start": int(d.get("year_start") or 0),
                    "year_end": int(d.get("year_end") or 0),
                    "access_key": d.get("access_key") or "",
                    "dataset_hash": d.get("dataset_hash") or "",
                }
                for d in raw
                if isinstance(d, dict) and d.get("session_id") and d.get("access_key")
                and (int(d.get("year_start") or 0) in (2025, 2026) or int(d.get("year_end") or 0) in (2025, 2026))
            ]
            state["bulk_dataset_list"] = {"fetched_at": now_ts, "items": keep}
            ds_list = state["bulk_dataset_list"]
            log.append("bulk/legiscan: refreshed dataset list (%d 2025-2026 sessions, 1 query)" % len(keep))
        except Exception as e:
            log.append("bulk/legiscan dataset list failed: %s" % type(e).__name__)
            return cache

    inc, hard_exc = _load_keywords()
    fetched = 0
    for ds in (ds_list.get("items") or []):
        if fetched >= max_datasets_per_run:
            break
        used = int(state["legiscan_usage"].get(today_utc, 0))
        if used >= daily_budget:
            break
        sid = str(ds["session_id"])
        prev = cache.get(sid)
        if prev and prev.get("dataset_hash") == ds.get("dataset_hash") and (now_ts - float(prev.get("fetched_at") or 0)) < DATASET_TTL:
            continue
        try:
            res = api_sweep_mod.legiscan_call(key, {"op": "getDataset", "id": sid, "access_key": ds["access_key"]})
            state["legiscan_usage"][today_utc] = int(state["legiscan_usage"].get(today_utc, 0)) + 1
            fetched += 1
            zip_b64 = ((res or {}).get("dataset") or {}).get("zip") or ""
            if not zip_b64:
                continue
            zbytes = base64.b64decode(zip_b64)
            champs = {}
            weekly = {}
            with zipfile.ZipFile(io.BytesIO(zbytes)) as zf:
                for name in zf.namelist():
                    if "/bill/" not in name or not name.endswith(".json"):
                        continue
                    try:
                        bobj = json.loads(zf.read(name).decode("utf-8", "ignore")).get("bill") or {}
                    except Exception:
                        continue
                    topic = _match_topic(bobj.get("title"), bobj.get("description"), inc, hard_exc)
                    if not topic:
                        continue
                    hist = bobj.get("history") or []
                    fdate = (hist[0].get("date") if hist else "") or bobj.get("status_date") or ""
                    yr, wk = _iso_week(fdate)
                    if yr in (2025, 2026) and wk:
                        wk_key = "%d-W%02d" % (yr, wk)
                        weekly.setdefault(wk_key, {})
                        weekly[wk_key][topic] = weekly[wk_key].get(topic, 0) + 1
                    for sp in (bobj.get("sponsors") or [])[:4]:
                        sname = (sp.get("name") or "").strip()
                        if not sname:
                            continue
                        rec = champs.setdefault(sname, {
                            "name": sname,
                            "party": (sp.get("party") or "").strip(),
                            "role": (sp.get("role") or "").strip(),
                            "district": (sp.get("district") or "").strip(),
                            "bills": [],
                        })
                        if len(rec["bills"]) < 8:
                            rec["bills"].append({
                                "number": bobj.get("bill_number") or "",
                                "year": yr or ds.get("year_start") or 2025,
                                "title": (bobj.get("title") or "")[:95],
                                "issue": topic,
                            })
            cache[sid] = {
                "state": ds.get("state") or "",
                "year_start": ds.get("year_start"),
                "dataset_hash": ds.get("dataset_hash") or "",
                "fetched_at": now_ts,
                "champions": list(champs.values()),
                "weekly": weekly,
            }
        except Exception as e:
            log.append("bulk/legiscan getDataset %s failed: %s" % (sid, type(e).__name__))
    if fetched:
        log.append("bulk/legiscan: cached %d 2025-2026 dataset(s) (%d query cost)" % (fetched, fetched))
    return cache


def build_past_champions_and_trends(bills, state, deadlines_data):
    """Aggregate past champions by state (highlighting 0-bill 2027 states) and 2025/2026/2027 weekly filing trends."""
    cache = (state or {}).get("bulk_dataset_cache") or {}
    states_2027 = {b.get("jurisdiction") for b in bills if b.get("jurisdiction")}
    all_states = sorted(((deadlines_data or {}).get("states") or {}).keys())

    # 1. Past champions by state
    by_state = {}
    weekly_hist = {}  # "2025-W03" -> {topic: count}
    for entry in cache.values():
        st_code = entry.get("state") or ""
        for ch in (entry.get("champions") or []):
            smap = by_state.setdefault(st_code, {})
            nm = ch["name"]
            if nm not in smap:
                smap[nm] = dict(ch, bills=list(ch.get("bills") or []))
            else:
                smap[nm]["bills"] = (smap[nm]["bills"] + list(ch.get("bills") or []))[:10]
        for wk_key, tmap in (entry.get("weekly") or {}).items():
            dest = weekly_hist.setdefault(wk_key, {})
            for t, cnt in tmap.items():
                dest[t] = dest.get(t, 0) + int(cnt)

    # 2. 2027 weekly filings from live bills.json (0 API calls)
    weekly_2027 = {}
    for b in bills:
        yr, wk = _iso_week(b.get("filed_date") or b.get("last_action_date_iso"))
        if not wk:
            continue
        wk_key = "2027-W%02d" % wk if yr >= 2026 else "2027-W01"
        topic = b.get("issue") or "Misc"
        weekly_2027.setdefault(wk_key, {})
        weekly_2027[wk_key][topic] = weekly_2027[wk_key].get(topic, 0) + 1

    # Combine weekly series by year (2025, 2026, 2027) -> week number 1..52 -> {topic: count}
    trends = {"2025": {}, "2026": {}, "2027": {}}
    for wk_key, tmap in weekly_hist.items():
        yr, wk = wk_key.split("-W")
        if yr in trends:
            trends[yr][str(int(wk))] = tmap
    for wk_key, tmap in weekly_2027.items():
        yr, wk = wk_key.split("-W")
        trends["2027"][str(int(wk))] = tmap

    zero_2027_states = [s for s in all_states if s not in states_2027]
    champions_out = {
        "cached_datasets": len(cache),
        "zero_2027_states": zero_2027_states,
        "by_state": {
            st: sorted(m.values(), key=lambda x: -len(x.get("bills") or []))[:15]
            for st, m in by_state.items()
        },
    }
    return champions_out, trends


def detect_sponsor_turnover(bills, campaign_bills, state, log):
    """Compare cached sponsors & past champions against Open States current roles/committees to flag turnover."""
    prev_snap = state.setdefault("sponsor_role_snapshot", {})
    contacts = state.get("people_contacts") or {}
    alerts = state.setdefault("sponsor_turnover_alerts", [])
    seen_ids = {a.get("id") for a in alerts}

    for b in bills:
        jur = b.get("jurisdiction") or ""
        bc = campaign_bills.get(b["id"]) or {}
        for sp in (bc.get("sponsors") or []):
            key = "%s::%s" % (jur.lower(), (sp.get("name") or "").strip().lower())
            if not sp.get("name"):
                continue
            cur = {
                "name": sp.get("name"),
                "state": jur,
                "party": sp.get("party") or "",
                "chamber": sp.get("chamber_role") or "",
                "committees": sorted(sp.get("committees") or []),
                "active_in_os": key in contacts,
            }
            prev = prev_snap.get(key)
            if prev is None:
                prev_snap[key] = cur
                continue
            changes = []
            if prev.get("party") and cur["party"] and prev["party"] != cur["party"]:
                changes.append("Party changed (%s -> %s)" % (prev["party"], cur["party"]))
            if prev.get("chamber") and cur["chamber"] and prev["chamber"] != cur["chamber"]:
                changes.append("Chamber changed (%s -> %s)" % (prev["chamber"], cur["chamber"]))
            if prev.get("committees") and cur["committees"] and prev["committees"] != cur["committees"]:
                changes.append("Committee assignments changed")
            if changes:
                aid = "%s:%s" % (key, "|".join(changes))
                if aid not in seen_ids:
                    seen_ids.add(aid)
                    alerts.append({
                        "id": aid,
                        "name": cur["name"],
                        "state": jur,
                        "change": "; ".join(changes),
                        "detected_at": datetime.date.today().isoformat(),
                    })
            prev_snap[key] = cur
    state["sponsor_turnover_alerts"] = alerts[-50:]
    return state["sponsor_turnover_alerts"]
