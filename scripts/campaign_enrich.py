#!/usr/bin/env python3
"""Campaign enrichment engine for the National Companion Animal Bill Action Tracker.

Populates data["meta"]["campaign"] (leaving existing bills[] byte-identical so the
GitHub Actions workflows pass their immutability checks without modifying any workflow):
  1. Hearing and committee calendars (LegiScan getBill calendar/history + Open States events)
  2. Sponsor profiles (LegiScan sponsors with party, district, chamber, official links)
  3. Committee rosters (Open States committees w/ memberships, cached weekly)
  4. 2027 session calendars & deadlines (from scripts/session_deadlines_2027.json)
  5. Cross-state similar-bill matching (local TF-IDF cosine similarity, separate from companions)
  6. News tied to each bill (local matching against private news.json)
  7. Status-change email alerts (one digest per sweep to plrmoore@gmail.com via Apps Script)
  8. Roll-call vote records (LegiScan getRollCall for Priority & Watch bills) & legislator scorecard

Stays strictly within free API budgets (shared UTC daily counters with api_sweep.py):
  - LegiScan: <= 250 queries/day UTC (~7,500/month vs 10,000/month limit)
  - Open States: <= 160 queries/day UTC and <= 10 req/min (vs 250/day limit)
"""
import collections
import datetime as dt
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import api_sweep  # noqa: E402
import bill_text_diff  # noqa: E402
import generate_ics  # noqa: E402
import tracker_features  # noqa: E402
import bulk_history  # noqa: E402
import batch5_features  # noqa: E402
import session_filter  # noqa: E402

CT = ZoneInfo("America/Chicago")
UA = api_sweep.UA
DEADLINES_FILE = os.path.join(HERE, "session_deadlines_2027.json")
ALERT_RECIPIENT = "plrmoore@gmail.com"
MASTERLIST_TTL = 24 * 3600
COMMITTEE_TTL = 7 * 24 * 3600
EVENTS_TTL = 12 * 3600

STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "have", "in",
    "into", "is", "it", "its", "of", "on", "or", "that", "the", "their", "this", "to",
    "with", "act", "bill", "code", "section", "sections", "chapter", "title", "state",
    "relating", "relates", "concerning", "regarding", "regards", "provides", "providing",
    "establishes", "establishing", "requires", "requiring", "prohibits", "prohibiting",
    "amends", "amending", "certain", "other", "purposes", "effective", "date", "law",
    "laws", "general", "statutes", "automatically", "added", "official", "legiscan",
    "open", "states", "summary", "written", "yet", "plain", "language", "person", "persons",
    "under", "upon", "shall", "may", "not", "no", "any", "all", "new", "more", "than",
    "such", "which", "who", "whom", "whose", "been", "being", "was", "were", "will",
    "would", "should", "could", "can", "also", "about", "after", "before", "between",
    "during", "each", "including", "include", "includes", "make", "makes", "making",
}

COMM_STOP = {
    "committee", "standing", "joint", "select", "special", "subcommittee",
    "house", "senate", "assembly", "general", "on", "of", "the", "and", "for", "to", "in",
}


def now_ct():
    return dt.datetime.now(CT)


def _fresh(entry, ttl):
    return bool(entry) and (time.time() - float(entry.get("fetched_at") or 0)) < ttl


def _load_config(private_dir):
    path = os.path.join(private_dir, "config.json")
    if not os.path.exists(path):
        return {}
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except Exception:  # noqa: BLE001
        return {}


def _fetch_triage_map(cfg, log):
    """Fetch current Priority/Watch/Don't track triage map from Apps Script Sync Bridge (1 GET)."""
    url = (cfg.get("syncWebhookUrl") or "").strip()
    token = (cfg.get("syncToken") or "").strip()
    if not url:
        return {}
    sep = "&" if "?" in url else "?"
    full = url + sep + "token=" + urllib.parse.quote(token)
    try:
        req = urllib.request.Request(full, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=30) as r:
            d = json.loads(r.read().decode("utf-8", "ignore"))
        if d.get("ok") and isinstance(d.get("bills"), dict):
            return {bid: (rec.get("triage") or "inbox") for bid, rec in d["bills"].items() if isinstance(rec, dict)}
    except Exception as e:  # noqa: BLE001
        log.append("campaign: sync triage lookup skipped (%s)" % type(e).__name__)
    return {}


def _extract_sponsor_url(s):
    bio = s.get("bio") if isinstance(s.get("bio"), dict) else {}
    links = bio.get("links") if isinstance(bio.get("links"), dict) else {}
    official = links.get("official") if isinstance(links.get("official"), dict) else {}
    social = bio.get("social") if isinstance(bio.get("social"), dict) else {}
    for u in (official.get("website"), social.get("biography"), social.get("ballotpedia")):
        if u and isinstance(u, str) and u.startswith("http"):
            return u.strip()
    return ""


