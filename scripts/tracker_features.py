#!/usr/bin/env python3
"""Deterministic, free analytics & enrichment helpers for the National Companion Animal Bill Action Tracker.

Zero AI / LLM calls, zero paid APIs. Reuses existing LegiScan, Open States, GDELT,
Google News RSS, and static 2027 deadline/governor reference data.
"""
import datetime
import json
import os
import re
import time
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
GOV_WINDOWS_FILE = os.path.join(HERE, "governor_windows.json")

# Historical multi-session state bill enactment rates (% of introduced bills enacted).
# Static reference compiled from Quorum / MultiState / LegiScan public legislative statistics.
STATE_PASSAGE_RATES = {
    "Alabama": 24, "Alaska": 15, "Arizona": 26, "Arkansas": 56, "California": 35,
    "Colorado": 48, "Connecticut": 14, "Delaware": 38, "Florida": 12, "Georgia": 25,
    "Hawaii": 10, "Idaho": 45, "Illinois": 11, "Indiana": 23, "Iowa": 18,
    "Kansas": 19, "Kentucky": 19, "Louisiana": 38, "Maine": 28, "Maryland": 27,
    "Massachusetts": 5, "Michigan": 14, "Minnesota": 8, "Mississippi": 14, "Missouri": 7,
    "Montana": 42, "Nebraska": 25, "Nevada": 45, "New Hampshire": 27, "New Jersey": 7,
    "New Mexico": 19, "New York": 6, "North Carolina": 17, "North Dakota": 52, "Ohio": 12,
    "Oklahoma": 15, "Oregon": 28, "Pennsylvania": 9, "Rhode Island": 18, "South Carolina": 13,
    "South Dakota": 48, "Tennessee": 24, "Texas": 15, "Utah": 53, "Vermont": 18,
    "Virginia": 36, "Washington": 22, "West Virginia": 14, "Wisconsin": 16, "Wyoming": 44,
    "District of Columbia": 20, "Federal": 3,
}

STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "have",
    "in", "into", "is", "it", "its", "of", "on", "or", "shall", "that", "the",
    "their", "this", "to", "under", "with", "relating", "act", "bill", "state",
    "section", "code", "chapter", "law", "laws", "certain", "purposes", "provide",
    "provides", "providing", "amends", "amend", "establishes", "concerning",
}


def _parse_iso(s):
    m = re.search(r"(\d{4}-\d{2}-\d{2})", str(s or ""))
    if not m:
        return None
    try:
        return datetime.date.fromisoformat(m.group(1))
    except ValueError:
        return None


def _load_gov_windows():
    if os.path.exists(GOV_WINDOWS_FILE):
        try:
            return (json.load(open(GOV_WINDOWS_FILE, encoding="utf-8")).get("states") or {})
        except Exception:
            pass
    return {}


def compute_bill_deadlines(bill, deadlines_data, today):
    """Return upcoming 2027 deadlines for a bill's state with days_left and 14-day warning flag."""
    jur = bill.get("jurisdiction") or ""
    info = ((deadlines_data or {}).get("states") or {}).get(jur)
    if not isinstance(info, dict):
        return []
    chamber = (bill.get("chamber") or "").lower()
    checks = []
    if chamber != "senate" and info.get("house_intro_deadline"):
        checks.append(("House intro deadline", info["house_intro_deadline"], "intro"))
    if chamber != "house" and info.get("senate_intro_deadline"):
        checks.append(("Senate intro deadline", info["senate_intro_deadline"], "intro"))
    if info.get("crossover_deadline"):
        checks.append(("Crossover / funnel deadline", info["crossover_deadline"], "crossover"))
    if info.get("end_date"):
        checks.append(("Sine die / adjournment", info["end_date"], "adjourn"))

    out = []
    for label, dstr, kind in checks:
        d = _parse_iso(dstr)
        if not d:
            continue
        days_left = (d - today).days
        if days_left < -1:
            continue
        out.append({
            "label": label,
            "date": d.isoformat(),
            "kind": kind,
            "days_left": days_left,
            "warn_14d": 0 <= days_left <= 14,
        })
    out.sort(key=lambda x: x["days_left"])
    return out


