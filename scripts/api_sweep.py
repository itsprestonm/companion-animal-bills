#!/usr/bin/env python3
"""50-state + Congress API sweepers for LegiScan (free public tier) and Open States v3 (free tier).

Designed to stay well under both services' free quotas:
  - LegiScan free tier: 10,000 queries/month (~2 req/sec). We enforce a daily UTC budget
    (default 250/day, ~7,500/month), >= 0.6s between requests, >= 1 hour cooldown per
    identical search query, and a persistent bill_id -> change_hash cache so getBill is
    only called for genuinely new or changed bills that pass title classification.
  - Open States free tier: ~10 req/min and 250 req/day (UTC). We enforce a daily UTC
    budget (default 160/day), >= 6.5s between requests, and graceful 429 backoff.

Never prints or logs API keys.
"""
import datetime as dt
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
import sys
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import monitor  # noqa: E402

UA = monitor.UA

STATE_ABBR = {
    "Federal": "US", "Alabama": "AL", "Alaska": "AK", "Arizona": "AZ", "Arkansas": "AR",
    "California": "CA", "Colorado": "CO", "Connecticut": "CT", "Delaware": "DE",
    "District of Columbia": "DC", "Florida": "FL", "Georgia": "GA", "Hawaii": "HI",
    "Idaho": "ID", "Illinois": "IL", "Indiana": "IN", "Iowa": "IA", "Kansas": "KS",
    "Kentucky": "KY", "Louisiana": "LA", "Maine": "ME", "Maryland": "MD",
    "Massachusetts": "MA", "Michigan": "MI", "Minnesota": "MN", "Mississippi": "MS",
    "Missouri": "MO", "Montana": "MT", "Nebraska": "NE", "Nevada": "NV",
    "New Hampshire": "NH", "New Jersey": "NJ", "New Mexico": "NM", "New York": "NY",
    "North Carolina": "NC", "North Dakota": "ND", "Ohio": "OH", "Oklahoma": "OK",
    "Oregon": "OR", "Pennsylvania": "PA", "Rhode Island": "RI", "South Carolina": "SC",
    "South Dakota": "SD", "Tennessee": "TN", "Texas": "TX", "Utah": "UT", "Vermont": "VT",
    "Virginia": "VA", "Washington": "WA", "West Virginia": "WV", "Wisconsin": "WI",
    "Wyoming": "WY",
}
ABBR_TO_STATE = {v: k for k, v in STATE_ABBR.items()}

# 10 focused national full-text queries aligned with scripts/keywords.json categories.
LEGISCAN_QUERIES = [
    ("pet-inclusive-housing", '("pet deposit" OR "pet fee" OR "pet rent" OR "pet-inclusive" OR "pets in housing" OR "pets in rental" OR "breed restriction" OR "companion animals in housing")'),
    ("vet-access-to-care", '("veterinary technician" OR "veterinary telemedicine" OR "veterinary telehealth" OR "veterinary malpractice" OR "veterinary loan repayment" OR "veterinary practice act" OR "veterinarian-client-patient")'),
    ("spay-neuter", '("spay" OR "neuter" OR "animal population control" OR "pet sterilization" OR "dog and cat sterilization")'),
    ("community-cats", '("community cat" OR "community cats" OR "feral cat" OR "feral cats" OR "trap-neuter-return" OR "free-roaming cat")'),
    ("cat-declawing", '("declaw" OR "declawing" OR "onychectomy" OR "tendonectomy")'),
    ("bsl-breed-laws", '("breed-specific" OR "breed specific legislation" OR "breed ban" OR "breed-neutral" OR "banned breed")'),
    ("dog-bite-dangerous-dog", '("dangerous dog" OR "vicious dog" OR "dog bite" OR "dog attack" OR "potentially dangerous dog" OR "aggressive dog")'),
    ("companion-animals", '("companion animal" OR "animal shelter" OR "animal cruelty" OR "tethering" OR "service animal" OR "assistance animal" OR "emotional support animal")'),
    ("state-animal-agencies", '("office of animal welfare" OR "department of animal welfare" OR "animal welfare commission" OR "animal protection commission" OR "animal welfare board" OR "state animal welfare agency")'),
    ("misc-pet", '("pet food" OR "dog fighting" OR "shelter animal" OR "releasing agency" OR "animal control" OR "veterinary shortage")'),
]

