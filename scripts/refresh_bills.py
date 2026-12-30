#!/usr/bin/env python3
"""Automatic bill refresh for the National Companion Animal Bill Action Tracker.

Two modes:
  - --mode official (default, runs every 30 minutes): fast, free official-site scrapers
    for Congress (GovInfo) and 5 states (TX, FL, MO, AR, AZ). Never calls LegiScan or
    Open States.
  - --mode sweep (runs twice daily): 50-state + Congress API sweep via LegiScan (free
    public tier, change_hash cached, <= 250 queries/day UTC) and Open States v3 (free
    tier, <= 160 queries/day UTC, <= 10 req/min).

Filters candidates with scripts/keywords.json (10 issue categories, strict puppy mill /
commercial breeder / pet store / livestock exclusions), dedupes across sources and
against existing bills, combines and flags House/Senate companion bills so they are
never double-counted, and appends only genuinely new untriaged bills to private
bills.json. Existing bills, news, changelog, config, and the sync webhook URL are
never modified.

Usage (TRACKER_PRIVATE_DIR must hold the decrypted bills.json):
  python3 scripts/refresh_bills.py --mode official
  python3 scripts/refresh_bills.py --mode sweep
  python3 scripts/refresh_bills.py --mode sweep --backfill
  python3 scripts/refresh_bills.py --mode sweep --dry-run
"""
import argparse
import concurrent.futures as cf
import datetime as dt
import difflib
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import monitor  # noqa: E402
import api_sweep  # noqa: E402
import session_filter  # noqa: E402
import campaign_enrich  # noqa: E402
import manual_adds  # noqa: E402

CT = ZoneInfo("America/Chicago")
OFFICIAL_SOURCES = ["govinfo", "texas", "florida", "missouri", "arkansas", "arizona"]
SWEEP_SOURCES = ["legiscan", "openstates"]
DEFAULT_SOURCES = OFFICIAL_SOURCES
# Hard wall-clock limit per source (seconds).
SOURCE_LIMITS = {
    "texas": 1200,
    "govinfo": 420,
    "arizona": 600,
    "legiscan": 600,
    "openstates": 900,
}
DEFAULT_LIMIT = 420
ISSUES = [
    "Pet-Inclusive Housing", "Vet Access to Care", "Spay/Neuter", "Community Cats",
    "Cat Declawing", "BSL / Breed Laws", "Dog Bite & Dangerous Dog",
    "Companion Animals", "State Animal Agencies", "Misc",
]
STATE_ABBR = {
    "Federal": "us", "Alabama": "al", "Alaska": "ak", "Arizona": "az", "Arkansas": "ar", "California": "ca",
    "Colorado": "co", "Connecticut": "ct", "Delaware": "de", "District of Columbia": "dc", "Florida": "fl",
    "Georgia": "ga", "Hawaii": "hi", "Idaho": "id", "Illinois": "il", "Indiana": "in", "Iowa": "ia",
    "Kansas": "ks", "Kentucky": "ky", "Louisiana": "la", "Maine": "me", "Maryland": "md", "Massachusetts": "ma",
    "Michigan": "mi", "Minnesota": "mn", "Mississippi": "ms", "Missouri": "mo", "Montana": "mt", "Nebraska": "ne",
    "Nevada": "nv", "New Hampshire": "nh", "New Jersey": "nj", "New Mexico": "nm", "New York": "ny",
    "North Carolina": "nc", "North Dakota": "nd", "Ohio": "oh", "Oklahoma": "ok", "Oregon": "or",
    "Pennsylvania": "pa", "Rhode Island": "ri", "South Carolina": "sc", "South Dakota": "sd", "Tennessee": "tn",
    "Texas": "tx", "Utah": "ut", "Vermont": "vt", "Virginia": "va", "Washington": "wa", "West Virginia": "wv",
    "Wisconsin": "wi", "Wyoming": "wy",
}
ABBR_STATE = {v.upper(): k for k, v in STATE_ABBR.items()}
FIND_LEGISLATOR = {
    "Federal": ("https://www.congress.gov/members/find-your-member", "Find Your Member (Congress.gov)"),
    "Texas": ("https://wrm.capitol.texas.gov/home", "Who Represents Me? (Texas Legislature Online)"),
    "Missouri": ("https://www.missourilegislature.org/Leg_Lookup/district_search.html", "Find Your Legislator (Missouri)"),
    "Arkansas": ("https://www.arkleg.state.ar.us/Home/FindMyLegislator", "Find My Legislator (Arkansas)"),
    "Arizona": ("https://www.azleg.gov/findmylegislator/", "Find My Legislator (Arizona)"),
    "Florida": ("https://www.flsenate.gov/Senators/Find", "Find Your Legislators (Florida Senate)"),
}