def compute_passage_odds(bill, ec, deadlines_data, today):
    """Transparent deterministic heuristic likelihood score (0-100, low/medium/high).

    Neutral likelihood indicator only—never a policy stance recommendation.
    """
    factors = []
    stage = (bill.get("stage") or "").strip().lower()
    status_txt = ((bill.get("status") or "") + " " + (ec.get("last_action") or bill.get("last_action") or "")).lower()

    # 1. Stage reached baseline
    if re.search(r"\b(enacted|signed by governor|approved by governor|became law|chaptered|public law)\b", status_txt):
        return {"score": 98, "tier": "high", "factors": ["Enacted / signed into law"]}
    if re.search(r"\b(vetoed|failed|died|indefinitely postponed|tabled|withdrawn|killed)\b", status_txt):
        return {"score": 5, "tier": "low", "factors": ["Status indicates failed, vetoed, or dead"]}

    if re.search(r"\b(sent to governor|delivered to governor|presented to governor|enrolled|awaiting governor)\b", status_txt) or ec.get("status_code") == 3:
        score = 78
        factors.append("Reached governor's desk / enrolled (+78 base)")
    elif "passed" in stage or re.search(r"\bpassed (house|senate|assembly|chamber)\b", status_txt):
        score = 54
        factors.append("Passed one chamber (+54 base)")
    elif "floor" in stage:
        score = 44
        factors.append("Reached floor calendar (+44 base)")
    elif "subcommittee" in stage:
        score = 22
        factors.append("In subcommittee (+22 base)")
    elif "committee" in stage:
        score = 20
        factors.append("Referred to committee (+20 base)")
    else:
        score = 12
        factors.append("Pre-filed / introduced (+12 base)")

    # 2. Sponsor count & bipartisanship
    sponsors = ec.get("sponsors") or []
    n_sp = len(sponsors)
    if n_sp >= 10:
        score += 14
        factors.append("%d sponsors (+14)" % n_sp)
    elif n_sp >= 5:
        score += 9
        factors.append("%d sponsors (+9)" % n_sp)
    elif n_sp >= 2:
        score += 5
        factors.append("%d sponsors (+5)" % n_sp)
    elif n_sp == 1:
        factors.append("1 sponsor (+0)")

    parties = {(s.get("party") or "").strip().upper()[:1] for s in sponsors if s.get("party")}
    if "D" in parties and "R" in parties:
        score += 12
        factors.append("Bipartisan sponsors (+12)")

    # 3. Committee hearings & roll-call votes
    hearings = ec.get("hearings") or []
    votes = ec.get("votes") or []
    if hearings:
        score += 6
        factors.append("%d hearing(s) scheduled (+6)" % len(hearings))
    passed_votes = [v for v in votes if v.get("passed")]
    if passed_votes:
        score += 12
        factors.append("%d passed roll-call vote(s) (+12)" % len(passed_votes))

    # 4. Days left in session
    dls = compute_bill_deadlines(bill, deadlines_data, today)
    sine_die = next((x for x in dls if x["kind"] == "adjourn"), None)
    if sine_die:
        if sine_die["days_left"] >= 60:
            score += 4
            factors.append("%d days until sine die (+4)" % sine_die["days_left"])
        elif sine_die["days_left"] <= 14 and score < 45:
            score -= 12
            factors.append("Only %d days until sine die (-12)" % sine_die["days_left"])

    # 5. State historical enactment rate baseline
    jur = bill.get("jurisdiction") or ""
    rate = STATE_PASSAGE_RATES.get(jur, 22)
    adj = int(round((rate - 22) * 0.22))
    adj = max(-6, min(10, adj))
    if adj != 0:
        score += adj
        factors.append("%s historical passage rate ~%d%% (%+d)" % (jur, rate, adj))
    else:
        factors.append("%s historical passage rate ~%d%% (+0)" % (jur, rate))

    score = max(2, min(95, score))
    tier = "high" if score >= 62 else ("medium" if score >= 35 else "low")
    return {"score": score, "tier": tier, "factors": factors}


