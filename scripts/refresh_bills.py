#!/usr/bin/env python3
"""Daily automatic 2027 bill refresh for the National Companion Animal Bill Action Tracker.

Runs the free public bill sources already built into scripts/monitor.py (GovInfo for
Congress, Texas, Florida, Missouri, Arkansas, Arizona), filters candidates with
scripts/keywords.json (10 issue categories, strict puppy mill / commercial breeder /
pet store / livestock exclusions), drops anything already on the tracker, flags
companion bills across chambers, and appends only genuinely new bills to the private
bills.json. Existing bills, news, changelog, config, and the sync webhook URL are
never modified. The GitHub Actions workflow re-encrypts data/tracker.enc.json and
commits only when new bills were added.

Each source runs in its own subprocess with a hard time limit, so one slow or blocked
state site can never fail or hang the whole run.

Usage (TRACKER_PRIVATE_DIR must hold the decrypted bills.json):
  python3 scripts/refresh_bills.py                 # check sources and append new bills
  python3 scripts/refresh_bills.py --dry-run       # check sources, report, write nothing
  python3 scripts/refresh_bills.py --sources florida,missouri
"""
import argparse
import concurrent.futures as cf
import datetime as dt
import difflib
import html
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
import monitor  # noqa: E402  (reuses the existing free public source scrapers and keyword rules)

CT = ZoneInfo("America/Chicago")
DEFAULT_SOURCES = ["govinfo", "texas", "florida", "missouri", "arkansas", "arizona", "openstates", "legiscan"]
# Hard wall-clock limit per source (seconds). Texas scans bill history pages one by one.
SOURCE_LIMITS = {"texas": 1200, "govinfo": 420, "arizona": 600}
DEFAULT_LIMIT = 420
ISSUES = ["Pet-Inclusive Housing", "Vet Access to Care", "Spay/Neuter", "Community Cats", "Cat Declawing",
          "BSL / Breed Laws", "Dog Bite & Dangerous Dog", "Companion Animals", "State Animal Agencies", "Misc"]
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
ABBR_STATE = {v: k for k, v in STATE_ABBR.items()}
FIND_LEGISLATOR = {
    "Federal": ("https://www.congress.gov/members/find-your-member", "Find Your Member (Congress.gov)"),
    "Texas": ("https://wrm.capitol.texas.gov/home", "Who Represents Me? (Texas Legislature Online)"),
    "Missouri": ("https://www.missourilegislature.org/Leg_Lookup/district_search.html", "Find Your Legislator (Missouri)"),
    "Arkansas": ("https://www.arkleg.state.ar.us/Home/FindMyLegislator", "Find My Legislator (Arkansas)"),
    "Arizona": ("https://www.azleg.gov/findmylegislator/", "Find My Legislator (Arizona)"),
    "Florida": ("https://www.flsenate.gov/Senators/Find", "Find Your Legislators (Florida Senate)"),
}
HOUSE_PREFIX = {"HB", "H", "HF", "AB", "A", "HR", "HJR", "HCR", "HRES", "LB", "LD"}
SENATE_PREFIX = {"SB", "S", "SF", "SR", "SJR", "SCR", "SRES"}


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
                                "filed": filed[-1] if filed else "", "url": url})
    log.append("texas: %d bills parsed, %d fetch errors, %d matching" % (parsed_total, errors, len(out)))
    if parsed_total == 0:
        raise RuntimeError("texas: no bill pages parsed")
    return out


EXTRA_SOURCES = {"texas": src_texas}


def run_source_child(name):
    log = []
    fn = EXTRA_SOURCES.get(name) or monitor.SOURCES[name]
    bills = fn(log)
    json.dump({"log": log, "bills": bills}, sys.stdout)


def collect(sources, log):
    found = {}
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
                if b.get("key"):
                    found[b["key"]] = b
                    n += 1
            status[name] = "ok (%d matching, %.0fs)" % (n, time.time() - t0)
        except subprocess.TimeoutExpired:
            log.append("%s failed: timed out after %ds" % (name, limit))
            status[name] = "timeout"
        except Exception as e:  # noqa: BLE001
            log.append("%s failed: %s" % (name, e))
            status[name] = "failed"
    return found, status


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
    if p in ("A", "AB") and jur in ("New Jersey", "California", "Nevada", "New York", "Wisconsin"):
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
    if j.lower() in ("united states", "us", "congress", "u.s."):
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