def private_dir():
    return (os.environ.get("TRACKER_PRIVATE_DIR") or os.environ.get("COMPANION_BILLS_PRIVATE_DIR")
            or monitor.PRIVATE_DATA)


def now_ct():
    return dt.datetime.now(CT)


def readable(d):
    return "%s %d, %d" % (d.strftime("%B"), d.day, d.year)


# ---------------- Texas session ----------------
def texas_session():
    """Current Texas session code for 90th Legislature bill lookups (90R, or a called session)."""
    try:
        page = monitor.fetch("https://capitol.texas.gov/Home.aspx", retries=1, timeout=30)
        codes = re.findall(r"\b(9\d\([R1-9]\))", page)
        if codes:
            c = codes[0]
            return c[:2] + c[3]
    except Exception:  # noqa: BLE001
        pass
    return "90R"


def src_texas(log):
    """Texas bill history pages (official, no key), scanned in parallel with short timeouts."""
    out = []
    kw = monitor.load_keywords()
    sess = texas_session()
    log.append("texas session: %s" % sess)

    def one(b):
        url = "https://capitol.texas.gov/BillLookup/History.aspx?LegSess=%s&Bill=%s" % (sess, b)
        try:
            req = urllib.request.Request(url, headers={"User-Agent": monitor.UA})
            with urllib.request.urlopen(req, timeout=20) as r:
                return b, url, monitor.clean(r.read().decode("utf-8", "ignore")), None
        except Exception as e:  # noqa: BLE001
            return b, url, "", e

    parsed_total = 0
    errors = 0
    with cf.ThreadPoolExecutor(max_workers=6) as ex:
        for pre, hi in (("HB", 4000), ("SB", 2000)):
            n, misses, done = 1, 0, False
            while n <= hi and not done:
                batch = ["%s%d" % (pre, i) for i in range(n, min(n + 24, hi + 1))]
                n += len(batch)
                for b, url, c, err in ex.map(one, batch):
                    m = re.search(r"Caption Text:\s*(.*?)\s*(?:Author:|Sponsor:|Subjects:|Actions are)", c) if c else None
                    if not m:
                        if err:
                            errors += 1
                        misses += 1
                        if misses >= 60:
                            done = True
                        continue
                    misses = 0
                    parsed_total += 1
                    cap = m.group(1).strip()
                    if not monitor.classify(cap, kw):
                        continue
                    num = re.sub(r"([A-Z]+)(\d+)", r"\1 \2", b)
                    au = re.search(r"(?:Author|Sponsor):\s*(.*?)\s*(?:Coauthor|Cosponsor|Subjects:|Actions)", c)
                    la = re.search(r"Last Action:\s*(.*?)\s*(?:Council Document|Caption)", c)
                    filed = re.findall(r"Filed\s+(\d\d/\d\d/\d{4})", c)
                    out.append({"key": "Texas " + num, "jurisdiction": "Texas", "number": num, "title": cap,
                                "status": la.group(1).strip() if la else "", "sponsor": au.group(1).strip() if au else "",
                                "filed": filed[-1] if filed else "", "url": url, "source": "texas"})
    log.append("texas: %d bills parsed, %d fetch errors, %d matching" % (parsed_total, errors, len(out)))
    if parsed_total == 0:
        raise RuntimeError("texas: no bill pages parsed")
    return out