def _shingles(text, k=3):
    words = [w for w in re.findall(r"[a-z0-9]+", (text or "").lower()) if len(w) > 1 and w not in STOPWORDS]
    if len(words) < k:
        return set(words)
    return {" ".join(words[i:i + k]) for i in range(len(words) - k + 1)}


def compute_model_bill_matches(bills, enrich_cache, doc_cache):
    """Compare full text (for Priority/Watch with cached doc text) and title+summary shingles across bills."""
    sigs = {}
    companion_sets = {}
    for b in bills:
        bid = b["id"]
        # Track companion bill numbers in same state so we don't flag companion as "model bill"
        cset = {b.get("number") or ""}
        for cb in (b.get("companion_bills") or []):
            if isinstance(cb, str):
                cset.add(cb)
            elif isinstance(cb, dict) and cb.get("number"):
                cset.add(cb["number"])
        companion_sets[bid] = {re.sub(r"\s+", "", x).lower() for x in cset if x}

        ec = enrich_cache.get(bid) or {}
        texts = ec.get("texts") or []
        full_txt = ""
        if texts:
            latest_did = texts[-1].get("doc_id")
            if latest_did:
                full_txt = doc_cache.get("doc:%s" % latest_did) or ""
        if full_txt and len(full_txt) > 300:
            sigs[bid] = ("full_text", _shingles(full_txt[:15000], k=4), _shingles((b.get("title") or "") + " " + (b.get("summary") or ""), k=2))
        else:
            t_txt = (b.get("title") or "") + " " + (b.get("summary") or "")
            sigs[bid] = ("title_desc", _shingles(t_txt, k=2), set(re.findall(r"[a-z]{4,}", t_txt.lower())) - STOPWORDS)

    out = {}
    for i, a in enumerate(bills):
        aid = a["id"]
        ma, s1a, s2a = sigs[aid]
        if not s1a and not s2a:
            continue
        matches = []
        for j, b in enumerate(bills):
            if i == j:
                continue
            bid = b["id"]
            # Skip same-state companion bills
            if a.get("jurisdiction") == b.get("jurisdiction"):
                if re.sub(r"\s+", "", b.get("number") or "").lower() in companion_sets[aid]:
                    continue
            mb, s1b, s2b = sigs[bid]
            method = "full_text" if (ma == "full_text" and mb == "full_text") else "title_desc"
            if method == "full_text":
                inter = len(s1a & s1b)
                union = len(s1a | s1b) or 1
                score = inter / float(union)
                thresh = 0.12
            else:
                # Compare 2-shingles + distinctive unigrams
                sa = s2a if ma == "full_text" else s1a
                sb = s2b if mb == "full_text" else s1b
                if not sa or not sb:
                    continue
                inter = len(sa & sb)
                union = len(sa | sb) or 1
                j_shingle = inter / float(union)
                # Unigram boost for short titles
                ua = set(re.findall(r"[a-z]{4,}", ((a.get("title") or "") + " " + (a.get("summary") or "")).lower())) - STOPWORDS
                ub = set(re.findall(r"[a-z]{4,}", ((b.get("title") or "") + " " + (b.get("summary") or "")).lower())) - STOPWORDS
                j_uni = len(ua & ub) / float(len(ua | ub) or 1)
                score = 0.65 * j_shingle + 0.35 * j_uni
                thresh = 0.24
            if score >= thresh:
                matches.append({
                    "id": bid,
                    "jurisdiction": b.get("jurisdiction") or "",
                    "number": b.get("number") or "",
                    "title": (b.get("title") or "")[:120],
                    "issue": b.get("issue") or "",
                    "pct": min(99, int(round(score * 100))),
                    "score": round(score, 3),
                    "method": method,
                })
        matches.sort(key=lambda x: (-x["pct"], x["jurisdiction"], x["number"]))
        if matches:
            out[aid] = matches[:4]
    return out