def _parse_legiscan_bill(b, jur):
    """Extract hearings, sponsors, committee, votes, and latest action from a LegiScan getBill object."""
    # 1. Hearings / calendar
    hearings = []
    seen_h = set()
    for ev in (b.get("calendar") or []):
        if not isinstance(ev, dict):
            continue
        date = (ev.get("date") or "").strip()[:10]
        if not date:
            continue
        h = {
            "date": date,
            "time": (ev.get("time") or "").strip()[:8],
            "type": (ev.get("type") or "Hearing").strip(),
            "committee": (ev.get("description") or "").strip(),
            "location": (ev.get("location") or "").strip(),
            "description": (ev.get("description") or "").strip(),
            "source": "LegiScan",
            "agenda_url": (ev.get("url") or ev.get("state_link") or "").strip() if isinstance(ev, dict) else "",
        }
        key = (h["date"], h["time"], h["description"].lower()[:60])
        if key not in seen_h:
            seen_h.add(key)
            hearings.append(h)

    # Also check history for scheduled upcoming hearing mentions
    today_iso = now_ct().date().isoformat()
    for hist in (b.get("history") or []):
        if not isinstance(hist, dict):
            continue
        act = (hist.get("action") or "").strip()
        hdate = (hist.get("date") or "").strip()[:10]
        if hdate >= today_iso and re.search(r"\b(hearing|scheduled|committee meeting|public hearing)\b", act, re.I):
            key = (hdate, "", act.lower()[:60])
            if key not in seen_h:
                seen_h.add(key)
                hearings.append({
                    "date": hdate,
                    "time": "",
                    "type": "Hearing",
                    "committee": ((b.get("committee") or {}).get("name") or "").strip(),
                    "location": "",
                    "description": act[:180],
                    "source": "LegiScan",
                })

    # 2. Sponsors
    sponsors = []
    for s in (b.get("sponsors") or []):
        if not isinstance(s, dict) or not s.get("name"):
            continue
        pid = s.get("people_id")
        stype = int(s.get("sponsor_type_id") or 0)
        sponsors.append({
            "id": ("ls:%s" % pid) if pid else ("name:%s:%s" % (jur.lower(), s["name"].lower())),
            "people_id": pid,
            "name": s["name"].strip(),
            "role": "Primary" if stype == 1 else "Cosponsor",
            "chamber_role": (s.get("role") or "").strip(),
            "party": (s.get("party") or "").strip(),
            "district": (s.get("district") or "").strip(),
            "url": _extract_sponsor_url(s),
        })

    # 3. Current referred committee
    comm = b.get("committee") if isinstance(b.get("committee"), dict) else {}
    committee = None
    if comm.get("name"):
        committee = {
            "name": comm["name"].strip(),
            "chamber": (comm.get("chamber") or "").strip(),
            "id": comm.get("committee_id"),
        }
    elif b.get("referrals"):
        last_ref = b["referrals"][-1]
        if isinstance(last_ref, dict) and last_ref.get("name"):
            committee = {
                "name": last_ref["name"].strip(),
                "chamber": (last_ref.get("chamber") or "").strip(),
                "id": last_ref.get("committee_id"),
            }

    # 4. Roll-call votes summary
    votes = []
    for v in (b.get("votes") or []):
        if not isinstance(v, dict) or not v.get("roll_call_id"):
            continue
        votes.append({
            "roll_call_id": int(v["roll_call_id"]),
            "date": (v.get("date") or "")[:10],
            "desc": (v.get("desc") or "").strip(),
            "yea": int(v.get("yea") or 0),
            "nay": int(v.get("nay") or 0),
            "nv": int(v.get("nv") or 0),
            "absent": int(v.get("absent") or 0),
            "passed": bool(v.get("passed")),
            "chamber": (v.get("chamber") or "").strip(),
            "records": [],
        })

    # 5. Latest action
    hist = b.get("history") or []
    last_date = ""
    last_act = ""
    if hist and isinstance(hist[-1], dict):
        last_date = (hist[-1].get("date") or "")[:10]
        last_act = (hist[-1].get("action") or "").strip()

    # 6. Text versions & amendments (for Priority bill text-change detection)
    texts = []
    for t in (b.get("texts") or []):
        if not isinstance(t, dict) or not t.get("doc_id"):
            continue
        texts.append({
            "doc_id": int(t["doc_id"]),
            "date": (t.get("date") or "")[:10],
            "type": (t.get("type") or "Text").strip(),
            "mime": (t.get("mime") or "").strip(),
            "state_link": (t.get("state_link") or "").strip(),
            "url": (t.get("url") or "").strip(),
            "text_hash": (t.get("text_hash") or "").strip(),
        })
    amendments = []
    for a in (b.get("amendments") or []):
        if not isinstance(a, dict) or not a.get("amendment_id"):
            continue
        amendments.append({
            "amendment_id": int(a["amendment_id"]),
            "date": (a.get("date") or "")[:10],
            "title": (a.get("title") or "Amendment").strip(),
            "description": (a.get("description") or "").strip(),
            "adopted": bool(a.get("adopted")),
            "state_link": (a.get("state_link") or "").strip(),
            "url": (a.get("url") or "").strip(),
            "amendment_hash": (a.get("amendment_hash") or "").strip(),
        })

    # 7. Fiscal notes / cost estimates from LegiScan supplements (#21)
    fiscal_notes = []
    for sup in (b.get("supplements") or []):
        if not isinstance(sup, dict):
            continue
        stype = (sup.get("type") or "").strip()
        stitle = (sup.get("title") or "").strip()
        if re.search(r"fiscal|cost|budget|appropriation|impact", stype + " " + stitle, re.I):
            fiscal_notes.append({
                "id": sup.get("supplement_id") or sup.get("doc_id") or stitle[:30],
                "date": (sup.get("date") or "")[:10],
                "type": stype or "Fiscal Note",
                "title": stitle or stype or "Fiscal Note",
                "url": (sup.get("state_link") or sup.get("url") or "").strip(),
            })

    return {
        "bill_id_ls": b.get("bill_id"),
        "texts": texts,
        "amendments": amendments,
        "fiscal_notes": fiscal_notes,
        "change_hash": b.get("change_hash") or "",
        "hearings": hearings,
        "sponsors": sponsors,
        "committee": committee,
        "votes": votes,
        "last_action": last_act,
        "last_action_date": last_date,
        "status_code": b.get("status"),
    }


def _enrich_legiscan(bills, triage_map, state, log, daily_budget=250, run_budget=90):
    """Fetch LegiScan bill details (hearings, sponsors, committees, votes) for tracked bills."""
    key = os.environ.get("LEGISCAN_API_KEY", "").strip()
    if not key:
        log.append("campaign/legiscan: skipped (no LEGISCAN_API_KEY)")
        return

    today_utc = api_sweep.utc_today()
    used_today = int(state["legiscan_usage"].get(today_utc, 0))
    remaining = max(0, min(daily_budget - used_today, run_budget))
    if remaining <= 0:
        log.append("campaign/legiscan: daily/run budget reached (%d/%d UTC)" % (used_today, daily_budget))
        return

    queries_made = 0
    ml_calls = 0
    bill_calls = 0
    rc_calls = 0

    def call_ls(params):
        nonlocal queries_made
        if queries_made >= remaining:
            return None
        time.sleep(0.6)
        qs = urllib.parse.urlencode({"key": key, **params})
        queries_made += 1
        state["legiscan_usage"][today_utc] = used_today + queries_made
        return api_sweep._http_json("https://api.legiscan.com/?" + qs, timeout=30)

    sessions = api_sweep._legiscan_sessions(state, call_ls, log)
    # Build active session_id per state (prefer 2027/carryover non-special sessions)
    active_sess = {}
    for s in sessions:
        if not session_filter.legiscan_session(s):
            continue
        if session_filter.num(s.get("special")):
            continue
        st = s.get("state_abbr")
        if st:
            # Prefer higher year_start if multiple
            prev = active_sess.get(st)
            if not prev or session_filter.num(s.get("year_start")) >= session_filter.num(prev.get("year_start")):
                active_sess[st] = s

    # Prioritize Priority -> Watch -> Inbox; skip Don't track to preserve quota.
    priority_rank = {"priority": 0, "watch": 1, "inbox": 2}
    tracked = [b for b in bills if triage_map.get(b["id"], "inbox") != "donttrack"]
    tracked.sort(key=lambda b: (priority_rank.get(triage_map.get(b["id"], "inbox"), 2), b["jurisdiction"], b["id"]))

    # Map (state_abbr, norm_number) -> {bill_id, change_hash} via cached getMasterListRaw
    ml_cache = state.setdefault("masterlist_raw", {})
    enrich_cache = state.setdefault("bill_enrich_cache", {})
    rc_cache = state.setdefault("roll_call_cache", {})
    people_cache = state.setdefault("people_cache", {})

    needed_states = []
    for b in tracked:
        st = api_sweep.STATE_ABBR.get(b["jurisdiction"])
        if st and st in active_sess and st not in needed_states:
            needed_states.append(st)

    ml_index = {}  # (st, norm_num) -> (bill_id, change_hash)
    for st in needed_states:
        sid = str(active_sess[st]["session_id"])
        entry = ml_cache.get(sid)
        if not _fresh(entry, MASTERLIST_TTL):
            if queries_made >= remaining:
                continue
            try:
                res = call_ls({"op": "getMasterListRaw", "id": sid})
                ml_calls += 1
                if res and res.get("status") == "OK":
                    ml = res.get("masterlist") or {}
                    compact = {}
                    for k, v in ml.items():
                        if k == "session" or not isinstance(v, dict):
                            continue
                        nn = api_sweep.norm_number(v.get("number"))
                        if nn:
                            compact[nn] = [int(v["bill_id"]), v.get("change_hash") or ""]
                    entry = {"fetched_at": time.time(), "state": st, "bills": compact}
                    ml_cache[sid] = entry
            except Exception as e:  # noqa: BLE001
                log.append("campaign/legiscan masterlist %s failed: %s" % (st, type(e).__name__))
                continue
        if entry and entry.get("bills"):
            for nn, pair in entry["bills"].items():
                ml_index[(st, nn)] = (pair[0], pair[1])

    # Also fall back to legiscan_cache for any bill_id already known
    for ls_id, meta in (state.get("legiscan_cache") or {}).items():
        if not isinstance(meta, dict):
            continue
        st = meta.get("state")
        nn = api_sweep.norm_number(meta.get("bill_number"))
        if st and nn and (st, nn) not in ml_index:
            try:
                ml_index[(st, nn)] = (int(ls_id), meta.get("change_hash") or "")
            except ValueError:
                pass

    # Fetch getBill ONLY when missing from bill_enrich_cache or change_hash changed
    for b in tracked:
        if queries_made >= remaining:
            break
        bid = b["id"]
        st = api_sweep.STATE_ABBR.get(b["jurisdiction"])
        nn = api_sweep.norm_number(b["number"])
        pair = ml_index.get((st, nn))
        if not pair:
            continue
        ls_id, chash = pair
        prev = enrich_cache.get(bid)
        # Preserve details for a manually selected bill from another session or Open States.
        if b.get("manual_added") and prev and prev.get("bill_id_ls") != ls_id:
            continue
        if prev and prev.get("bill_id_ls") == ls_id and chash and prev.get("change_hash") == chash:
            continue
        try:
            res = call_ls({"op": "getBill", "id": ls_id})
            bill_calls += 1
        except Exception as e:  # noqa: BLE001
            log.append("campaign/legiscan getBill %s failed: %s" % (bid, type(e).__name__))
            continue
        if not res or res.get("status") != "OK" or not isinstance(res.get("bill"), dict):
            continue
        parsed = _parse_legiscan_bill(res["bill"], b["jurisdiction"])
        parsed["fetched_at"] = time.time()
        enrich_cache[bid] = parsed
        # Index sponsor people_id -> basic profile for roll-call vote name resolution
        for sp in parsed.get("sponsors") or []:
            if sp.get("people_id"):
                people_cache[str(sp["people_id"])] = {
                    "name": sp["name"], "party": sp["party"], "district": sp["district"],
                    "chamber_role": sp["chamber_role"], "state": b["jurisdiction"], "url": sp["url"],
                }

    # Fetch getRollCall ONLY for Priority & Watch bills (max 20/run, cached permanently)
    rc_limit = 20
    for b in tracked:
        if queries_made >= remaining or rc_calls >= rc_limit:
            break
        tr = triage_map.get(b["id"], "inbox")
        if tr not in ("priority", "watch"):
            continue
        ec = enrich_cache.get(b["id"])
        if not ec or not ec.get("votes"):
            continue
        for v in ec["votes"]:
            rcid = str(v["roll_call_id"])
            if rcid in rc_cache:
                v["records"] = rc_cache[rcid].get("records") or []
                continue
            if queries_made >= remaining or rc_calls >= rc_limit:
                break
            try:
                res = call_ls({"op": "getRollCall", "id": rcid})
                rc_calls += 1
            except Exception as e:  # noqa: BLE001
                log.append("campaign/legiscan getRollCall %s failed: %s" % (rcid, type(e).__name__))
                continue
            if not res or res.get("status") != "OK" or not isinstance(res.get("roll_call"), dict):
                continue
            rc = res["roll_call"]
            recs = []
            for rv in (rc.get("votes") or []):
                if not isinstance(rv, dict) or not rv.get("people_id"):
                    continue
                pid = str(rv["people_id"])
                pinfo = people_cache.get(pid) or {}
                recs.append({
                    "people_id": int(rv["people_id"]),
                    "name": pinfo.get("name") or "",
                    "party": pinfo.get("party") or "",
                    "vote": (rv.get("vote_text") or "").strip(),
                })
            rc_cache[rcid] = {"fetched_at": time.time(), "records": recs}
            v["records"] = recs

    log.append(
        "campaign/legiscan: %d masterlist + %d getBill + %d getRollCall = %d queries (%d/%d today UTC)"
        % (ml_calls, bill_calls, rc_calls, queries_made, used_today + queries_made, daily_budget)
    )