# ---------------- record building ----------------
def make_record(c, today):
    jur = c["jurisdiction"]
    num = re.sub(r"\s+", " ", c["number"]).strip()
    if jur != "Federal":
        num = re.sub(r"^([A-Z]+)\s*(\d+)", r"\1 \2", num.upper())
    abbr = STATE_ABBR.get(jur, re.sub(r"[^a-z]", "", jur.lower())[:2])
    bid = "%s-%s" % (abbr, norm_number(num).lower())
    chamber = chamber_of(jur, num)
    status_src = c.get("status", "") or ""
    filed = parse_date(c.get("filed", "")) or None
    prefiled = jur != "Federal" and ("prefil" in status_src.lower() or "listed on" in status_src.lower()
                                     or today < dt.date(2027, 1, 1) or filed is None or filed < dt.date(2027, 1, 1))
    stage = "Pre-filed" if prefiled else "Introduced"
    last = parse_date(status_src) or filed
    sponsor = (c.get("sponsor") or "").strip()
    sponsors = [{"name": sponsor, "role": "Sponsor (%s)" % chamber, "email": "", "contact_url": ""}] if sponsor else []
    title = re.sub(r"\s*\[veterinary terms in bill text\]\s*", "", c.get("title", "")).strip()
    where = "Congress" if jur == "Federal" else "the %s %s" % (jur, chamber)
    status = ("Found by the automatic daily bill check on %s. Source status: %s. " % (readable(today), status_src or "not posted")) \
        + "Automatically added from the official listing and not yet reviewed by hand."
    summary = ("Automatically added by the daily bill check from the official %s bill listing. Official title: %s. "
               "A plain-language summary has not been written yet." % (jur if jur != "Federal" else "Congress.gov", title))
    fyl = FIND_LEGISLATOR.get(jur, ("https://www.usa.gov/state-governments", "Find your state government (USA.gov)"))
    key = "prefiled" if prefiled else "introduced"
    rec = {
        "id": bid,
        "jurisdiction": jur,
        "chamber": chamber,
        "number": num,
        "title": title,
        "issue": c["issue"] if c.get("issue") in ISSUES else "Misc",
        "official_url": c.get("url", ""),
        "official_url_label": "Official bill page" + ("" if jur == "Federal" else " (%s)" % jur),
        "filed_date": filed.isoformat() if filed else "",
        "summary": summary,
        "status": status,
        "stage": stage,
        "stance": "Watch",
        "stance_note": "Stance: Watch. No Support or Oppose position has been set yet.",
        "last_action": status_src[:200] if status_src else ("Listed on the official bill list"),
        "last_action_date": readable(last) if last else "",
        "last_action_date_iso": last.isoformat() if last else today.isoformat(),
        "find_legislator_url": fyl[0],
        "find_legislator_label": fyl[1],
        "auto_added": True,
        "auto_added_date": today.isoformat(),
        "actions": {
            key: {
                "active": True,
                "status": "%s. Found by the automatic daily bill check; details not yet reviewed." % stage,
                "sponsors": sponsors,
                "talking_points": [
                    "I am following %s %s, which deals with: %s" % (jur, num, title.rstrip(".")),
                    "Please let me know if this bill is scheduled for a hearing or vote.",
                ],
            }
        },
    }
    if jur == "Federal":
        rec["official_url_label"] = "Official bill page on congress.gov"
    return rec


# ---------------- companions ----------------
COMPANION_RX = re.compile(r"\b((?:H\.?\s?R\.?|S\.?|HB|SB|AB|A|HF|SF|LB)\s?\d{1,5})\b")