def match_news_to_bills_v2(bills, enrich_bills, private_dir):
    """Link clustered news items to bills via state + bill number patterns and distinctive title phrases."""
    npath = os.path.join(private_dir, "news.json")
    if not os.path.exists(npath):
        return {}
    try:
        items = (json.load(open(npath, encoding="utf-8")).get("items") or [])
    except Exception:
        return {}

    # Use cluster leads so duplicate news items aren't listed twice per bill
    leads = [it for it in items if it.get("is_cluster_lead") is not False]
    prepared = []
    for it in leads:
        also_titles = " ".join((o.get("title") or "") for o in (it.get("also_covered_by") or []))
        blob = " ".join([it.get("title") or "", it.get("summary") or "", it.get("source") or "", also_titles]).lower()
        prepared.append((it, blob))

    out = {}
    for b in bills:
        bid = b["id"]
        jur = (b.get("jurisdiction") or "").lower()
        num = (b.get("number") or "").strip()
        m_num = re.match(r"^([A-Za-z\.]+)\s*(\d+)$", num)
        num_patterns = []
        if m_num:
            pref = re.sub(r"\.", "", m_num.group(1)).lower()
            digits = m_num.group(2)
            # Build patterns like "hb 123", "hb123", "house bill 123", "s. 5918", "sb 123"
            num_patterns.append(r"\b" + re.escape(pref) + r"\.?\s*" + digits + r"\b")
            if pref in ("hb", "hr", "h"):
                num_patterns.append(r"\bhouse\s+bill\s+" + digits + r"\b")
            elif pref in ("sb", "s"):
                num_patterns.append(r"\bsenate\s+bill\s+" + digits + r"\b")
            elif pref in ("ab", "a"):
                num_patterns.append(r"\bassembly\s+bill\s+" + digits + r"\b")
        num_re = re.compile("|".join(num_patterns), re.I) if num_patterns else None

        # Distinctive title bigrams for phrase matching
        title_words = [w for w in re.findall(r"[a-z]{4,}", (b.get("title") or "").lower()) if w not in STOPWORDS]
        distinctive_phrases = ["%s %s" % (title_words[k], title_words[k + 1]) for k in range(len(title_words) - 1)][:6]

        ec = enrich_bills.get(bid) or {}
        last_names = []
        for sp in (ec.get("sponsors") or [])[:5]:
            parts = (sp.get("name") or "").split()
            if parts and len(parts[-1]) >= 4:
                last_names.append(parts[-1].lower())

        matched = []
        for it, blob in prepared:
            state_hit = bool(jur and jur != "federal" and re.search(r"\b" + re.escape(jur) + r"\b", blob))
            fed_hit = bool(jur == "federal" and re.search(r"\b(congress|u\.s\. senate|federal|house of representatives)\b", blob))
            if not (state_hit or fed_hit):
                continue
            reason = ""
            if num_re and num_re.search(blob):
                reason = "Mentions %s %s" % (b.get("jurisdiction"), num)
            else:
                phrase_hits = [p for p in distinctive_phrases if p in blob]
                if len(phrase_hits) >= 2:
                    reason = "Title phrase match"
                elif last_names:
                    for ln in last_names:
                        if re.search(r"\b" + re.escape(ln) + r"\b", blob):
                            reason = "Sponsor & state"
                            break
            if reason:
                matched.append({
                    "id": it.get("id") or "",
                    "title": (it.get("title") or "")[:140],
                    "source": it.get("source") or "",
                    "publishedDate": it.get("publishedDate") or "",
                    "url": it.get("url") or "",
                    "reason": reason,
                    "also_covered_by": [
                        {"source": o.get("source") or "", "url": o.get("url") or ""}
                        for o in (it.get("also_covered_by") or [])[:3]
                    ],
                })
        if matched:
            matched.sort(key=lambda x: x.get("publishedDate") or "", reverse=True)
            out[bid] = matched[:5]
    return out