def _norm_comm_tokens(name):
    tokens = re.findall(r"[a-z]+", (name or "").lower())
    return {t for t in tokens if len(t) > 2 and t not in COMM_STOP}


def _chamber_match(bill_chamber, comm_name, os_chamber):
    bc = (bill_chamber or "").lower()
    oc = (os_chamber or "").lower()
    cn = (comm_name or "").lower()
    if bc in ("s", "senate", "upper"):
        if oc == "lower" or "assembly" in cn or "house" in cn:
            return False
    if bc in ("h", "a", "house", "assembly", "lower"):
        if oc == "upper" or "senate" in cn:
            return False
    return True


def _enrich_openstates_rosters_and_events(bills, triage_map, state, log, daily_budget=160, run_budget=25):
    """Fetch weekly-cached committee rosters and upcoming events from Open States v3."""
    key = os.environ.get("OPENSTATES_API_KEY", "").strip()
    if not key:
        log.append("campaign/openstates: skipped (no OPENSTATES_API_KEY)")
        return

    today_utc = api_sweep.utc_today()
    used_today = int(state["openstates_usage"].get(today_utc, 0))
    remaining = max(0, min(daily_budget - used_today, run_budget))
    if remaining <= 0:
        log.append("campaign/openstates: daily/run budget reached (%d/%d UTC)" % (used_today, daily_budget))
        return

    queries_made = 0
    comm_calls = 0
    event_calls = 0
    last_ts = 0.0
    rate_limited = False

    def call_os(path, params):
        nonlocal queries_made, last_ts, rate_limited
        if rate_limited or queries_made >= remaining:
            return None
        elapsed = time.time() - last_ts
        if last_ts > 0 and elapsed < 6.5:
            time.sleep(6.5 - elapsed)
        url = "https://v3.openstates.org/" + path + "?" + urllib.parse.urlencode(params, doseq=True)
        for attempt in range(2):
            last_ts = time.time()
            try:
                queries_made += 1
                state["openstates_usage"][today_utc] = used_today + queries_made
                return api_sweep._http_json(url, headers={"X-API-KEY": key}, timeout=30)
            except urllib.error.HTTPError as e:
                if e.code == 429:
                    if attempt == 0:
                        time.sleep(min(max(int(e.headers.get("Retry-After") or 65), 15), 90))
                        continue
                    rate_limited = True
                    log.append("campaign/openstates: HTTP 429 rate-limited; stopping cleanly")
                    return None
                raise
        return None

    enrich_cache = state.get("bill_enrich_cache") or {}
    roster_cache = state.setdefault("committee_rosters", {})
    events_cache = state.setdefault("openstates_events", {})

    # Determine which Priority/Watch states need committee roster refresh (weekly TTL)
    pw_states = []
    states_with_comm = set()
    for b in bills:
        tr = triage_map.get(b["id"], "inbox")
        if tr not in ("priority", "watch"):
            continue
        jur = b["jurisdiction"]
        if jur != "Federal" and jur not in pw_states:
            pw_states.append(jur)
        ec = enrich_cache.get(b["id"]) or {}
        if ec.get("committee") and ec["committee"].get("name"):
            states_with_comm.add(jur)

    # Fetch committee rosters (up to 3 pages/state, cached 7 days)
    for jur in sorted(states_with_comm):
        if rate_limited or queries_made >= remaining:
            break
        st_abbr = (api_sweep.STATE_ABBR.get(jur) or "").lower()
        if not st_abbr or st_abbr == "us":
            continue
        entry = roster_cache.get(jur)
        if _fresh(entry, COMMITTEE_TTL):
            continue
        jid = "ocd-jurisdiction/country:us/state:%s/government" % st_abbr
        comms = []
        page = 1
        while page <= 3 and queries_made < remaining and not rate_limited:
            try:
                res = call_os("committees", {
                    "jurisdiction": jid,
                    "include": ["memberships"],
                    "per_page": 20,
                    "page": page,
                })
                comm_calls += 1
            except Exception as e:  # noqa: BLE001
                log.append("campaign/openstates committees %s p%d failed: %s" % (jur, page, type(e).__name__))
                break
            if not res:
                break
            for c in (res.get("results") or []):
                if not isinstance(c, dict) or not c.get("name"):
                    continue
                mems = []
                for m in (c.get("memberships") or []):
                    if not isinstance(m, dict):
                        continue
                    pname = (m.get("person_name") or "").strip()
                    pobj = m.get("person") if isinstance(m.get("person"), dict) else {}
                    if not pname:
                        pname = (pobj.get("name") or "").strip()
                    if not pname:
                        continue
                    role = (m.get("role") or "member").strip()
                    crole = pobj.get("current_role") if isinstance(pobj.get("current_role"), dict) else {}
                    mems.append({
                        "name": pname,
                        "role": role,
                        "is_chair": bool(re.search(r"\b(chair|co-chair|chairperson|chairman|chairwoman)\b", role, re.I))
                                    and "vice" not in role.lower(),
                        "is_vice": "vice" in role.lower(),
                        "party": (pobj.get("party") or "")[:1],
                        "district": str(crole.get("district") or ""),
                    })
                mems.sort(key=lambda x: (0 if x["is_chair"] else (1 if x["is_vice"] else 2), x["name"]))
                if mems:
                    comms.append({
                        "name": c["name"].strip(),
                        "chamber": (c.get("chamber") or "").strip(),
                        "members": mems,
                    })
            pg = res.get("pagination") or {}
            if page >= int(pg.get("max_page") or 1):
                break
            page += 1
        if comms:
            roster_cache[jur] = {"fetched_at": time.time(), "committees": comms}

    # Fetch upcoming Open States events (max 5 calls/run, cached 12h per state)
    today_iso = now_ct().date().isoformat()
    for jur in pw_states:
        if rate_limited or queries_made >= remaining or event_calls >= 5:
            break
        st_abbr = (api_sweep.STATE_ABBR.get(jur) or "").lower()
        if not st_abbr or st_abbr == "us":
            continue
        entry = events_cache.get(jur)
        if _fresh(entry, EVENTS_TTL):
            continue
        jid = "ocd-jurisdiction/country:us/state:%s/government" % st_abbr
        try:
            res = call_os("events", {
                "jurisdiction": jid,
                "include": ["agenda"],
                "per_page": 20,
            })
            event_calls += 1
        except Exception as e:  # noqa: BLE001
            log.append("campaign/openstates events %s failed: %s" % (jur, type(e).__name__))
            continue
        if not res:
            continue
        evs = []
        for ev in (res.get("results") or []):
            if not isinstance(ev, dict) or ev.get("deleted"):
                continue
            sd = (ev.get("start_date") or "")[:10]
            if not sd or sd < today_iso:
                continue
            st_time = (ev.get("start_date") or "")[11:16]
            loc = ((ev.get("location") or {}).get("name") or "").strip() if isinstance(ev.get("location"), dict) else ""
            agenda_bills = []
            for ag in (ev.get("agenda") or []):
                if not isinstance(ag, dict):
                    continue
                for re_ent in (ag.get("related_entities") or []):
                    if isinstance(re_ent, dict) and re_ent.get("entity_type") == "bill" and re_ent.get("name"):
                        agenda_bills.append(re_ent["name"].strip())
                desc_txt = ag.get("description") or ""
                for m in re.findall(r"\b(?:HB|SB|AB|HF|SF|LB|LD|A|S|H)\s*\d{1,5}\b", desc_txt):
                    agenda_bills.append(m)
            evs.append({
                "date": sd,
                "time": st_time,
                "name": (ev.get("name") or "").strip(),
                "location": loc,
                "bills": sorted(set(agenda_bills)),
                "agenda_url": _os_event_link(ev),
            })
        events_cache[jur] = {"fetched_at": time.time(), "events": evs}

    log.append(
        "campaign/openstates: %d committee + %d event = %d queries (%d/%d today UTC)"
        % (comm_calls, event_calls, queries_made, used_today + queries_made, daily_budget)
    )