# ---------------- normalization ----------------
def norm_number(num):
    s = (num or "").upper().replace(".", " ")
    s = re.sub(r"\s+", " ", s).strip()
    m = re.match(r"([A-Z ]+?)\s*0*(\d+)\s*([A-Z]?)$", s)
    if not m:
        return re.sub(r"[^A-Z0-9]", "", s)
    return re.sub(r"\s", "", m.group(1)) + m.group(2) + m.group(3)


def prefix_of(num):
    m = re.match(r"([A-Z]+)", norm_number(num))
    return m.group(1) if m else ""


def chamber_of(jur, num):
    p = prefix_of(num)
    if jur == "Federal":
        return "Senate" if p.startswith("S") else "House"
    if p in ("A", "AB", "AR", "AJR", "ACR") and jur in ("New Jersey", "California", "Nevada", "New York", "Wisconsin"):
        return "Assembly"
    if p.startswith("S"):
        return "Senate"
    return "House"


def chamber_side(num):
    return "S" if prefix_of(num).startswith("S") else "H"


def norm_title(t):
    t = (t or "").lower()
    t = re.sub(r"\[veterinary terms in bill text\]", "", t)
    t = re.sub(r"[^a-z0-9 ]+", " ", t)
    return re.sub(r"\s+", " ", t).strip()


def similar(a, b):
    a, b = norm_title(a), norm_title(b)
    if not a or not b:
        return False
    if a == b:
        return True
    return min(len(a), len(b)) >= 20 and difflib.SequenceMatcher(None, a, b).ratio() >= 0.9


def jurisdiction_of(b):
    j = (b.get("jurisdiction") or "").strip()
    if j.upper() in ABBR_STATE:
        return ABBR_STATE[j.upper()]
    if j.lower() in ("united states", "us", "congress", "u.s.", "us congress"):
        return "Federal"
    return j


def parse_date(s):
    s = s or ""
    for rx, fmt in ((r"(\d{4}-\d{2}-\d{2})", "%Y-%m-%d"), (r"(\d{1,2}/\d{1,2}/\d{4})", "%m/%d/%Y")):
        m = re.search(rx, s)
        if m:
            try:
                return dt.datetime.strptime(m.group(1), fmt).date()
            except ValueError:
                pass
    return None


GENERIC_TERMS = re.compile(r"\b(telemedicine|telehealth|teletriage|sterilization|sterilized)\b", re.I)
ANIMAL_CONTEXT = re.compile(
    r"\b(animal|animals|pet|pets|dog|dogs|cat|cats|canine|feline|veterinar\w*|vet|puppy|puppies|kitten\w*|"
    r"shelter|shelters|breed\w*|declaw\w*|onychectomy|spay\w*|neuter\w*|kennel\w*|companion)\b", re.I)


def generic_only(text):
    """True when a match rests only on generic words (e.g. human telemedicine) with no animal context."""
    return bool(GENERIC_TERMS.search(text or "")) and not ANIMAL_CONTEXT.search(text or "")


NOISE_RX = re.compile(
    r"(^amendment\s+[a-z]\.?\d|"
    r"\bofficial state (dog|cat|pet|animal)\b|"
    r"\bstate symbols?\b|"
    r"\bmemorializing\b.*\bproclaim\b|"
    r"\bawareness (day|month|week)\b|"
    r"\bcommending\b|\bcongratulating\b|\bhonoring the life\b)",
    re.I,
)


def is_noise_bill(title, desc=""):
    """Drop ceremonial resolutions, state symbol bills, and bare amendment shells."""
    t = (title or "").strip()
    if NOISE_RX.search(t):
        return True
    if desc and re.search(r"\bofficial state (dog|cat|pet|animal)\b", desc, re.I):
        return True
    return False


COMPANION_RX = re.compile(r"\b((?:H\.?\s?R\.?|S\.?|HB|SB|AB|A|HF|SF|LB|LD)\s?\d{1,5})\b")