def compute_stale_and_governor(bill, ec, triage, today):
    """Compute days_since_action, is_stale_priority (30+d), and governor_desk watch info."""
    act_date = _parse_iso(ec.get("last_action_date") or bill.get("last_action_date_iso") or bill.get("filed_date"))
    days_since = (today - act_date).days if (act_date and act_date <= today) else 0
    is_stale = (triage == "priority" and days_since >= 30)

    # Governor desk detection
    status_txt = ((bill.get("status") or "") + " " + (ec.get("last_action") or bill.get("last_action") or "")).lower()
    is_final = bool(re.search(r"\b(enacted|signed by governor|approved by governor|vetoed|became law|chaptered|public law)\b", status_txt))
    on_desk = (not is_final) and (
        ec.get("status_code") == 3
        or bool(re.search(r"\b(sent to governor|delivered to governor|presented to governor|to the governor|awaiting governor|enrolled|presented to president)\b", status_txt))
    )
    gov_desk = None
    if on_desk:
        wins = _load_gov_windows()
        jur = bill.get("jurisdiction") or ""
        w = wins.get(jur) or {"in_session_days": 10, "after_adjourn_days": 20, "pocket_veto": False, "notes": ""}
        win_days = int(w.get("in_session_days") or 10)
        sent = act_date or today
        deadline = sent + datetime.timedelta(days=win_days)
        gov_desk = {
            "sent_date": sent.isoformat(),
            "deadline_date": deadline.isoformat(),
            "days_left": (deadline - today).days,
            "window_days": win_days,
            "pocket_veto": bool(w.get("pocket_veto")),
            "notes": w.get("notes") or "",
        }
    return days_since, is_stale, gov_desk


def enrich_openstates_contacts(bills, enrich_cache, matched_committees, triage_map, state, log, api_sweep_mod, daily_budget=220, run_budget=15):
    """Fetch public official email, phone, and office for Priority bill sponsors & committee chairs from Open States."""
    key = os.environ.get("OPENSTATES_API_KEY", "").strip()
    contacts = state.setdefault("people_contacts", {})
    if not key:
        return contacts

    today_utc = api_sweep_mod.utc_today()
    used = int(state.setdefault("openstates_usage", {}).get(today_utc, 0))
    remaining = max(0, min(daily_budget - used, run_budget))
    if remaining <= 0:
        return contacts

    # Collect Priority bill jurisdictions + sponsor/chair names needing contact lookup
    by_state = {}
    now_ts = time.time()
    ttl = 30 * 86400
    for b in bills:
        if triage_map.get(b["id"], "inbox") != "priority":
            continue
        jur = b.get("jurisdiction") or ""
        if not jur or jur == "Federal":
            continue
        ec = enrich_cache.get(b["id"]) or {}
        for sp in (ec.get("sponsors") or [])[:4]:
            nm = (sp.get("name") or "").strip()
            ck = "%s::%s" % (jur.lower(), nm.lower())
            if nm and (ck not in contacts or (now_ts - float(contacts[ck].get("fetched_at") or 0)) > ttl):
                by_state.setdefault(jur, set()).add(nm)

    calls = 0
    for jur, names in by_state.items():
        if calls >= remaining:
            break
        # One paginated Open States /people?jurisdiction=... call can populate many legislators at once!
        for nm in sorted(names)[:3]:
            if calls >= remaining:
                break
            last = nm.split()[-1] if nm.split() else nm
            try:
                qs = urllib.parse.urlencode({"jurisdiction": jur, "name": last, "per_page": 10})
                req = urllib.request.Request(
                    "https://v3.openstates.org/people?" + qs,
                    headers={"X-API-KEY": key, "User-Agent": "companion-animal-bills-tracker/1.0"},
                )
                with urllib.request.urlopen(req, timeout=20) as r:
                    res = json.loads(r.read().decode("utf-8", "ignore"))
                calls += 1
                state["openstates_usage"][today_utc] = int(state["openstates_usage"].get(today_utc, 0)) + 1
                for person in (res.get("results") or []):
                    pname = (person.get("name") or "").strip()
                    if not pname:
                        continue
                    offices = person.get("offices") or []
                    phone = ""
                    office_addr = ""
                    for o in offices:
                        if not phone and o.get("voice"):
                            phone = o["voice"].strip()
                        if not office_addr and o.get("address"):
                            office_addr = re.sub(r"\s+", " ", o["address"]).strip()
                    ck = "%s::%s" % (jur.lower(), pname.lower())
                    contacts[ck] = {
                        "name": pname,
                        "email": (person.get("email") or "").strip(),
                        "phone": phone,
                        "office": office_addr,
                        "url": (person.get("openstates_url") or "").strip(),
                        "fetched_at": now_ts,
                    }
                time.sleep(0.35)
            except Exception as e:
                log.append("campaign/contacts %s %s failed: %s" % (jur, last, type(e).__name__))
    if calls:
        log.append("campaign/contacts: %d Open States people lookup(s), %d cached contacts" % (calls, len(contacts)))
    return contacts