def _os_event_link(ev):
    """#47 Pick the agenda/event URL from an Open States event (links first, then sources)."""
    for group in ("links", "sources"):
        for ln in (ev.get(group) or []):
            if isinstance(ln, dict) and str(ln.get("url") or "").startswith("http"):
                return str(ln["url"]).strip()
    return ""


def _match_committee_roster(jur, comm_name, comm_chamber, roster_cache):
    entry = roster_cache.get(jur)
    if not entry or not entry.get("committees") or not comm_name:
        return None
    target_toks = _norm_comm_tokens(comm_name)
    if not target_toks:
        return None
    best = None
    best_score = 0.0
    for c in entry["committees"]:
        if not _chamber_match(comm_chamber, c["name"], c.get("chamber")):
            continue
        ctoks = _norm_comm_tokens(c["name"])
        if not ctoks:
            continue
        inter = len(target_toks & ctoks)
        if inter == 0:
            continue
        score = (2.0 * inter) / (len(target_toks) + len(ctoks))
        if score > best_score:
            best_score = score
            best = c
    if best and best_score >= 0.55:
        return best
    return None


def _compute_similar_bills(bills):
    """Cross-state similar-bill matching via local TF-IDF cosine similarity (0 API calls)."""
    docs = {}
    df = collections.Counter()
    for b in bills:
        raw = " ".join([
            b.get("title") or "",
            b.get("title") or "",  # weight title 2x
            b.get("summary") or "",
            b.get("issue") or "",
        ]).lower()
        toks = [t for t in re.findall(r"[a-z]{3,}", raw) if t not in STOPWORDS]
        tf = collections.Counter(toks)
        docs[b["id"]] = tf
        for t in tf:
            df[t] += 1

    n = max(1, len(bills))
    vecs = {}
    norms = {}
    for bid, tf in docs.items():
        v = {t: (1.0 + math.log(cnt)) * math.log((n + 1.0) / (df[t] + 1.0) + 1.0) for t, cnt in tf.items()}
        norm = math.sqrt(sum(w * w for w in v.values())) or 1.0
        vecs[bid] = v
        norms[bid] = norm

    out = {}
    for i, a in enumerate(bills):
        aid = a["id"]
        va = vecs[aid]
        na = norms[aid]
        matches = []
        for j, b in enumerate(bills):
            if i == j or a.get("jurisdiction") == b.get("jurisdiction"):
                continue  # strictly cross-state; same-state companions stay separate
            bid = b["id"]
            vb = vecs[bid]
            dot = sum(w * vb[t] for t, w in va.items() if t in vb)
            if dot <= 0:
                continue
            sim = dot / (na * norms[bid])
            if a.get("issue") and a.get("issue") == b.get("issue"):
                sim += 0.05
            if sim >= 0.28:
                matches.append((sim, b))
        matches.sort(key=lambda x: x[0], reverse=True)
        if matches:
            out[aid] = [
                {
                    "id": b["id"],
                    "jurisdiction": b["jurisdiction"],
                    "number": b["number"],
                    "title": (b.get("title") or "")[:110],
                    "issue": b.get("issue") or "",
                    "score": round(min(sim, 0.99), 2),
                }
                for sim, b in matches[:3]
            ]
    return out