def existing_keys_from_bills(existing):
    seen = set()
    for b in existing:
        jur = jurisdiction_of(b)
        seen.add((jur, norm_number(b.get("number"))))
        for cnum in b.get("companion_bills", []) or []:
            seen.add((jur, norm_number(cnum)))
        text = " ".join(str(b.get(k, "")) for k in ("status", "summary"))
        if re.search(r"identical|companion", text, re.I):
            for m in COMPANION_RX.findall(text):
                seen.add((jur, norm_number(m)))
    return seen


def _load_existing_keys():
    try:
        with open(os.path.join(private_dir(), "bills.json"), encoding="utf-8") as f:
            return existing_keys_from_bills(json.load(f).get("bills", []))
    except Exception:  # noqa: BLE001
        return set()


def src_legiscan_wrapped(log):
    backfill = os.environ.get("SWEEP_BACKFILL") == "1"
    return api_sweep.src_legiscan(
        log,
        existing_keys=_load_existing_keys(),
        private_dir=private_dir(),
        daily_budget=450 if backfill else None,
        run_budget=350 if backfill else None,
        max_pages=4 if backfill else 3,
        ignore_cooldown=backfill,
    )


def src_openstates_wrapped(log):
    backfill = os.environ.get("SWEEP_BACKFILL") == "1"
    return api_sweep.src_openstates(
        log,
        existing_keys=_load_existing_keys(),
        private_dir=private_dir(),
        daily_budget=180 if backfill else None,
        run_budget=100 if backfill else None,
        max_pages=2,
    )


EXTRA_SOURCES = {
    "texas": src_texas,
    "legiscan": src_legiscan_wrapped,
    "openstates": src_openstates_wrapped,
}


def run_source_child(name):
    log = []
    fn = EXTRA_SOURCES.get(name) or monitor.SOURCES[name]
    bills = fn(log)
    json.dump({"log": log, "bills": bills}, sys.stdout)


def _is_official_url(url):
    u = (url or "").lower()
    if not u:
        return False
    return "legiscan.com" not in u and "openstates.org" not in u


def _merge_candidate(prev, cur):
    """Merge duplicate candidates across sources, preferring official state URLs and richer metadata."""
    merged = dict(prev)
    # Prefer official state legislature URL over LegiScan/Open States URL.
    if not _is_official_url(merged.get("url")) and _is_official_url(cur.get("url")):
        merged["url"] = cur["url"]
    elif not merged.get("url") and cur.get("url"):
        merged["url"] = cur["url"]
    for field in ("filed", "sponsor", "description", "last_action", "last_action_date", "session"):
        if not merged.get(field) and cur.get(field):
            merged[field] = cur[field]
    if cur.get("sast_companions"):
        merged["sast_companions"] = sorted(set(merged.get("sast_companions") or []) | set(cur["sast_companions"]))
    if cur.get("match_text") and len(cur["match_text"]) > len(merged.get("match_text") or ""):
        merged["match_text"] = cur["match_text"]
    return merged


def collect(sources, log):
    filtered_sessions = {}
    found = {}  # (jurisdiction, norm_number) -> candidate dict
    status = {}
    for name in sources:
        if name in ("openstates", "legiscan") and not os.environ.get(name.upper() + "_API_KEY"):
            log.append("%s: skipped (no free API key configured)" % name)
            status[name] = "skipped"
            continue
        limit = SOURCE_LIMITS.get(name, DEFAULT_LIMIT)
        t0 = time.time()
        try:
            p = subprocess.run([sys.executable, os.path.abspath(__file__), "--source-child", name],
                               capture_output=True, text=True, timeout=limit, env=os.environ.copy())
            if p.returncode != 0:
                raise RuntimeError((p.stderr or "").strip().splitlines()[-1] if p.stderr.strip() else "exit %d" % p.returncode)
            res = json.loads(p.stdout)
            log.extend(res.get("log", []))
            n = 0
            for b in res.get("bills", []):
                jur = jurisdiction_of(b)
                num = b.get("number") or ""
                if not jur or not num:
                    continue
                b = dict(b)
                b["jurisdiction"] = jur
                b.setdefault("source", name)
                ckey = (jur, norm_number(num))
                if not session_filter.candidate_kind(b):
                    filtered_sessions[name] = filtered_sessions.get(name, 0) + 1
                    continue
                if ckey in found:
                    found[ckey] = _merge_candidate(found[ckey], b)
                else:
                    found[ckey] = b
                n += 1
            if filtered_sessions.get(name):
                log.append("%s: skipped %d bills from closed sessions or with completed/dead status" % (name, filtered_sessions[name]))
            status[name] = "ok (%d matching, %.0fs)" % (n, time.time() - t0)
        except subprocess.TimeoutExpired:
            log.append("%s failed: timed out after %ds" % (name, limit))
            status[name] = "timeout"
        except Exception as e:  # noqa: BLE001
            log.append("%s failed: %s" % (name, e))
            status[name] = "failed"
    return found, status