def build_committee_heatmap(bills, campaign_bills, matched_committees, triage_map):
    """Count tracked bills by committee per state with chair names from Open States."""
    grid = {}
    for b in bills:
        bid = b["id"]
        tr = triage_map.get(bid, "inbox")
        if tr == "donttrack":
            continue
        bc = campaign_bills.get(bid) or {}
        comm = bc.get("committee")
        if not comm or not comm.get("name"):
            continue
        jur = b.get("jurisdiction") or ""
        cname = comm["name"].strip()
        key = "%s::%s" % (jur, cname)
        if key not in grid:
            roster = matched_committees.get(bc.get("committee_key") or "") or {}
            chair = ""
            for m in (roster.get("members") or []):
                if m.get("is_chair") or "chair" in (m.get("role") or "").lower():
                    chair = m.get("name") or ""
                    if m.get("party"):
                        chair += " (%s)" % m["party"]
                    break
            grid[key] = {
                "state": jur,
                "committee": cname,
                "chamber": comm.get("chamber") or "",
                "chair": chair,
                "total": 0,
                "priority": 0,
                "watch": 0,
                "bill_ids": [],
            }
        rec = grid[key]
        rec["total"] += 1
        if tr == "priority":
            rec["priority"] += 1
        elif tr == "watch":
            rec["watch"] += 1
        rec["bill_ids"].append(bid)
    rows = sorted(grid.values(), key=lambda x: (-x["priority"], -x["total"], x["state"], x["committee"]))
    return rows


def build_state_scorecard(bills, campaign_bills, triage_map):
    """Per-state counts of bills introduced, active, passed, and failed/dead this session, by topic."""
    by_state = {}
    for b in bills:
        bid = b["id"]
        if triage_map.get(bid, "inbox") == "donttrack":
            continue
        jur = b.get("jurisdiction") or ""
        issue = b.get("issue") or "Misc"
        bc = campaign_bills.get(bid) or {}
        st_txt = ((b.get("status") or "") + " " + (bc.get("last_action") or b.get("last_action") or "")).lower()
        if re.search(r"\b(enacted|signed by governor|approved by governor|became law|chaptered|public law)\b", st_txt):
            bucket = "passed"
        elif re.search(r"\b(vetoed|failed|died|indefinitely postponed|tabled|withdrawn|killed)\b", st_txt):
            bucket = "failed"
        else:
            bucket = "active"
        if jur not in by_state:
            by_state[jur] = {"state": jur, "introduced": 0, "active": 0, "passed": 0, "failed": 0, "by_topic": {}}
        s = by_state[jur]
        s["introduced"] += 1
        s[bucket] += 1
        t = s["by_topic"].setdefault(issue, {"introduced": 0, "active": 0, "passed": 0, "failed": 0})
        t["introduced"] += 1
        t[bucket] += 1
    return sorted(by_state.values(), key=lambda x: (-x["introduced"], x["state"]))