def _match_news_to_bills(bills, enrich_bills, private_dir):
    """Match items from private news.json to specific bills (by state+number or state+sponsor+topic)."""
    npath = os.path.join(private_dir, "news.json")
    if not os.path.exists(npath):
        return {}
    try:
        items = json.load(open(npath, encoding="utf-8")).get("items") or []
    except Exception:  # noqa: BLE001
        return {}

    out = {}
    for b in bills:
        bid = b["id"]
        jur = (b.get("jurisdiction") or "").lower()
        abbr = (api_sweep.STATE_ABBR.get(b.get("jurisdiction")) or "").lower()
        num = (b.get("number") or "").strip()
        num_compact = re.sub(r"\s+", "", num).lower()
        num_rx = re.compile(r"(?<![a-z0-9])" + re.escape(num).replace(r"\ ", r"\s*\.?") + r"(?![0-9])", re.I)
        issue = (b.get("issue") or "").lower()

        # Primary sponsor last names (>= 5 chars to avoid false hits)
        sponsors = (enrich_bills.get(bid) or {}).get("sponsors") or []
        last_names = []
        for sp in sponsors:
            if sp.get("role") == "Primary" and sp.get("name"):
                ln = sp["name"].strip().split()[-1].lower()
                if len(ln) >= 5 and ln.isalpha():
                    last_names.append(ln)

        topic_words = {
            w for w in re.findall(r"[a-z]{4,}", ((b.get("title") or "") + " " + (b.get("issue") or "")).lower()) if w not in STOPWORDS
            if len(w) >= 4
        }
        matched = []
        for it in items:
            txt = ((it.get("title") or "") + " " + (it.get("summary") or "") + " " + (it.get("source") or "")).lower()
            has_state = (
                (jur and jur in txt)
                or (abbr and re.search(r"\b" + re.escape(abbr) + r"\b", txt))
                or (jur == "new york" and re.search(r"\bnyc\b", txt))
            )
            if not has_state:
                continue
            reason = ""
            if num_compact and num_rx.search(txt):
                reason = "Bill number & state"
            elif last_names:
                it_issue = (it.get("issue") or "").lower()
                topic_hit = (
                    (issue and it_issue == issue)
                    or it_issue == "companion animals"
                    or any(w in txt for w in topic_words)
                )
                if topic_hit:
                    for ln in last_names:
                        if re.search(r"\b" + re.escape(ln) + r"\b", txt):
                            reason = "Sponsor & topic"
                            break
            if reason:
                matched.append({
                    "id": it.get("id") or "",
                    "title": (it.get("title") or "")[:140],
                    "source": it.get("source") or "",
                    "publishedDate": it.get("publishedDate") or "",
                    "url": it.get("url") or "",
                    "reason": reason,
                })
        if matched:
            matched.sort(key=lambda x: x.get("publishedDate") or "", reverse=True)
            out[bid] = matched[:5]
    return out


def _build_legislator_scorecard(bills, enrich_bills, people_cache):
    """Aggregate sponsorships and roll-call votes per legislator across tracked bills."""
    leg = {}  # key -> profile dict

    def ensure_leg(key, name, state, party="", chamber_role="", district="", url=""):
        if key not in leg:
            leg[key] = {
                "id": key,
                "name": name,
                "state": state,
                "party": party,
                "chamber_role": chamber_role,
                "district": district,
                "url": url,
                "sponsored": [],
                "votes": [],
            }
        else:
            rec = leg[key]
            if not rec["party"] and party:
                rec["party"] = party
            if not rec["district"] and district:
                rec["district"] = district
            if not rec["chamber_role"] and chamber_role:
                rec["chamber_role"] = chamber_role
            if not rec["url"] and url:
                rec["url"] = url
        return leg[key]

    for b in bills:
        bid = b["id"]
        ec = enrich_bills.get(bid) or {}
        # Sponsorships
        seen_sp = set()
        for sp in (ec.get("sponsors") or []):
            if not sp.get("name"):
                continue
            k = sp.get("id") or ("name:%s:%s" % (b["jurisdiction"].lower(), sp["name"].lower()))
            if k in seen_sp:
                continue
            seen_sp.add(k)
            rec = ensure_leg(k, sp["name"], b["jurisdiction"], sp.get("party", ""),
                             sp.get("chamber_role", ""), sp.get("district", ""), sp.get("url", ""))
            rec["sponsored"].append({
                "bill_id": bid,
                "number": b["number"],
                "title": (b.get("title") or "")[:90],
                "issue": b.get("issue") or "",
                "role": sp.get("role") or "Sponsor",
            })

        # Roll-call votes
        for v in (ec.get("votes") or []):
            for rv in (v.get("records") or []):
                pid = str(rv.get("people_id") or "")
                pinfo = people_cache.get(pid) or {}
                name = rv.get("name") or pinfo.get("name")
                if not name:
                    continue
                k = "ls:" + pid if pid else ("name:%s:%s" % (b["jurisdiction"].lower(), name.lower()))
                rec = ensure_leg(k, name, b["jurisdiction"], rv.get("party") or pinfo.get("party", ""),
                                 pinfo.get("chamber_role", ""), pinfo.get("district", ""), pinfo.get("url", ""))
                rec["votes"].append({
                    "bill_id": bid,
                    "number": b["number"],
                    "date": v.get("date") or "",
                    "desc": (v.get("desc") or "")[:80],
                    "vote": rv.get("vote") or "",
                    "passed": bool(v.get("passed")),
                })

    out = list(leg.values())
    out.sort(key=lambda x: (-(len(x["sponsored"]) + len(x["votes"])), x["state"], x["name"]))
    return out



def compute_api_usage(state):
    """Build secret-free LegiScan (monthly/daily) and Open States (daily) usage metrics."""
    today = now_ct().date().isoformat()
    today_utc = api_sweep.utc_today()
    ym = today[:7]
    ls_map = (state or {}).get("legiscan_usage") or {}
    os_map = (state or {}).get("openstates_usage") or {}
    ls_month = sum(int(v or 0) for k, v in ls_map.items() if str(k).startswith(ym))
    ls_today = int(ls_map.get(today_utc) or ls_map.get(today) or 0)
    ls_all = sum(int(v or 0) for v in ls_map.values())
    os_today = int(os_map.get(today_utc) or os_map.get(today) or 0)
    os_month = sum(int(v or 0) for k, v in os_map.items() if str(k).startswith(ym))
    return {
        "month": ym,
        "today": today,
        "legiscan": {
            "month_used": ls_month,
            "month_limit": 10000,
            "today_used": ls_today,
            "all_time_used": ls_all,
        },
        "openstates": {
            "today_used": os_today,
            "daily_limit": 250,
            "month_used": os_month,
        },
        "updated_ct": now_ct().strftime("%B %d, %Y %I:%M %p CT"),
    }