# ---------------- record building ----------------
def detect_stage(jur, status_src, filed, today, prefile_session=False):
    s = (status_src or "").lower()
    if "subcommittee" in s:
        return "Subcommittee"
    if any(w in s for w in ("floor", "calendar", "second reading", "third reading", "passed ", "engrossed", "enrolled", "signed by governor", "enacted")):
        return "Floor"
    if any(w in s for w in ("committee", "referred to", "hearing")):
        return "Committee"
    if jur != "Federal" and (prefile_session or "prefil" in s or "listed on" in s
                             or (today < dt.date(2027, 1, 1) and (filed is None or filed < dt.date(2027, 1, 1)) and "introduc" not in s)):
        return "Pre-filed"
    return "Introduced"


def url_label_for(jur, url):
    u = (url or "").lower()
    if jur == "Federal" and "congress.gov" in u:
        return "Official bill page on congress.gov"
    if "legiscan.com" in u:
        return "LegiScan bill page (%s)" % jur
    if "openstates.org" in u:
        return "Open States bill page (%s)" % jur
    return "Official bill page" + ("" if jur == "Federal" else " (%s)" % jur)


def make_record(c, today):
    jur = c["jurisdiction"]
    num = re.sub(r"\s+", " ", c["number"]).strip()
    if jur != "Federal":
        num = re.sub(r"^([A-Z]+)\s*0*(\d+)", r"\1 \2", num.upper())
    abbr = STATE_ABBR.get(jur, re.sub(r"[^a-z]", "", jur.lower())[:2])
    bid = "%s-%s" % (abbr, norm_number(num).lower())
    chamber = chamber_of(jur, num)
    status_src = (c.get("last_action") or c.get("status") or "").strip()
    filed = parse_date(c.get("filed", "")) or None
    last = parse_date(c.get("last_action_date", "")) or parse_date(c.get("status", "")) or filed
    stage = detect_stage(jur, status_src, filed, today, prefile_session=bool(c.get("prefile_session")))
    sponsor = (c.get("sponsor") or "").strip()
    sponsors = [{"name": sponsor, "role": "Sponsor (%s)" % chamber, "email": "", "contact_url": ""}] if sponsor else []
    title = re.sub(r"\s*\[veterinary terms in bill text\]\s*", "", c.get("title", "")).strip()
    desc = (c.get("description") or "").strip()
    src_name = c.get("source") or "official"
    src_label = {"legiscan": "LegiScan", "openstates": "Open States"}.get(src_name, "official %s listing" % (jur if jur != "Federal" else "Congress.gov"))
    status = ("Found by the automatic 50-state bill sweep (%s) on %s. Latest action: %s."
              % (src_label, readable(today), status_src or "not posted"))
    if desc and desc.lower() != title.lower():
        snippet = desc[:360].rstrip() + ("..." if len(desc) > 360 else "")
        summary = snippet
    else:
        summary = ("Automatically added from %s. Official title: %s." % (src_label, title))
    fyl = FIND_LEGISLATOR.get(jur, ("https://www.usa.gov/state-governments", "Find your state government (USA.gov)"))
    key = "prefiled" if stage == "Pre-filed" else "introduced"
    url = c.get("url", "")
    rec = {
        "id": bid,
        "jurisdiction": jur,
        "chamber": chamber,
        "number": num,
        "title": title,
        "issue": c["issue"] if c.get("issue") in ISSUES else "Misc",
        "official_url": url,
        "official_url_label": url_label_for(jur, url),
        "filed_date": filed.isoformat() if filed else "",
        "summary": summary,
        "status": status,
        "stage": stage,
        "stance": "Watch",
        "stance_note": "Stance: Watch. No Support or Oppose position has been set yet.",
        "last_action": status_src[:200] if status_src else "Listed on the official bill list",
        "last_action_date": readable(last) if last else "",
        "last_action_date_iso": last.isoformat() if last else today.isoformat(),
        "find_legislator_url": fyl[0],
        "find_legislator_label": fyl[1],
        "auto_added": True,
        "auto_added_date": today.isoformat(),
        "actions": {
            key: {
                "active": True,
                "status": "%s. Found by the automatic bill monitor; details not yet reviewed." % stage,
                "sponsors": sponsors,
                "talking_points": [
                    "I am following %s %s, which deals with: %s" % (jur, num, title.rstrip(".")),
                    "Please let me know if this bill is scheduled for a hearing or vote.",
                ],
            }
        },
    }
    if c.get("sast_companions"):
        rec["_sast_companions"] = c["sast_companions"]
    rec["session_kind"] = session_filter.candidate_kind(c)
    if c.get("session"):
        rec["session"] = c["session"]
    if c.get("session_year_start"):
        rec["session_year_start"] = c["session_year_start"]
        rec["session_year_end"] = c.get("session_year_end")
    if rec["session_kind"] == "carryover":
        rec["stage"] = detect_stage(jur, status_src, filed, today, prefile_session=False)
        if rec["stage"] == "Pre-filed":
            rec["stage"] = "Introduced"
            actions = rec["actions"]
            if "prefiled" in actions:
                action = actions.pop("prefiled")
                action["status"] = "Introduced. Carried over from the previous year; details not yet reviewed."
                actions["introduced"] = action
    return rec