def sync_priority_hearings_to_sheet(bills, campaign_bills, triage_map, cfg, log):
    """Push upcoming Priority bill hearings to the Sheet's Priority Hearings tab for the daily hearing-eve email trigger."""
    url = (cfg.get("syncWebhookUrl") or "").strip()
    token = (cfg.get("syncToken") or "").strip()
    if not url:
        return
    today = datetime.date.today().isoformat()
    rows = []
    for b in bills:
        bid = b["id"]
        if triage_map.get(bid, "inbox") != "priority":
            continue
        bc = campaign_bills.get(bid) or {}
        for h in (bc.get("hearings") or []):
            d = (h.get("date") or "")[:10]
            if not d or d < today:
                continue
            rows.append({
                "date": d,
                "time": h.get("time") or "",
                "state": b.get("jurisdiction") or "",
                "number": b.get("number") or "",
                "title": (b.get("title") or "")[:140],
                "committee": h.get("committee") or "",
                "location": h.get("location") or "",
                "url": b.get("official_url") or "",
                "billId": bid,
                "testimonyRule": get_testimony_rule(b.get("jurisdiction") or "").get("rule") or "",
                "testimonyPortal": get_testimony_rule(b.get("jurisdiction") or "").get("portal_url") or "",
            })
    if not rows:
        return
    try:
        payload = json.dumps({"op": "sync_hearings", "token": token, "hearings": rows}).encode("utf-8")
        req = urllib.request.Request(url, data=payload, method="POST",
                                     headers={"Content-Type": "text/plain;charset=utf-8", "User-Agent": "companion-animal-bills-tracker/1.0"})
        urllib.request.urlopen(req, timeout=20).read()
        log.append("campaign/hearings-sync: pushed %d upcoming Priority hearing(s)" % len(rows))
    except Exception:
        pass


RED_FLAG_FILE = os.path.join(HERE, "red_flag_rules.json")
TESTIMONY_FILE = os.path.join(HERE, "testimony_rules.json")
EFFECTIVE_FILE = os.path.join(HERE, "effective_dates.json")


def _load_json_safe(path):
    try:
        return json.load(open(path, encoding="utf-8"))
    except Exception:
        return {}


def scan_red_flags(bill, doc_cache, ec):
    """Deterministic red-flag passage scanner (shelter mandates & breeder/preemption). Flags only, never stances."""
    rules = _load_json_safe(RED_FLAG_FILE)
    groups = rules.get("groups") or []
    texts = (ec or {}).get("texts") or []
    full_txt = ""
    if texts and texts[-1].get("doc_id"):
        full_txt = doc_cache.get("doc:%s" % texts[-1]["doc_id"]) or ""
    haystack = "\n".join([bill.get("title") or "", bill.get("summary") or "", full_txt[:25000]])
    hits = []
    for g in groups:
        gid = g.get("id") or ""
        glabel = g.get("label") or gid
        for pat in (g.get("patterns") or []):
            try:
                m = re.search(pat, haystack, re.I)
            except re.error:
                continue
            if m:
                start = max(0, m.start() - 60)
                end = min(len(haystack), m.end() + 90)
                snippet = re.sub(r"\s+", " ", haystack[start:end]).strip()
                hits.append({"group": gid, "label": glabel, "snippet": snippet[:200]})
                break  # one clear hit per group per bill
    return hits