def _detect_priority_text_changes(bills, triage_map, state, log, daily_budget=250, run_budget=12):
    """Detect new text versions or amendments on Priority bills and generate deterministic diff summaries.

    Only fetches getBillText / getAmendment when a new doc_id or amendment_id appears
    (which itself only happens when LegiScan change_hash changed). Caches extracted text permanently.
    """
    enrich_cache = state.get("bill_enrich_cache") or {}
    ver_cache = state.setdefault("text_version_cache", {})
    doc_cache = state.setdefault("text_doc_cache", {})
    changes_log = state.setdefault("text_changes_log", {})

    key = os.environ.get("LEGISCAN_API_KEY", "").strip()
    today_utc = api_sweep.utc_today()
    used_today = int(state.setdefault("legiscan_usage", {}).get(today_utc, 0))
    remaining = max(0, min(daily_budget - used_today, run_budget))
    queries_made = 0

    def fetch_doc_text(op_name, id_val, cache_key):
        nonlocal queries_made
        if cache_key in doc_cache:
            return doc_cache[cache_key]
        if not key or queries_made >= remaining:
            return ""
        try:
            res = api_sweep.legiscan_call(key, {"op": op_name, "id": id_val})
            queries_made += 1
            state["legiscan_usage"][today_utc] = int(state["legiscan_usage"].get(today_utc, 0)) + 1
            obj = (res or {}).get("text") or (res or {}).get("amendment") or {}
            txt = bill_text_diff.extract_plain_text(obj.get("doc") or "", obj.get("mime") or "")
            if txt:
                doc_cache[cache_key] = txt[:40000]
            return doc_cache.get(cache_key, "")
        except Exception as e:  # noqa: BLE001
            log.append("campaign/text %s %s failed: %s" % (op_name, id_val, type(e).__name__))
            return ""

    detected = 0
    for b in bills:
        bid = b["id"]
        if triage_map.get(bid, "inbox") != "priority":
            continue
        ec = enrich_cache.get(bid) or {}
        texts = ec.get("texts") or []
        amends = ec.get("amendments") or []
        cur_doc_ids = [int(t["doc_id"]) for t in texts if t.get("doc_id")]
        cur_am_ids = [int(a["amendment_id"]) for a in amends if a.get("amendment_id")]
        if not cur_doc_ids and not cur_am_ids:
            continue

        prev = ver_cache.get(bid)
        if prev is None:
            # First observation: seed baseline without spending text queries or firing alerts.
            ver_cache[bid] = {
                "doc_ids": cur_doc_ids,
                "amendment_ids": cur_am_ids,
                "latest_doc_id": cur_doc_ids[-1] if cur_doc_ids else None,
                "latest_doc_label": (texts[-1].get("type") or "Introduced") if texts else "",
            }
            continue

        prev_docs = set(prev.get("doc_ids") or [])
        prev_ams = set(prev.get("amendment_ids") or [])
        new_texts = [t for t in texts if int(t["doc_id"]) not in prev_docs]
        new_ams = [a for a in amends if int(a["amendment_id"]) not in prev_ams]

        bill_changes = changes_log.setdefault(bid, [])
        prev_latest_id = prev.get("latest_doc_id")
        prev_latest_label = prev.get("latest_doc_label") or "Previous version"

        for t in new_texts:
            did = int(t["doc_id"])
            old_txt = fetch_doc_text("getBillText", prev_latest_id, "doc:%s" % prev_latest_id) if prev_latest_id else ""
            new_txt = fetch_doc_text("getBillText", did, "doc:%s" % did)
            diff_info = bill_text_diff.summarize_text_diff(
                old_txt, new_txt, new_label=t.get("type") or "New text", old_label=prev_latest_label
            )
            bill_changes.append({
                "id": "doc:%s" % did,
                "kind": "text",
                "label": t.get("type") or "New text version",
                "date": t.get("date") or now_ct().date().isoformat(),
                "prev_label": prev_latest_label,
                "summary": diff_info["summary"],
                "words_added": diff_info["words_added"],
                "words_removed": diff_info["words_removed"],
                "added_phrases": diff_info["added_phrases"],
                "removed_phrases": diff_info["removed_phrases"],
                "url": t.get("state_link") or t.get("url") or b.get("official_url") or "",
                "detected_at": now_ct().strftime("%Y-%m-%d %I:%M %p CT"),
            })
            prev_latest_id = did
            prev_latest_label = t.get("type") or prev_latest_label
            detected += 1

        for a in new_ams:
            aid = int(a["amendment_id"])
            am_txt = fetch_doc_text("getAmendment", aid, "am:%s" % aid)
            title = a.get("title") or "Amendment"
            desc = a.get("description") or ""
            status = "Adopted" if a.get("adopted") else "Proposed"
            summary = "%s amendment (%s)%s" % (status, title, (": " + desc) if desc else "")
            if am_txt:
                lines = [l for l in am_txt.splitlines() if len(l) >= 18][:2]
                if lines:
                    summary += ' — "' + lines[0][:110] + '"'
            bill_changes.append({
                "id": "am:%s" % aid,
                "kind": "amendment",
                "label": "%s (%s)" % (title, status),
                "date": a.get("date") or now_ct().date().isoformat(),
                "prev_label": prev_latest_label,
                "summary": summary,
                "words_added": len(am_txt.split()) if am_txt else 0,
                "words_removed": 0,
                "added_phrases": [],
                "removed_phrases": [],
                "url": a.get("state_link") or a.get("url") or b.get("official_url") or "",
                "detected_at": now_ct().strftime("%Y-%m-%d %I:%M %p CT"),
            })
            detected += 1

        # Keep last 5 changes per bill
        changes_log[bid] = bill_changes[-5:]
        ver_cache[bid] = {
            "doc_ids": cur_doc_ids,
            "amendment_ids": cur_am_ids,
            "latest_doc_id": cur_doc_ids[-1] if cur_doc_ids else prev.get("latest_doc_id"),
            "latest_doc_label": (texts[-1].get("type") or prev_latest_label) if texts else prev_latest_label,
        }

    if detected or queries_made:
        log.append("campaign/text: %d new Priority text/amendment change(s), %d LegiScan text call(s)" % (detected, queries_made))

def _detect_and_send_alerts(bills, enrich_bills, triage_map, state, cfg, data, log):
    """Detect status changes on Priority (and optionally Watch) bills and send one digest per sweep."""
    include_watch = (
        os.environ.get("ALERT_INCLUDE_WATCH") == "1"
        or bool(((data.get("meta") or {}).get("alert_settings") or {}).get("include_watch"))
    )
    watched_tiers = {"priority", "watch"} if include_watch else {"priority"}
    snap = state.setdefault("alert_snapshot", {})
    changes = []

    for b in bills:
        bid = b["id"]
        tr = triage_map.get(bid, "inbox")
        ec = enrich_bills.get(bid) or {}
        cur = {
            "last_action": ec.get("last_action") or b.get("last_action") or "",
            "last_action_date": ec.get("last_action_date") or b.get("last_action_date_iso") or "",
            "hearings": len(ec.get("hearings") or []),
            "votes": len(ec.get("votes") or []),
            "text_changes": len(ec.get("text_changes") or []),
            "fiscal_notes": len(ec.get("fiscal_notes") or []),
        }
        prev = snap.get(bid)
        if prev is None:
            # First observation: seed baseline without flooding email.
            snap[bid] = cur
            continue
        if tr not in watched_tiers:
            snap[bid] = cur
            continue

        reasons = []
        if cur["last_action"] and cur["last_action"] != prev.get("last_action"):
            reasons.append("New action (%s): %s" % (cur["last_action_date"] or "recent", cur["last_action"]))
        if cur["hearings"] > int(prev.get("hearings") or 0):
            reasons.append("New hearing scheduled (%d total)" % cur["hearings"])
        if cur["votes"] > int(prev.get("votes") or 0):
            reasons.append("New roll-call vote recorded (%d total)" % cur["votes"])
        if cur["text_changes"] > int(prev.get("text_changes") or 0):
            latest_tc = (ec.get("text_changes") or [])[-1]
            reasons.append("Bill text changed (%s): %s" % (latest_tc.get("label") or "New version", latest_tc.get("summary") or "Text updated"))
        if cur["fiscal_notes"] > int(prev.get("fiscal_notes") or 0):
            latest_fn = (ec.get("fiscal_notes") or [])[-1]
            reasons.append("Fiscal note posted (%s): %s" % (latest_fn.get("date") or "recent", latest_fn.get("title") or "Fiscal Note"))
        snap[bid] = cur

        if reasons:
            changes.append({
                "bill_id": bid,
                "state": b["jurisdiction"],
                "number": b["number"],
                "title": b.get("title") or "",
                "triage": tr,
                "url": b.get("official_url") or "",
                "reasons": reasons,
            })

    alert_meta = {
        "recipient": ALERT_RECIPIENT,
        "include_watch": include_watch,
        "last_checked": now_ct().strftime("%B %d, %Y %I:%M %p CT"),
        "changes_detected": len(changes),
        "last_sent": ((data.get("meta") or {}).get("campaign") or {}).get("alerts", {}).get("last_sent", ""),
        "status": "idle (no changes)",
    }

    if not changes:
        return alert_meta

    # Record any new text changes in Activity History (non-fatal if Apps Script not yet redeployed)
    _wh_url = (cfg.get("syncWebhookUrl") or "").strip()
    _wh_tok = (cfg.get("syncToken") or "").strip()
    if _wh_url:
        for ch in changes:
            for r in ch.get("reasons") or []:
                if r.startswith("Bill text changed") or r.startswith("Fiscal note posted"):
                    try:
                        _lp = json.dumps({
                            "op": "log_activity",
                            "token": _wh_tok,
                            "itemType": "Bill",
                            "item": "%s %s" % (ch["state"], ch["number"]),
                            "action": "Text changed",
                            "details": r[:450],
                            "itemId": ch["bill_id"],
                        }).encode("utf-8")
                        _lr = urllib.request.Request(_wh_url, data=_lp, method="POST",
                                                     headers={"Content-Type": "text/plain;charset=utf-8", "User-Agent": UA})
                        urllib.request.urlopen(_lr, timeout=15).read()
                    except Exception:
                        pass

    # Send one digest via Apps Script Sync Bridge
    url = (cfg.get("syncWebhookUrl") or "").strip()
    token = (cfg.get("syncToken") or "").strip()
    if not url:
        alert_meta["status"] = "skipped (no syncWebhookUrl)"
        log.append("campaign/alerts: %d changes detected, skipped (no syncWebhookUrl)" % len(changes))
        return alert_meta

    stamp = now_ct().strftime("%b %d, %Y %I:%M %p CT")
    subject = "Bill Tracker Alert: %d tracked bill update%s (%s)" % (
        len(changes), "s" if len(changes) != 1 else "", now_ct().strftime("%b %d")
    )
    lines = ["National Companion Animal Bill Action Tracker — Status Updates (%s)" % stamp, ""]
    for ch in changes:
        lines.append("* %s %s [%s] — %s" % (ch["state"], ch["number"], ch["triage"].upper(), ch["title"]))
        for r in ch["reasons"]:
            lines.append("    - " + r)
        if ch["url"]:
            lines.append("    - " + ch["url"])
        lines.append("")
    lines.append("Open tracker: https://itsprestonm.github.io/companion-animal-bills/")
    body = "\n".join(lines)

    payload = json.dumps({
        "op": "send_alert",
        "token": token,
        "to": ALERT_RECIPIENT,
        "subject": subject,
        "body": body,
        "changes": changes,
    }).encode("utf-8")
    try:
        req = urllib.request.Request(url, data=payload, method="POST",
                                     headers={"Content-Type": "text/plain;charset=utf-8", "User-Agent": UA})
        with urllib.request.urlopen(req, timeout=30) as r:
            resp = json.loads(r.read().decode("utf-8", "ignore"))
        if resp.get("ok"):
            alert_meta["last_sent"] = now_ct().strftime("%B %d, %Y %I:%M %p CT")
            alert_meta["status"] = "sent (%d updates)" % len(changes)
            log.append("campaign/alerts: digest sent to %s (%d updates)" % (ALERT_RECIPIENT, len(changes)))
        else:
            err = resp.get("error") or "bridge not enabled"
            alert_meta["status"] = "needs Apps Script redeploy (%s)" % err
            log.append("campaign/alerts: %d updates pending Apps Script send_alert deploy (%s)" % (len(changes), err))
    except Exception as e:  # noqa: BLE001
        alert_meta["status"] = "webhook error (%s)" % type(e).__name__
        log.append("campaign/alerts: webhook call failed (%s)" % type(e).__name__)

    return alert_meta