# Open States v3 cross-check queries (concise plain queries that work reliably with Open States search).
OPENSTATES_QUERIES = [
    "pet deposit",
    "pet fee",
    "veterinary",
    "spay neuter",
    "community cat",
    "feral cat",
    "declaw",
    "breed specific",
    "dangerous dog",
    "dog bite",
    "companion animal",
    "animal shelter",
    "animal welfare commission",
    "service animal",
]

GENERIC_TERMS = re.compile(r"\b(telemedicine|telehealth|teletriage|sterilization|sterilized)\b", re.I)
ANIMAL_CONTEXT = re.compile(
    r"\b(animal|animals|pet|pets|dog|dogs|cat|cats|canine|feline|veterinar\w*|vet|puppy|puppies|kitten\w*|"
    r"shelter|shelters|breed\w*|declaw\w*|onychectomy|spay\w*|neuter\w*|kennel\w*|companion)\b", re.I)


def generic_only(text):
    return bool(GENERIC_TERMS.search(text or "")) and not ANIMAL_CONTEXT.search(text or "")


def norm_number(num):
    s = (num or "").upper().replace(".", " ")
    s = re.sub(r"\s+", " ", s).strip()
    m = re.match(r"([A-Z ]+?)\s*0*(\d+)\s*([A-Z]?)$", s)
    if not m:
        return re.sub(r"[^A-Z0-9]", "", s)
    return re.sub(r"\s", "", m.group(1)) + m.group(2) + m.group(3)


def utc_today():
    return dt.datetime.now(dt.timezone.utc).date().isoformat()


def target_session_year():
    today = dt.datetime.now(dt.timezone.utc).date()
    # In Nov/Dec, target the upcoming session year (e.g., Dec 2026 -> 2027).
    return today.year + 1 if today.month >= 11 else today.year


def state_file_path(private_dir=None):
    base = (private_dir or os.environ.get("TRACKER_PRIVATE_DIR")
            or os.environ.get("COMPANION_BILLS_PRIVATE_DIR") or monitor.PRIVATE_DATA)
    return os.path.join(base, "api_sweep_state.json")


def load_state(path):
    default = {
        "legiscan_cache": {},
        "legiscan_usage": {},
        "legiscan_last_search": {},
        "openstates_usage": {},
        "openstates_last_search": {},
    }
    if not os.path.exists(path):
        return default
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
        for k, v in default.items():
            d.setdefault(k, v)
        return d
    except Exception:  # noqa: BLE001
        return default


def save_state(path, state):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    # Keep only the last 35 days of usage counters so the file stays compact.
    cutoff = (dt.datetime.now(dt.timezone.utc).date() - dt.timedelta(days=35)).isoformat()
    for ukey in ("legiscan_usage", "openstates_usage"):
        state[ukey] = {d: c for d, c in state.get(ukey, {}).items() if d >= cutoff}
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2, sort_keys=True)
        f.write("\n")
    os.replace(tmp, path)


def _http_json(url, headers=None, timeout=30):
    h = {"User-Agent": UA, "Accept": "application/json"}
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, headers=h)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", "ignore"))


def _legiscan_session_active(session, last_action_date):
    """Keep 2027 sessions and 2026 prefile/carryover/active bills; drop dead 2025 bills."""
    if not isinstance(session, dict):
        return (last_action_date or "") >= "2026-01-01"
    y_start = int(session.get("year_start") or 0)
    y_end = int(session.get("year_end") or 0)
    prefile = int(session.get("prefile") or 0)
    sine_die = int(session.get("sine_die") or 0)
    if y_end >= 2027 or y_start >= 2027 or prefile == 1:
        return True
    if y_end == 2026:
        # Active 2026 session or bill with 2026 action (carryover/prefile)
        if sine_die == 0:
            return True
        if (last_action_date or "") >= "2026-06-01":
            return True
    return False


def _legiscan_filed_date(bill):
    hist = bill.get("history") or []
    dates = [h.get("date") for h in hist if isinstance(h, dict) and h.get("date")]
    if dates:
        return min(dates)
    return bill.get("status_date") or ""


def _legiscan_primary_sponsor(bill):
    sponsors = bill.get("sponsors") or []
    prim = [s.get("name") for s in sponsors if isinstance(s, dict) and s.get("sponsor_type_id") == 1 and s.get("name")]
    if not prim:
        prim = [s.get("name") for s in sponsors if isinstance(s, dict) and s.get("name")][:1]
    return ", ".join(prim[:3])