def compute_progress_stage(bill, ec):
    """Return deterministic 6-stage track: filed -> committee -> floor -> second_chamber -> governor -> enacted | dead."""
    st_code = (ec or {}).get("status_code")
    stage = (bill.get("stage") or "").lower()
    txt = ((bill.get("status") or "") + " " + ((ec or {}).get("last_action") or bill.get("last_action") or "")).lower()
    if re.search(r"\b(vetoed|failed|died|indefinitely postponed|tabled|withdrawn|killed)\b", txt) or st_code in (5, 6):
        return {"step": -1, "key": "dead", "label": "Failed / Dead"}
    if re.search(r"\b(enacted|signed by governor|approved by governor|became law|chaptered|public law)\b", txt) or st_code == 4:
        return {"step": 5, "key": "enacted", "label": "Enacted"}
    if re.search(r"\b(sent to governor|delivered to governor|presented to governor|enrolled|awaiting governor|presented to president)\b", txt) or st_code == 3:
        return {"step": 4, "key": "governor", "label": "Governor"}
    if "passed" in stage or re.search(r"\b(engrossed|passed house|passed senate|passed assembly|referred to (senate|house) after passing)\b", txt) or st_code == 2:
        return {"step": 3, "key": "second_chamber", "label": "2nd Chamber"}
    if "floor" in stage or re.search(r"\b(floor|second reading|third reading|placed on calendar)\b", txt):
        return {"step": 2, "key": "floor", "label": "Floor"}
    if "committee" in stage or "subcommittee" in stage or re.search(r"\b(referred to|committee|subcommittee)\b", txt):
        return {"step": 1, "key": "committee", "label": "Committee"}
    return {"step": 0, "key": "filed", "label": "Filed"}


def get_testimony_rule(state_name):
    data = _load_json_safe(TESTIMONY_FILE)
    return (data.get("states") or {}).get(state_name) or data.get("default") or {"hours_before": 24, "rule": "", "portal_url": ""}


def build_search_excerpt(bill, ec, doc_cache):
    texts = (ec or {}).get("texts") or []
    if texts and texts[-1].get("doc_id"):
        raw = doc_cache.get("doc:%s" % texts[-1]["doc_id"]) or ""
        if raw:
            return re.sub(r"\s+", " ", raw[:1400]).strip()
    return ""


def build_enacted_laws(bills, campaign_bills):
    """Collect enacted bills with explicit or state-default effective dates (#34)."""
    eff = _load_json_safe(EFFECTIVE_FILE)
    states_eff = eff.get("states") or {}
    default_eff = eff.get("default") or "90 days after sine die"
    out = []
    for b in bills:
        bc = campaign_bills.get(b["id"]) or {}
        prog = bc.get("progress") or {}
        if prog.get("key") != "enacted":
            continue
        jur = b.get("jurisdiction") or ""
        # Check for explicit "Effective Month DD, YYYY" or "effective YYYY-MM-DD" in status/last_action
        blob = " ".join([b.get("status") or "", b.get("last_action") or "", bc.get("last_action") or ""])
        m = re.search(r"effective\s+([A-Z][a-z]+\s+\d{1,2},\s*\d{4}|\d{4}-\d{2}-\d{2})", blob, re.I)
        eff_date_str = m.group(1) if m else (states_eff.get(jur) or default_eff)
        eff_iso = ""
        if m:
            d = _parse_iso(m.group(1))
            if d:
                eff_iso = d.isoformat()
        out.append({
            "bill_id": b["id"],
            "state": jur,
            "number": b.get("number") or "",
            "title": b.get("title") or "",
            "issue": b.get("issue") or "",
            "enacted_date": bc.get("last_action_date") or b.get("last_action_date_iso") or "",
            "effective_date": eff_date_str,
            "effective_date_iso": eff_iso,
            "url": b.get("official_url") or "",
        })
    return out