def flag_companions(existing, new):
    """Link cross-chamber bills in the same state with identical/near-identical titles, or explicit
    companion mentions in an existing bill's status. Existing bills are never edited."""
    allb = existing + new
    links = 0
    for nb in new:
        comps = set()
        for ob in allb:
            if ob is nb or ob.get("jurisdiction") != nb["jurisdiction"]:
                continue
            if chamber_side(ob.get("number")) == chamber_side(nb.get("number")):
                continue
            if similar(ob.get("title"), nb.get("title")):
                comps.add(ob.get("number"))
                continue
            # explicit companion mention inside an existing record's text
            text = " ".join(str(ob.get(k, "")) for k in ("status", "summary"))
            if re.search(r"identical|companion", text, re.I):
                mentioned = {norm_number(m) for m in COMPANION_RX.findall(text)}
                if norm_number(nb["number"]) in mentioned:
                    comps.add(ob.get("number"))
        if comps:
            nb["companion_bills"] = sorted(comps, key=lambda x: (prefix_of(x), int(re.sub(r"\D", "", x) or 0)))
            nb["companion_note"] = "Companion bill: " + ", ".join(nb["companion_bills"])
            nb["status"] = nb["status"] + " Companion bill: " + ", ".join(nb["companion_bills"]) + "."
            links += 1
    # new bills that are companions of each other: mark both
    return links


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sources", default=",".join(DEFAULT_SOURCES))
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--source-child")
    args = ap.parse_args()
    if args.source_child:
        run_source_child(args.source_child)
        return

    pdir = private_dir()
    bills_path = os.path.join(pdir, "bills.json")
    with open(bills_path, encoding="utf-8") as f:
        data = json.load(f)
    existing = data.get("bills", [])
    before_existing = json.dumps(existing, sort_keys=True)
    kw = monitor.load_keywords()
    today = now_ct().date()

    log = []
    found, status = collect([s.strip() for s in args.sources.split(",") if s.strip()], log)

    # Keys already on the tracker: (jurisdiction, normalized number), including companions named in text.
    seen = set()
    ids = {b.get("id") for b in existing}
    for b in existing:
        jur = jurisdiction_of(b)
        seen.add((jur, norm_number(b.get("number"))))
        for cnum in b.get("companion_bills", []) or []:
            seen.add((jur, norm_number(cnum)))
        text = " ".join(str(b.get(k, "")) for k in ("status", "summary"))
        if re.search(r"identical|companion", text, re.I):
            for m in COMPANION_RX.findall(text):
                seen.add((jur, norm_number(m)))

    new, skipped = [], {"existing": 0, "excluded_or_unmatched": 0, "needs_review": 0, "duplicate_candidate": 0}
    review = []
    for key in sorted(found):
        c = dict(found[key])
        c["jurisdiction"] = jurisdiction_of(c)
        text = (c.get("title", "") + " " + c.get("match_text", "")).strip()
        cls = monitor.classify(text, kw)
        if not cls:
            skipped["excluded_or_unmatched"] += 1
            continue
        k = (c["jurisdiction"], norm_number(c.get("number")))
        if k in seen:
            skipped["existing"] += 1
            continue
        if generic_only(text):
            skipped["needs_review"] += 1
            review.append("%s %s: %s [generic telemedicine/sterilization wording, no animal or veterinary term]" % (
                c["jurisdiction"], c.get("number"), c.get("title")))
            continue
        if cls["needs_review"]:
            # Livestock/agriculture or wildlife wording: leave for a manual review instead of auto-publishing.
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
        new.append(rec)

    links = flag_companions(existing, new)

    print("Run: %s" % now_ct().strftime("%B %d, %Y %I:%M %p CT"))
    for l in log:
        print("- " + l)
    print("source status: " + json.dumps(status))
    print("candidates: %d | existing on tracker: %d | excluded/unmatched: %d | held for review: %d" % (
        len(found), skipped["existing"], skipped["excluded_or_unmatched"], skipped["needs_review"]))
    for r in review:
        print("  held for review: " + r)
    print("new bills: %d | companion links flagged: %d" % (len(new), links))
    for r in new:
        print("  + %s %s | %s | %s%s" % (r["jurisdiction"], r["number"], r["issue"], r["title"][:110],
                                      (" | " + r["companion_note"]) if r.get("companion_note") else ""))

    if new and not args.dry_run:
        data["bills"] = existing + new
        tmp = bills_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
            f.write("\n")
        os.replace(tmp, bills_path)
    # Safety: existing records must be byte-identical afterwards.
    with open(bills_path, encoding="utf-8") as f:
        after = json.load(f).get("bills", [])
    if json.dumps(after[:len(existing)], sort_keys=True) != before_existing:
        raise SystemExit("Existing bills changed unexpectedly; aborting.")
    print("existing bills preserved: %d | total bills now: %d%s" % (len(existing), len(after), " (dry run)" if args.dry_run else ""))
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a") as f:
            f.write("new_bills=%d\n" % (0 if args.dry_run else len(new)))


if __name__ == "__main__":
    main()