def _legiscan_companions(bill):
    sasts = bill.get("sasts") or []
    out = []
    for s in sasts:
        if not isinstance(s, dict):
            continue
        stype = (s.get("type") or "").lower()
        num = (s.get("sast_bill_number") or "").strip()
        if num and any(k in stype for k in ("same as", "identical", "companion")):
            out.append(num)
    return out


def src_legiscan(log, existing_keys=None, private_dir=None, daily_budget=None, run_budget=None,
                 max_pages=3, ignore_cooldown=False):
    key = os.environ.get("LEGISCAN_API_KEY", "").strip()
    if not key:
        log.append("legiscan: skipped (no LEGISCAN_API_KEY)")
        return []

    existing_keys = existing_keys or set()
    kw = monitor.load_keywords()
    spath = state_file_path(private_dir)
    state = load_state(spath)
    today_utc = utc_today()

    daily_cap = int(daily_budget or os.environ.get("LEGISCAN_DAILY_BUDGET") or 250)
    run_cap = int(run_budget or os.environ.get("LEGISCAN_RUN_BUDGET") or 125)
    used_today = int(state["legiscan_usage"].get(today_utc, 0))
    remaining = max(0, min(daily_cap - used_today, run_cap))
    if remaining <= 0:
        log.append("legiscan: daily/run budget reached (%d/%d used today UTC)" % (used_today, daily_cap))
        return []

    cache = state["legiscan_cache"]
    last_search = state["legiscan_last_search"]
    yr = target_session_year()
    now_ts = time.time()
    queries_made = 0
    search_calls = 0
    bill_calls = 0
    cache_hits = 0
    out = []
    candidates_to_fetch = {}  # bill_id -> search hit dict

    def call_legiscan(params):
        nonlocal queries_made
        if queries_made >= remaining:
            return None
        time.sleep(0.6)  # stay comfortably under 2 req/sec
        qs = urllib.parse.urlencode({"key": key, **params})
        queries_made += 1
        state["legiscan_usage"][today_utc] = used_today + queries_made
        return _http_json("https://api.legiscan.com/?" + qs, timeout=30)

    # Phase 1: national category searches
    for cat_key, query in LEGISCAN_QUERIES:
        if queries_made >= remaining:
            break
        qkey = "%s:%s" % (yr, cat_key)
        if not ignore_cooldown and (now_ts - float(last_search.get(qkey, 0))) < 3600:
            continue
        page = 1
        while page <= max_pages and queries_made < remaining:
            try:
                data = call_legiscan({"op": "getSearch", "state": "ALL", "query": query, "year": yr, "page": page})
                search_calls += 1
            except Exception as e:  # noqa: BLE001
                log.append("legiscan search %s p%d failed: %s" % (cat_key, page, e))
                break
            if not data or data.get("status") != "OK":
                break
            sr = data.get("searchresult", {})
            summary = sr.get("summary") or {}
            page_total = int(summary.get("page_total") or 1)
            items = [v for k, v in sr.items() if k != "summary" and isinstance(v, dict)]
            if not items:
                break
            min_rel = 100
            for item in items:
                rel = int(item.get("relevance") or 0)
                if rel < min_rel:
                    min_rel = rel
                bid = str(item.get("bill_id") or "")
                chash = item.get("change_hash") or ""
                if not bid:
                    continue
                st_abbr = (item.get("state") or "").upper()
                jur = ABBR_TO_STATE.get(st_abbr, st_abbr)
                bnum = item.get("bill_number") or ""
                title = (item.get("title") or "").strip()

                # Already on tracker? Cache hash and skip getBill.
                if (jur, norm_number(bnum)) in existing_keys:
                    cache[bid] = {"change_hash": chash, "state": st_abbr, "bill_number": bnum, "status": "existing", "checked_at": today_utc}
                    cache_hits += 1
                    continue

                # Unchanged since last check? Skip getBill.
                prev = cache.get(bid)
                if prev and prev.get("change_hash") == chash:
                    cache_hits += 1
                    continue

                # Pre-filter on title before spending a getBill query.
                cls = monitor.classify(title, kw)
                if not cls or cls.get("needs_review") or generic_only(title):
                    cache[bid] = {"change_hash": chash, "state": st_abbr, "bill_number": bnum, "status": "filtered", "checked_at": today_utc}
                    continue

                if bid not in candidates_to_fetch:
                    candidates_to_fetch[bid] = item

            if page >= page_total or min_rel < 50:
                break
            page += 1
        last_search[qkey] = now_ts

    # Phase 2: fetch full bill details ONLY for new/changed matching candidates within remaining budget.
    # Sort newest last_action_date first so the freshest bills are prioritized if budget is tight.
    ordered = sorted(
        candidates_to_fetch.items(),
        key=lambda kv: (kv[1].get("last_action_date") or "", int(kv[1].get("relevance") or 0)),
        reverse=True,
    )
    deferred = 0
    for bid, hit in ordered:
        if queries_made >= remaining:
            deferred += 1
            continue
        try:
            bdata = call_legiscan({"op": "getBill", "id": bid})
            bill_calls += 1
        except Exception as e:  # noqa: BLE001
            log.append("legiscan getBill %s failed: %s" % (bid, e))
            continue
        if not bdata or bdata.get("status") != "OK":
            continue
        b = bdata.get("bill") or {}
        chash = b.get("change_hash") or hit.get("change_hash") or ""
        st_abbr = (b.get("state") or hit.get("state") or "").upper()
        jur = ABBR_TO_STATE.get(st_abbr, st_abbr)
        bnum = b.get("bill_number") or hit.get("bill_number") or ""
        title = (b.get("title") or hit.get("title") or "").strip()
        desc = (b.get("description") or "").strip()
        last_date = hit.get("last_action_date") or ""
        last_act = hit.get("last_action") or ""
        hist = b.get("history") or []
        if hist and isinstance(hist[-1], dict):
            last_date = hist[-1].get("date") or last_date
            last_act = hist[-1].get("action") or last_act

        if not _legiscan_session_active(b.get("session"), last_date):
            cache[bid] = {"change_hash": chash, "state": st_abbr, "bill_number": bnum, "status": "inactive_session", "checked_at": today_utc}
            continue

        # Re-check full title + description against exclude/review rules so puppy mill / livestock
        # bills whose title was vague still get excluded.
        full_text = (title + " " + desc).strip()
        cls = monitor.classify(full_text, kw)
        if not cls or cls.get("needs_review") or generic_only(full_text):
            cache[bid] = {"change_hash": chash, "state": st_abbr, "bill_number": bnum, "status": "excluded_desc", "checked_at": today_utc}
            continue

        official_url = (b.get("state_link") or "").strip() or (b.get("url") or hit.get("url") or "").strip()
        filed = _legiscan_filed_date(b)
        sponsor = _legiscan_primary_sponsor(b)
        companions = _legiscan_companions(b)
        session_info = b.get("session") or {}
        session_title = session_info.get("session_title") or ""

        cache[bid] = {"change_hash": chash, "state": st_abbr, "bill_number": bnum, "status": "matched", "checked_at": today_utc}
        out.append({
            "key": "%s %s" % (jur, bnum),
            "jurisdiction": jur,
            "number": bnum,
            "title": title,
            "description": desc if desc and desc.lower() != title.lower() else "",
            "match_text": desc,
            "status": ("%s %s" % (last_date, last_act)).strip(),
            "last_action_date": last_date,
            "last_action": last_act,
            "filed": filed,
            "sponsor": sponsor,
            "url": official_url,
            "source": "legiscan",
            "session": session_title,
            "sast_companions": companions,
            "prefile_session": bool(session_info.get("prefile")),
        })

    save_state(spath, state)
    log.append(
        "legiscan: %d matching bills (queries: %d search + %d getBill = %d this run; %d/%d today UTC; %d cache hits; %d deferred)"
        % (len(out), search_calls, bill_calls, queries_made, used_today + queries_made, daily_cap, cache_hits, deferred)
    )
    return out