# ---------------- companions ----------------
def combine_and_flag_companions(existing, new):
    """Combine cross-chamber companion bills among new bills into a single card (so they are linked
    and never double-counted), and flag any new bill that is a companion of an existing bill.
    Existing bills are never edited."""
    # First, combine cross-chamber pairs within new bills.
    combined = []
    absorbed = set()
    merged_count = 0

    def is_companion_pair(a, b):
        if a.get("jurisdiction") != b.get("jurisdiction"):
            return False
        if chamber_side(a.get("number")) == chamber_side(b.get("number")):
            return False
        a_sast = {norm_number(x) for x in a.get("_sast_companions", [])}
        b_sast = {norm_number(x) for x in b.get("_sast_companions", [])}
        if norm_number(b.get("number")) in a_sast or norm_number(a.get("number")) in b_sast:
            return True
        return similar(a.get("title"), b.get("title"))

    for i, nb in enumerate(new):
        if i in absorbed:
            continue
        comps = set()
        for j in range(i + 1, len(new)):
            if j in absorbed:
                continue
            if is_companion_pair(nb, new[j]):
                absorbed.add(j)
                comps.add(new[j]["number"])
                # Preserve official URL if the absorbed bill has one and primary doesn't.
                if not _is_official_url(nb.get("official_url")) and _is_official_url(new[j].get("official_url")):
                    nb["official_url"] = new[j]["official_url"]
                    nb["official_url_label"] = new[j]["official_url_label"]
                merged_count += 1
        if comps:
            nb["_local_companions"] = comps
        combined.append(nb)

    # Next, check companions against existing bills and LegiScan sasts, and finalize companion fields.
    links = 0
    for nb in combined:
        comps = set(nb.pop("_local_companions", set()))
        sast = nb.pop("_sast_companions", [])
        for snum in sast:
            if chamber_side(snum) != chamber_side(nb.get("number")):
                pretty = re.sub(r"^([A-Z]+)\s*(\d+)", r"\1 \2", snum.upper().strip())
                comps.add(pretty)
        for ob in existing:
            if ob.get("jurisdiction") != nb["jurisdiction"]:
                continue
            if chamber_side(ob.get("number")) == chamber_side(nb.get("number")):
                continue
            if similar(ob.get("title"), nb.get("title")):
                comps.add(ob.get("number"))
                continue
            text = " ".join(str(ob.get(k, "")) for k in ("status", "summary"))
            if re.search(r"identical|companion", text, re.I):
                mentioned = {norm_number(m) for m in COMPANION_RX.findall(text)}
                if norm_number(nb["number"]) in mentioned:
                    comps.add(ob.get("number"))
        if comps:
            # Remove self if accidentally present
            comps = {c for c in comps if norm_number(c) != norm_number(nb["number"])}
        if comps:
            nb["companion_bills"] = sorted(comps, key=lambda x: (prefix_of(x), int(re.sub(r"\D", "", x) or 0)))
            nb["companion_note"] = "Companion bill: " + ", ".join(nb["companion_bills"])
            nb["status"] = nb["status"] + " Companion bill: " + ", ".join(nb["companion_bills"]) + "."
            links += 1

    return combined, links, merged_count


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["official", "sweep", "all"], default="official")
    ap.add_argument("--sources", default="")
    ap.add_argument("--backfill", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--source-child")
    args = ap.parse_args()
    if args.source_child:
        run_source_child(args.source_child)
        return

    if args.backfill:
        os.environ["SWEEP_BACKFILL"] = "1"

    if args.sources:
        sources = [s.strip() for s in args.sources.split(",") if s.strip()]
    elif args.mode == "sweep":
        sources = list(SWEEP_SOURCES)
    elif args.mode == "all":
        sources = list(OFFICIAL_SOURCES) + list(SWEEP_SOURCES)
    else:
        sources = list(OFFICIAL_SOURCES)

    pdir = private_dir()
    bills_path = os.path.join(pdir, "bills.json")
    with open(bills_path, encoding="utf-8") as f:
        data = json.load(f)
    existing = data.get("bills", [])
    before_existing = json.dumps(existing, sort_keys=True)
    kw = monitor.load_keywords()
    today = now_ct().date()

    log = []
    found, status = collect(sources, log)

    seen = existing_keys_from_bills(existing)
    ids = {b.get("id") for b in existing}

    removed_urls = {(x.get("jurisdiction"), x.get("official_url"))
                    for x in (data.get("meta") or {}).get("removed_by_session_cleanup", [])
                    if x.get("official_url")}
    new_raw, skipped = [], {"session_or_completed": 0, "existing": 0, "excluded_or_unmatched": 0, "needs_review": 0, "duplicate_candidate": 0}
    review = []
    for ckey in sorted(found):
        c = dict(found[ckey])
        if not session_filter.candidate_kind(c) or (c["jurisdiction"], c.get("url")) in removed_urls:
            skipped["session_or_completed"] += 1
            continue
        text = (c.get("title", "") + " " + c.get("match_text", "")).strip()
        cls = monitor.classify(text, kw)
        if not cls:
            skipped["excluded_or_unmatched"] += 1
            continue
        k = (c["jurisdiction"], norm_number(c.get("number")))
        if k in seen:
            skipped["existing"] += 1
            continue
        if is_noise_bill(c.get("title", ""), c.get("description", "")):
            skipped["excluded_or_unmatched"] += 1
            continue
        if generic_only(text):
            skipped["needs_review"] += 1
            review.append("%s %s: %s [generic telemedicine/sterilization wording, no animal or veterinary term]" % (
                c["jurisdiction"], c.get("number"), c.get("title")))
            continue
        if cls["needs_review"]:
            skipped["needs_review"] += 1
            review.append("%s %s: %s [%s]" % (c["jurisdiction"], c.get("number"), c.get("title"), ", ".join(cls["review_terms"])))
            continue
        c["issue"] = cls["issue"]
        rec = make_record(c, today)
        if rec["id"] in ids:
            skipped["duplicate_candidate"] += 1
            continue
        ids.add(rec["id"])
        seen.add(k)
        new_raw.append(rec)

    new, links, merged_companions = combine_and_flag_companions(existing, new_raw)

    stamp_ct = now_ct().strftime("%B %d, %Y %I:%M %p CT")
    print("Run (%s): %s" % (args.mode, stamp_ct))
    for l in log:
        print("- " + l)
    print("source status: " + json.dumps(status))
    print("candidates: %d | existing on tracker: %d | excluded/unmatched: %d | held for review: %d" % (
        len(found), skipped["existing"], skipped["excluded_or_unmatched"], skipped["needs_review"]))
    for r in review[:30]:
        print("  held for review: " + r)
    if len(review) > 30:
        print("  ... and %d more held for review" % (len(review) - 30))
    print("new bills: %d | companion pairs combined: %d | companion links flagged: %d" % (len(new), merged_companions, links))
    by_cat = {}
    by_jur = {}
    for r in new:
        by_cat[r["issue"]] = by_cat.get(r["issue"], 0) + 1
        by_jur[r["jurisdiction"]] = by_jur.get(r["jurisdiction"], 0) + 1
    if new:
        print("new by category: " + json.dumps(by_cat, sort_keys=True))
        print("new by jurisdiction: " + json.dumps(by_jur, sort_keys=True))
    for r in new[:40]:
        print("  + %s %s | %s | %s%s" % (r["jurisdiction"], r["number"], r["issue"], r["title"][:100],
                                          (" | " + r["companion_note"]) if r.get("companion_note") else ""))
    if len(new) > 40:
        print("  ... and %d more new bills" % (len(new) - 40))

    meta_updated = False
    manual_completions = []
    if not args.dry_run:
        if new:
            data["bills"] = existing + new
            data["updated"] = stamp_ct
            data.setdefault("meta", {})["last_updated"] = stamp_ct
        # Enable manual lookups in the 30-minute run too if API keys are added later.
        if args.mode in ("sweep", "all") or os.environ.get("LEGISCAN_API_KEY") or os.environ.get("OPENSTATES_API_KEY"):
            manual_log = []
            before_manual = len(data.get("bills", []))
            try:
                manual_completions = manual_adds.process(data, pdir, today, manual_log, sys.modules[__name__])
            except Exception as e:  # noqa: BLE001
                manual_log.append("manual adds error: " + type(e).__name__)
            manual_new = data.get("bills", [])[before_manual:]
            new.extend(manual_new)
            if manual_new:
                data["updated"] = stamp_ct
                data.setdefault("meta", {})["last_updated"] = stamp_ct
            for line in manual_log:
                print("- " + line)
        if args.mode in ("sweep", "all"):
            data.setdefault("meta", {})
            data["meta"]["coverage"] = "Monitoring 50 states + Congress"
            data["meta"]["last_sweep"] = stamp_ct
            enrich_log = []
            try:
                campaign_enrich.enrich_tracker(data, pdir, enrich_log, backfill=args.backfill)
            except Exception as e:  # noqa: BLE001
                enrich_log.append("campaign enrich error: %s" % e)
            for el in enrich_log:
                print("- " + el)
            meta_updated = True
        if new or meta_updated:
            tmp = bills_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, indent=2, ensure_ascii=False)
                f.write("\n")
            os.replace(tmp, bills_path)
        if manual_completions:
            completion_log = []
            manual_adds.complete(manual_completions, pdir, completion_log)
            for line in completion_log:
                print("- " + line)

    # Safety: existing records must be byte-identical afterwards.
    with open(bills_path, encoding="utf-8") as f:
        after = json.load(f).get("bills", [])
    if json.dumps(after[:len(existing)], sort_keys=True) != before_existing:
        raise SystemExit("Existing bills changed unexpectedly; aborting.")
    print("existing bills preserved: %d | total bills now: %d%s" % (
        len(existing), len(after), " (dry run)" if args.dry_run else ""))
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a") as f:
            f.write("new_bills=%d\n" % (0 if args.dry_run else len(new)))
            f.write("meta_updated=%s\n" % ("true" if (not args.dry_run and meta_updated) else "false"))


if __name__ == "__main__":
    main()