def enrich_tracker(data, private_dir, log, backfill=False):
    """Run all 8 campaign enrichments and store results cleanly in data['meta']['campaign']."""
    bills = data.get("bills") or []
    spath = api_sweep.state_file_path(private_dir)
    state = api_sweep.load_state(spath)
    cfg = _load_config(private_dir)
    triage_map = _fetch_triage_map(cfg, log)

    # 1, 2, 8: LegiScan enrichment (hearings, sponsors, committees, roll-call votes)
    _enrich_legiscan(
        bills, triage_map, state, log,
        daily_budget=450 if backfill else int(os.environ.get("LEGISCAN_DAILY_BUDGET") or 250),
        run_budget=180 if backfill else 90,
    )

    # 1, 3: Open States committee rosters (weekly) + upcoming events
    _enrich_openstates_rosters_and_events(
        bills, triage_map, state, log,
        daily_budget=180 if backfill else int(os.environ.get("OPENSTATES_DAILY_BUDGET") or 160),
        run_budget=45 if backfill else 25,
    )

    # 2b: Detect text version / amendment changes on Priority bills
    _detect_priority_text_changes(bills, triage_map, state, log)

    # Assemble per-bill campaign records
    enrich_cache = state.get("bill_enrich_cache") or {}
    roster_cache = state.get("committee_rosters") or {}
    events_cache = state.get("openstates_events") or {}
    people_cache = state.get("people_cache") or {}

    # 4: Load verified 2027 session deadlines
    deadlines = {}
    if os.path.exists(DEADLINES_FILE):
        try:
            deadlines = json.load(open(DEADLINES_FILE, encoding="utf-8"))
        except Exception:  # noqa: BLE001
            deadlines = {}

    # 5: Cross-state similar bills (0 API calls)
    similar_map = tracker_features.compute_model_bill_matches(bills, enrich_cache, state.get('text_doc_cache') or {})

    # Merge Open States events + committee rosters + fallback sponsors into per-bill view
    campaign_bills = {}
    matched_committees = {}

    for b in bills:
        bid = b["id"]
        jur = b["jurisdiction"]
        nn = api_sweep.norm_number(b["number"])
        ec = dict(enrich_cache.get(bid) or {})

        # Fallback sponsors from existing bill.actions if LegiScan didn't have them
        sponsors = list(ec.get("sponsors") or [])
        if not sponsors:
            for act in (b.get("actions") or {}).values():
                if not isinstance(act, dict):
                    continue
                for sp in (act.get("sponsors") or []):
                    if isinstance(sp, dict) and sp.get("name"):
                        for part in [x.strip() for x in sp["name"].split(",") if x.strip()]:
                            sponsors.append({
                                "id": "name:%s:%s" % (jur.lower(), part.lower()),
                                "name": part,
                                "role": "Primary",
                                "chamber_role": "",
                                "party": "",
                                "district": "",
                                "url": sp.get("contact_url") or "",
                            })

        # Hearings: LegiScan + Open States events matching this bill number
        hearings = list(ec.get("hearings") or [])
        seen_h = {(h["date"], h.get("time", ""), (h.get("description") or "").lower()[:50]) for h in hearings}
        for ev in (events_cache.get(jur) or {}).get("events") or []:
            ev_nums = {api_sweep.norm_number(x) for x in (ev.get("bills") or [])}
            if nn in ev_nums:
                k = (ev["date"], ev.get("time", ""), (ev.get("name") or "").lower()[:50])
                if k not in seen_h:
                    seen_h.add(k)
                    hearings.append({
                        "date": ev["date"],
                        "time": ev.get("time", ""),
                        "type": "Hearing",
                        "committee": ev.get("name", ""),
                        "location": ev.get("location", ""),
                        "description": ev.get("name", ""),
                        "source": "Open States",
                        "agenda_url": ev.get("agenda_url") or "",
                    })
        hearings.sort(key=lambda h: (h.get("date") or "9999", h.get("time") or ""))

        # Committee + matched Open States roster
        committee = ec.get("committee")
        committee_key = ""
        if committee and committee.get("name"):
            roster = _match_committee_roster(jur, committee["name"], committee.get("chamber") or b.get("chamber"), roster_cache)
            if roster:
                committee_key = "%s::%s" % (jur, roster["name"])
                if committee_key not in matched_committees:
                    matched_committees[committee_key] = {
                        "state": jur,
                        "name": roster["name"],
                        "chamber": roster.get("chamber") or "",
                        "members": roster["members"],
                    }

        # Compact roll-call votes (keep summary + records with resolved names)
        votes = []
        for v in (ec.get("votes") or []):
            votes.append({
                "roll_call_id": v["roll_call_id"],
                "date": v.get("date") or "",
                "desc": v.get("desc") or "",
                "yea": v.get("yea") or 0,
                "nay": v.get("nay") or 0,
                "nv": v.get("nv") or 0,
                "absent": v.get("absent") or 0,
                "passed": bool(v.get("passed")),
                "chamber": v.get("chamber") or "",
                "records": v.get("records") or [],
            })

        _today = now_ct().date()
        _tr = triage_map.get(bid, "inbox")
        _odds = tracker_features.compute_passage_odds(b, ec, deadlines, _today)
        _dls = tracker_features.compute_bill_deadlines(b, deadlines, _today)
        _days_since, _is_stale, _gov_desk = tracker_features.compute_stale_and_governor(b, ec, _tr, _today)
        campaign_bills[bid] = {
            "hearings": hearings,
            "sponsors": sponsors,
            "committee": committee,
            "committee_key": committee_key,
            "votes": votes,
            "similar_bills": similar_map.get(bid) or [],
            "related_news": [],
            "last_action": ec.get("last_action") or "",
            "last_action_date": ec.get("last_action_date") or "",
            "texts_count": len(ec.get("texts") or []),
            "amendments_count": len(ec.get("amendments") or []),
            "latest_text": (ec.get("texts") or [None])[-1],
            "text_changes": (state.get("text_changes_log") or {}).get(bid) or [],
            "change_hash": ec.get("change_hash") or "",
            "passage_odds": _odds,
            "deadlines": _dls,
            "days_since_action": _days_since,
            "is_stale_priority": _is_stale,
            "governor_desk": _gov_desk,
            "fiscal_notes": ec.get("fiscal_notes") or [],
            "testimony_rule": tracker_features.get_testimony_rule(jur),
            "progress": tracker_features.compute_progress_stage(b, ec),
            "red_flags": tracker_features.scan_red_flags(b, state.get("text_doc_cache") or {}, ec),
            "search_excerpt": tracker_features.build_search_excerpt(b, ec, state.get("text_doc_cache") or {}),
            "policy_checklist": batch5_features.build_policy_checklist(b, ec, state.get("text_doc_cache") or {}),
        }

    # 6: News tied to each bill (0 API calls)
    news_map = tracker_features.match_news_to_bills_v2(bills, campaign_bills, private_dir)
    for bid, nlist in news_map.items():
        if bid in campaign_bills:
            campaign_bills[bid]["related_news"] = nlist

    # 8: Legislator scorecard index + Open States official contacts + committee links
    legislators = _build_legislator_scorecard(bills, campaign_bills, people_cache)
    contacts_map = tracker_features.enrich_openstates_contacts(
        bills, enrich_cache, matched_committees, triage_map, state, log, api_sweep
    )
    # Build (state, member_name) -> committees list from matched_committees
    _member_comms = {}
    for _ck, _cm in matched_committees.items():
        _st = (_cm.get("state") or "").lower()
        for _m in (_cm.get("members") or []):
            _mk = "%s::%s" % (_st, (_m.get("name") or "").strip().lower())
            _member_comms.setdefault(_mk, []).append(_cm.get("name") or "")
            _ct = contacts_map.get(_mk)
            if _ct:
                _m["email"] = _ct.get("email") or ""
                _m["phone"] = _ct.get("phone") or ""
                _m["office"] = _ct.get("office") or ""
    for _lrec in (legislators.values() if isinstance(legislators, dict) else legislators):
        _lk = "%s::%s" % ((_lrec.get("state") or "").lower(), (_lrec.get("name") or "").strip().lower())
        _lrec["committees"] = sorted(set(_member_comms.get(_lk) or []))
        _ct = contacts_map.get(_lk)
        if _ct:
            _lrec["email"] = _ct.get("email") or ""
            _lrec["phone"] = _ct.get("phone") or ""
            _lrec["office"] = _ct.get("office") or ""
    for _bid, _bc in campaign_bills.items():
        _bobj = next((x for x in bills if x["id"] == _bid), None)
        _st = ((_bobj or {}).get("jurisdiction") or "").lower()
        for _sp in (_bc.get("sponsors") or []):
            _sk = "%s::%s" % (_st, (_sp.get("name") or "").strip().lower())
            _sp["committees"] = sorted(set(_member_comms.get(_sk) or []))
            _ct = contacts_map.get(_sk)
            if _ct:
                _sp["email"] = _ct.get("email") or ""
                _sp["phone"] = _ct.get("phone") or ""
                _sp["office"] = _ct.get("office") or ""
    committee_heatmap = tracker_features.build_committee_heatmap(bills, campaign_bills, matched_committees, triage_map)
    state_scorecard = tracker_features.build_state_scorecard(bills, campaign_bills, triage_map)
    bulk_history.update_bulk_datasets(state, api_sweep, log)
    past_champions, filing_trends = bulk_history.build_past_champions_and_trends(bills, state, deadlines)
    sponsor_turnover = bulk_history.detect_sponsor_turnover(bills, campaign_bills, state, log)
    enacted_laws = tracker_features.build_enacted_laws(bills, campaign_bills)
    # Batch 5: #44 text versions (Priority only), #47 agenda changes, #46 session flags
    text_versions, tv_stats = batch5_features.build_text_versions(bills, campaign_bills, triage_map, state)
    agenda_changes = batch5_features.update_agenda_watch(bills, campaign_bills, triage_map, state, now_ct().date().isoformat())
    session_flags = batch5_features.legiscan_session_flags(state)
    session_breaks = batch5_features.session_breaks()
    log.append("batch5: text versions bills=%d versions=%d chars=%d | agenda changes=%d" % (
        tv_stats["bills_with_versions"], tv_stats["versions"], tv_stats["chars"], len(agenda_changes)))
    tracker_features.sync_priority_hearings_to_sheet(bills, campaign_bills, triage_map, cfg, log)

    # 7: Status-change alerts
    alert_meta = _detect_and_send_alerts(bills, campaign_bills, triage_map, state, cfg, data, log)

    api_sweep.save_state(spath, state)

    # Surface API usage counters (secret-free) for Command Center
    data.setdefault("meta", {})["api_usage"] = compute_api_usage(state)

    # Store everything cleanly under data["meta"]["campaign"]
    data.setdefault("meta", {})
    data["meta"]["campaign"] = {
        "updated_ct": now_ct().strftime("%B %d, %Y %I:%M %p CT"),
        "bills": campaign_bills,
        "committees": matched_committees,
        "legislators": legislators,
        "session_deadlines": deadlines,
        "alerts": alert_meta,
        "committee_heatmap": committee_heatmap,
        "state_scorecard": state_scorecard,
        "past_champions": past_champions,
        "filing_trends": filing_trends,
        "sponsor_turnover": sponsor_turnover,
        "enacted_laws": enacted_laws,
        "text_versions": text_versions,
        "agenda_changes": agenda_changes,
        "session_flags": session_flags,
        "session_breaks": session_breaks,
    }

    # Generate public unguessable-token ICS calendar feeds
    try:
        generate_ics.generate_ics_feeds(data, private_dir, triage_map, log)
    except Exception as e:  # noqa: BLE001
        log.append("ics feeds skipped (%s)" % type(e).__name__)

    # Summary stats
    with_sponsors = sum(1 for v in campaign_bills.values() if v["sponsors"])
    with_hearings = sum(1 for v in campaign_bills.values() if v["hearings"])
    total_hearings = sum(len(v["hearings"]) for v in campaign_bills.values())
    with_comm = sum(1 for v in campaign_bills.values() if v["committee"])
    with_rosters = sum(1 for v in campaign_bills.values() if v["committee_key"])
    with_similar = sum(1 for v in campaign_bills.values() if v["similar_bills"])
    with_news = sum(1 for v in campaign_bills.values() if v["related_news"])
    with_votes = sum(1 for v in campaign_bills.values() if v["votes"])
    log.append(
        "campaign summary: sponsors=%d/%d | committees=%d (rosters=%d, %d unique) | hearings=%d (%d bills) | similar=%d | news=%d | votes=%d | legislators=%d"
        % (with_sponsors, len(bills), with_comm, with_rosters, len(matched_committees),
           total_hearings, with_hearings, with_similar, with_news, with_votes, len(legislators))
    )
    return data["meta"]["campaign"]


if __name__ == "__main__":
    pdir = (os.environ.get("TRACKER_PRIVATE_DIR")
            or os.environ.get("COMPANION_BILLS_PRIVATE_DIR")
            or api_sweep.monitor.PRIVATE_DATA)
    bpath = os.path.join(pdir, "bills.json")
    with open(bpath, encoding="utf-8") as f:
        d = json.load(f)
    logs = []
    enrich_tracker(d, pdir, logs, backfill=("--backfill" in sys.argv))
    tmp = bpath + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, bpath)
    for line in logs:
        print(line)