def src_openstates(log, existing_keys=None, private_dir=None, daily_budget=None, run_budget=None,
                   max_pages=2):
    key = os.environ.get("OPENSTATES_API_KEY", "").strip()
    if not key:
        log.append("openstates: skipped (no OPENSTATES_API_KEY)")
        return []

    existing_keys = existing_keys or set()
    kw = monitor.load_keywords()
    spath = state_file_path(private_dir)
    state = load_state(spath)
    today_utc = utc_today()

    daily_cap = int(daily_budget or os.environ.get("OPENSTATES_DAILY_BUDGET") or 160)
    run_cap = int(run_budget or os.environ.get("OPENSTATES_RUN_BUDGET") or 80)
    used_today = int(state["openstates_usage"].get(today_utc, 0))
    remaining = max(0, min(daily_cap - used_today, run_cap))
    if remaining <= 0:
        log.append("openstates: daily/run budget reached (%d/%d used today UTC)" % (used_today, daily_cap))
        return []

    queries_made = 0
    rate_limited = 0
    seen_ids = set()
    out = []
    last_req_ts = 0.0

    def call_openstates(params_list):
        nonlocal queries_made, rate_limited, last_req_ts
        if queries_made >= remaining:
            return None
        # Honor <= 10 req/min with 6.5s spacing between calls.
        elapsed = time.time() - last_req_ts
        if last_req_ts > 0 and elapsed < 6.5:
            time.sleep(6.5 - elapsed)
        url = "https://v3.openstates.org/bills?" + urllib.parse.urlencode(params_list)
        for attempt in range(2):
            last_req_ts = time.time()
            try:
                queries_made += 1
                state["openstates_usage"][today_utc] = used_today + queries_made
                return _http_json(url, headers={"X-API-KEY": key}, timeout=30)
            except urllib.error.HTTPError as e:
                if e.code == 429:
                    rate_limited += 1
                    if attempt == 0:
                        retry_after = int(e.headers.get("Retry-After") or 65)
                        time.sleep(min(max(retry_after, 15), 90))
                        continue
                    log.append("openstates: HTTP 429 rate-limited; stopping cleanly")
                    return "RATE_LIMITED"
                raise
        return None

    stop_all = False
    for q in OPENSTATES_QUERIES:
        if stop_all or queries_made >= remaining:
            break
        page = 1
        while page <= max_pages and queries_made < remaining:
            params = [
                ("q", q),
                ("sort", "updated_desc"),
                ("per_page", "20"),
                ("page", str(page)),
                ("created_since", "2026-01-01"),
                ("include", "sponsorships"),
                ("include", "sources"),
                ("include", "abstracts"),
            ]
            try:
                data = call_openstates(params)
            except Exception as e:  # noqa: BLE001
                log.append("openstates query '%s' p%d failed: %s" % (q, page, e))
                break
            if data == "RATE_LIMITED":
                stop_all = True
                break
            if not data:
                break
            results = data.get("results") or []
            if not results:
                break
            for b in results:
                bid = b.get("id")
                if not bid or bid in seen_ids:
                    continue
                seen_ids.add(bid)
                jur = ((b.get("jurisdiction") or {}).get("name") or "").strip()
                if jur.lower() in ("united states", "us", "u.s."):
                    jur = "Federal"
                bnum = (b.get("identifier") or "").strip()
                if (jur, norm_number(bnum)) in existing_keys:
                    continue
                title = (b.get("title") or "").strip()
                abstracts = [a.get("abstract", "").strip() for a in (b.get("abstracts") or []) if isinstance(a, dict) and a.get("abstract")]
                desc = abstracts[0] if abstracts else ""
                # Require keyword match in title or abstract (never accept blind full-text hits).
                check_text = (title + " " + desc).strip()
                cls = monitor.classify(check_text, kw)
                if not cls or cls.get("needs_review") or generic_only(check_text):
                    continue

                sources = [s.get("url", "").strip() for s in (b.get("sources") or []) if isinstance(s, dict) and s.get("url")]
                official_url = sources[0] if sources else (b.get("openstates_url") or "").strip()
                sp = [s.get("name") for s in (b.get("sponsorships") or []) if isinstance(s, dict) and s.get("primary") and s.get("name")]
                filed = (b.get("first_action_date") or b.get("created_at") or "")[:10]
                last_date = (b.get("latest_action_date") or "")[:10]
                if (last_date or filed) < "2026-01-01":
                    continue
                last_act = (b.get("latest_action_description") or "").strip()
                out.append({
                    "key": "%s %s" % (jur, bnum),
                    "jurisdiction": jur,
                    "number": bnum,
                    "title": title,
                    "description": desc if desc and desc.lower() != title.lower() else "",
                    "match_text": desc,
                    "status": ("%s %s" % (last_date, last_act)).strip(),
                    "last_action_date": last_date,
                    "last_action": last_act,
                    "filed": filed,
                    "sponsor": ", ".join(sp[:3]),
                    "url": official_url,
                    "source": "openstates",
                    "session": str(b.get("session") or ""),
                })
            pg = data.get("pagination") or {}
            if page >= int(pg.get("max_page") or 1):
                break
            page += 1

    save_state(spath, state)
    log.append(
        "openstates: %d matching bills (queries: %d this run; %d/%d today UTC; 429s: %d)"
        % (len(out), queries_made, used_today + queries_made, daily_cap, rate_limited)
    )
    return out
