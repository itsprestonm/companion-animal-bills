#!/usr/bin/env python3
"""National Companion Animal Bill Action Tracker - $0 monitor.

Checks free public sources for new or changed companion animal bills, compares
against the last snapshot, and writes a review digest for a human to confirm.
It never edits the bill data and never publishes anything.

Sources (all free):
  Built-in, no API key:
    - GovInfo bulk bill status for the current Congress (official, public)
    - Texas Legislature Online bill history pages (90R pre-files)
    - Florida Senate 2027 bill list
    - Missouri House and Senate 2027 bill lists
    - Arkansas 2027 bill lists (House, Senate, resolutions) on arkleg.state.ar.us
    - Arizona 2027 bill list and bill texts from the official apps.azleg.gov data
  Optional free API keys (expand 50-state automation):
    - OPENSTATES_API_KEY  (Open States API v3, free tier)
    - LEGISCAN_API_KEY    (LegiScan API, free public tier)

Usage:
  python3 scripts/monitor.py            # run a check
  python3 scripts/monitor.py --sources govinfo,texas
"""
import argparse
import datetime as dt
import html
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# Plaintext bill data is kept outside the repo because the published site is encrypted.
PRIVATE_DATA = os.environ.get(
    "COMPANION_BILLS_PRIVATE_DIR",
    os.path.join(os.path.dirname(ROOT), ".private", os.path.basename(ROOT), "data"),
)
STATE_DIR = os.path.join(ROOT, "state")
REVIEW_DIR = os.path.join(ROOT, "reviews")
KEYWORDS = os.path.join(ROOT, "scripts", "keywords.json")
BILLS = os.path.join(PRIVATE_DATA, "bills.json")
CT = ZoneInfo("America/Chicago")
UA = "Mozilla/5.0 (compatible; companion-animal-bill-monitor/1.0)"
CONGRESS = 120  # 120th Congress: 2027-2028


def now_ct():
    return dt.datetime.now(CT)


def fetch(url, data=None, headers=None, timeout=60, retries=2):
    h = {"User-Agent": UA}
    if headers:
        h.update(headers)
    last = None
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, data=data, headers=h)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read().decode("utf-8", "ignore")
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(str(last))


def clean(s):
    s = re.sub(r"<script.*?<\/script>|<style.*?</style>", "", s or "", flags=re.S)
    return html.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", s))).strip()


# ---------------- keyword classification ----------------
def load_keywords():
    with open(KEYWORDS) as f:
        return json.load(f)


def _has(term, text):
    t = re.escape(term.lower())
    return re.search(r"(?<![a-z])" + t + r"(?![a-z])", text) is not None


def classify(text, kw):
    text = (text or "").lower()
    hard = [t for t in kw["exclude"]["hard"] if _has(t, text)]
    if hard:
        return None
    hits = {}
    for c, terms in kw["include"].items():
        found = [t for t in terms if _has(t, text)]
        if found:
            hits[c] = found
    for rule in kw.get("combo_rules", []):
        if all(_has(t, text) for t in rule["all"]):
            hits.setdefault(rule["category"], []).append(" + ".join(rule["all"]))
    if not hits:
        return None
    cats = [c for c in kw["include"].keys() if c in hits]
    livestock = [t for t in kw["exclude"]["livestock_agriculture"] if _has(t, text)]
    review = [t for t in kw.get("soft_review", []) if _has(t, text)]
    return {"categories": cats, "needs_review": bool(livestock or review), "review_terms": livestock + review,
            "issue": suggest_issue(cats, hits, kw)}


GENERAL_CATEGORY = "companion animals and shelter/rescue access"
# General companion-animal terms that point to the Companion Animals tag rather than Misc.
COMPANION_CORE = {
    "companion animal", "companion animals", "animal shelter", "animal shelters", "animal rescue", "shelter animal",
    "releasing agency", "animal control", "service animal", "assistance animal", "emotional support animal",
    "pet food", "animal cruelty", "animal abuse", "tethering", "dog fighting",
}


TNR_TERMS = {"trap-neuter-return", "trap, neuter", "trap neuter return", "tnr", "feral cat", "feral cats",
             "free-roaming cat", "free-roaming cats", "community cat", "community cats"}
# Wording that shows a bill funds or runs spay/neuter or sterilization work.
SPAY_PROGRAM_TERMS = {
    "spay/neuter fund", "spay/neuter grant", "spay/neuter grants", "spay/neuter voucher", "spay/neuter vouchers",
    "spay/neuter program", "spay and neuter program", "spay and neuter fund", "spay and neuter grant",
    "surgical sterilization", "sterilization grant", "sterilization grants", "sterilization fund",
    "sterilization program", "sterilization programs", "sterilization operations", "sterilization voucher",
    "animal sterilization", "pet sterilization", "dog and cat sterilization", "sterilization of dogs and cats",
    "sterilization of dogs", "sterilization of cats", "sterilization of animals", "sterilization of pets",
    "animal population control", "animal population control fund", "animal population control program",
}


def _is_spay_program(hits):
    sn = hits.get("spay/neuter", [])
    if set(sn) & SPAY_PROGRAM_TERMS:
        return True
    # Combo hits look like "sterilization + dogs" or "license plate + spay".
    return any(" + " in h for h in sn)


def suggest_issue(cats, hits, kw):
    """Pick one site issue tag. Specific buckets win; general pet bills go to Companion Animals or Misc."""
    labels = kw.get("issue_labels", {})
    # Bills creating a state office, department, bureau, commission, board, or agency for animal welfare.
    if "state animal agencies" in cats:
        return labels.get("state animal agencies", "State Animal Agencies")
    for c in ["dog bite and dangerous dogs", "breed-specific legislation", "cat declawing"]:
        if c in cats:
            # Housing breed or weight limits stay with pet-inclusive housing unless the bill is about dog bites.
            if c == "breed-specific legislation" and "pet-inclusive housing" in cats:
                return labels.get("pet-inclusive housing", "Pet-Inclusive Housing")
            return labels.get(c, c)
    # Spay/neuter grants, funds, vouchers, programs, and dog and cat sterilization bills go to Spay/Neuter.
    # Pure TNR, feral, and community cat bills stay with Community Cats.
    if "spay/neuter" in cats:
        community_hits = set(hits.get("community cats", []))
        tnr_like = bool(community_hits & TNR_TERMS)
        if _is_spay_program(hits) or not tnr_like:
            return labels.get("spay/neuter", "Spay/Neuter")
    for c in ["community cats", "pet-inclusive housing", "veterinary access to care"]:
        if c in cats:
            return labels.get(c, c)
    general = set(hits.get(GENERAL_CATEGORY, []))
    if general & COMPANION_CORE:
        return labels.get("companion animals", "Companion Animals")
    return labels.get("misc", "Misc")


# ---------------- sources ----------------
def src_govinfo(log):
    """Recently published Congressional bills from the GovInfo RSS feed (official, no key)."""
    out = []
    kw = load_keywords()
    try:
        rss = fetch("https://www.govinfo.gov/rss/bills.xml")
    except Exception as e:  # noqa: BLE001
        log.append("govinfo rss failed: %s" % e)
        return out
    items = re.findall(r"<item>(.*?)</item>", rss, re.S)
    log.append("govinfo rss: %d recent bill texts" % len(items))
    label = {"hr": "H.R.", "s": "S.", "hres": "H. Res.", "sres": "S. Res.", "hjres": "H.J. Res.", "sjres": "S.J. Res."}
    slug = {"hr": "house-bill", "s": "senate-bill", "hres": "house-resolution", "sres": "senate-resolution",
            "hjres": "house-joint-resolution", "sjres": "senate-joint-resolution"}
    seen = set()
    for it in items:
        g = re.search(r"BILLS-(\d+)([a-z]+)(\d+)([a-z]+)", it)
        if not g:
            continue
        cong, ty, num = int(g.group(1)), g.group(2), g.group(3)
        if cong < CONGRESS or ty not in label or (ty, num) in seen:
            continue
        seen.add((ty, num))
        try:
            x = fetch("https://www.govinfo.gov/bulkdata/BILLSTATUS/%d/%s/BILLSTATUS-%d%s%s.xml" % (cong, ty, cong, ty, num), retries=1)
        except Exception:  # noqa: BLE001
            x = ""
        titles = [html.unescape(t) for t in re.findall(r"<title>(.*?)</title>", x, re.S)]
        ti = clean(re.search(r"<title>(.*?)</title>", it, re.S).group(1))
        blob = " ".join(titles) or ti
        if not classify(blob, kw):
            continue
        dated = [(d, clean(tx)) for d, tx in re.findall(r"<actionDate>(.*?)</actionDate>\s*(?:<text>(.*?)</text>)?", x, re.S) if tx and tx.strip()]
        status = " ".join(sorted(dated)[-1]) if dated else ""
        sponsors = re.findall(r"<sponsors>.*?<fullName>(.*?)</fullName>", x, re.S)
        short = titles[0] if titles else ti
        number = "%s %s" % (label[ty], num)
        out.append({"key": "Federal " + number, "jurisdiction": "Federal", "number": number, "title": short[:300],
                    "status": status, "sponsor": sponsors[0] if sponsors else "", "match_text": blob[:1000],
                    "url": "https://www.congress.gov/bill/%dth-congress/%s/%s" % (cong, slug[ty], num)})
    log.append("govinfo: %d matching bills" % len(out))
    return out


def src_texas(log):
    out = []
    kw = load_keywords()
    # Texas bill text/history is public on capitol.texas.gov. Scan bill numbers in ranges.
    ranges = [("HB", 1, 2500), ("SB", 1, 1200)]
    misses = 0
    for pre, lo, hi in ranges:
        misses = 0
        for n in range(lo, hi + 1):
            b = "%s%d" % (pre, n)
            try:
                page = fetch("https://capitol.texas.gov/BillLookup/History.aspx?LegSess=90R&Bill=%s" % b, retries=1, timeout=30)
            except Exception:
                misses += 1
                if misses > 150:
                    break
                continue
            c = clean(page)
            m = re.search(r"Caption Text:\s*(.*?)\s*(?:Author:|Sponsor:|Subjects:|Actions are)", c)
            if not m:
                misses += 1
                if misses > 150:
                    break
                continue
            misses = 0
            cap = m.group(1).strip()
            if not classify(cap, kw):
                continue
            au = re.search(r"(?:Author|Sponsor):\s*(.*?)\s*(?:Coauthor|Cosponsor|Subjects:|Actions)", c)
            la = re.search(r"Last Action:\s*(.*?)\s*(?:Council Document|Caption)", c)
            out.append({"key": "Texas " + pre + " " + str(n), "jurisdiction": "Texas", "number": pre + " " + str(n),
                        "title": cap, "status": la.group(1).strip() if la else "", "sponsor": au.group(1).strip() if au else "",
                        "url": "https://capitol.texas.gov/BillLookup/History.aspx?LegSess=90R&Bill=%s" % b})
    log.append("texas: %d matching bills" % len(out))
    return out


def src_florida(log):
    out = []
    kw = load_keywords()
    for p in range(1, 60):
        u = ("https://www.flsenate.gov/Session/Bills/2027?LegislativeSessionTitle=2027&Chamber=both&SearchOnlyCurrentVersion=True"
             "&IsIncludeAmendments=False&IsFirstReference=True&PageNumber=%d&ExpandedView=False&TermYearRange=2026-2028" % p)
        try:
            page = fetch(u, retries=1)
        except Exception as e:  # noqa: BLE001
            log.append("florida page %d failed: %s" % (p, e))
            break
        rows = []
        for row in re.findall(r"<tr[^>]*>(.*?)</tr>", page, re.S):
            links = re.findall(r'href="(/Session/Bill/2027/[^"]+)"', row)
            if links:
                rows.append((clean(row), links[0]))
        if not rows:
            break
        for txt, link in rows:
            m = re.match(r"((?:SB|HB|SJR|HJR|SR|HR|SCR|HCR|SPB)\s*\d+)\s+(.*?)\s+(Sen\.|Rep\.)\s+(.*?)\s+Last Action:\s*(.*)$", txt)
            if not m:
                continue
            if not classify(m.group(2), kw):
                continue
            out.append({"key": "Florida " + m.group(1), "jurisdiction": "Florida", "number": m.group(1), "title": m.group(2),
                        "status": m.group(5), "sponsor": m.group(3) + " " + m.group(4), "url": "https://www.flsenate.gov" + link})
    log.append("florida: %d matching bills" % len(out))
    return out


def src_missouri(log):
    out = []
    kw = load_keywords()
    try:
        page = fetch("https://house.mo.gov/billlist.aspx?year=2027&code=R")
        parts = re.split(r'(?=<td[^>]*class="reportbillinfo")', page)
        # bill info cells and long titles are in separate cells; pair sequentially
        infos = re.findall(r'class="reportbillinfo">(.*?)</td>', page, re.S)
        titles = re.findall(r'class="reportlongtitle">(.*?)</tr>', page, re.S)
        text = page
        pairs = []
        chunks = re.split(r'class="reportbillinfo"', text)[1:]
        for idx, ch in enumerate(chunks):
            bid = re.search(r'Bill\.aspx\?bill=([A-Z]+\d+)', ch)
            lt = re.search(r'class="reportlongtitle">(.*?)</tr>', ch, re.S)
            if not lt and idx + 1 < len(chunks):
                lt = re.search(r'class="reportlongtitle">(.*?)</tr>', chunks[idx + 1], re.S)
            if bid and lt:
                pairs.append((bid.group(1), lt.group(1)))
        for bid, lt in pairs:
            title = clean(lt)
            title = re.sub(r"^\S+\s+-\s+", "", title)
            if not classify(title, kw):
                continue
            num = re.sub(r"([A-Z]+)(\d+)", r"\1 \2", bid)
            out.append({"key": "Missouri " + num, "jurisdiction": "Missouri", "number": num, "title": title, "status": "Listed on 2027 House bill list",
                        "sponsor": "", "url": "https://house.mo.gov/Bill.aspx?bill=%s&year=2027&code=R" % bid})
        log.append("missouri house: %d bills parsed, %d matching" % (len(pairs), sum(1 for b in out if "house.mo.gov" in b["url"])))
    except Exception as e:  # noqa: BLE001
        log.append("missouri house failed: %s" % e)
    sen_parsed = 0
    sen_before = len(out)
    try:
        page = fetch("https://www.senate.mo.gov/BillTracking/Bills/BillList?year=2027&session=R")
        for card in re.split(r'<div class="card', page)[1:]:
            c = clean(card)
            m = re.match(r"\S*\s*((?:SB|SJR|SCR|SR)\s*\d+)\s+Sponsor:\s*(.*?)\s+(.*?)\s+Actions", c)
            if not m:
                continue
            sen_parsed += 1
            sponsor, title = m.group(2), m.group(3)
            vm = re.search(r"\b(Creates|Modifies|Authorizes|Establishes|Regulates|Provides|Prohibits|Requires|Repeals|Enacts|Changes|Revises|Allows|Relating|Places|Increases|Sets|Adds|Removes)\b", title)
            if vm and vm.start() > 0:
                sponsor = (sponsor + " " + title[:vm.start()]).strip()
                title = title[vm.start():]
            if not classify(title, kw):
                continue
            link = re.search(r'href="(https://www\.senate\.mo\.gov/BillTracking/Bills/BillInformation[^"]+)"', card)
            out.append({"key": "Missouri " + m.group(1), "jurisdiction": "Missouri", "number": m.group(1), "title": title,
                        "status": "Listed on 2027 Senate bill list", "sponsor": sponsor,
                        "url": html.unescape(link.group(1)) if link else "https://www.senate.mo.gov/BillTracking/Bills/BillList?year=2027&session=R"})
        log.append("missouri senate: %d bills parsed, %d matching" % (sen_parsed, len(out) - sen_before))
    except Exception as e:  # noqa: BLE001
        log.append("missouri senate failed: %s" % e)
    log.append("missouri: %d matching bills" % len(out))
    return out


def src_arkansas(log):
    """Arkansas 2027 bill lists (official, no key). Pages are paginated 20 per page."""
    out = []
    kw = load_keywords()
    sess = "2027%2F2027R"
    parsed = 0
    for typ in ["HB", "SB", "HJR", "SJR", "HCR", "SCR", "HR", "SR"]:
        start = 0
        seen = set()
        while start < 5000:
            try:
                page = fetch("https://arkleg.state.ar.us/Bills/ViewBills?start=%d&type=%s&ddBienniumSession=%s" % (start, typ, sess), retries=2)
            except Exception as e:  # noqa: BLE001
                if start == 0 and typ in ("HJR", "SJR", "HCR", "SCR", "HR", "SR"):
                    break
                log.append("arkansas %s page %d failed: %s" % (typ, start, e))
                break
            text = clean(page)
            entries = text.split("BILL: ")[1:]
            fresh = 0
            for ent in entries:
                m = re.match(r"([A-Z]+\d+)\s+[A-Z]+\d+\s+Sponsor:\s*(.*?)\s+(.*?)\s+Bill Status", ent)
                if not m or m.group(1) in seen:
                    continue
                seen.add(m.group(1))
                fresh += 1
                parsed += 1
                bid, sponsor, title = m.group(1), m.group(2), m.group(3)
                if not classify(title, kw):
                    continue
                num = re.sub(r"([A-Z]+)(\d+)", r"\1 \2", bid)
                out.append({"key": "Arkansas " + num, "jurisdiction": "Arkansas", "number": num, "title": title,
                            "status": "Listed on 2027 Arkansas bill list", "sponsor": sponsor,
                            "url": "https://arkleg.state.ar.us/Bills/Detail?id=%s&ddBienniumSession=%s" % (bid, sess)})
            if not fresh or len(entries) < 20:
                break
            start += 20
    log.append("arkansas: %d bills parsed, %d matching" % (parsed, len(out)))
    return out


def src_arizona(log):
    """Arizona bill list from the official apps.azleg.gov JSON used by the public bill site.
    Titles are short, so the introduced bill text is also checked for veterinary terms."""
    out = []
    kw = load_keywords()
    try:
        sessions = json.loads(fetch("https://apps.azleg.gov/api/Session/"))
        sess = [x for x in sessions if str(x.get("Name", "")).startswith("2027")]
        sid = sess[0]["SessionId"] if sess else 131
        bills = json.loads(fetch("https://apps.azleg.gov/api/Bill/?sessionId=%d" % sid)).get("ListItems", [])
    except Exception as e:  # noqa: BLE001
        log.append("arizona failed: %s" % e)
        return out
    checked_text = 0
    for b in bills:
        num = b.get("Number", "")
        title = b.get("NOWTitle") or b.get("ShortTitle") or ""
        hit = classify(title, kw)
        matched_by_text = False
        if not hit:
            body = ""
            for suf in ("P", "I"):
                try:
                    body = clean(fetch("https://www.azleg.gov/legtext/58leg/1R/bills/%s%s.htm" % (num, suf), retries=0, timeout=30))
                    break
                except Exception:  # noqa: BLE001
                    continue
            if body:
                checked_text += 1
                # Only veterinary terms in the text count, so unrelated bills that mention pets in passing are not flagged.
                if re.search(r"veterinar(ian|y|ians)", body, re.I) and classify(title + " veterinarian", kw):
                    hit = True
                    matched_by_text = True
        if not hit:
            continue
        pretty = re.sub(r"([A-Z]+)(\d+)", r"\1 \2", num)
        intro = b.get("DateIntroduced", "")
        out.append({"key": "Arizona " + pretty, "jurisdiction": "Arizona", "number": pretty,
                    "title": title + (" [veterinary terms in bill text]" if matched_by_text else ""),
                    "status": ("Introduced or prefiled %s" % intro) if intro else "", "sponsor": b.get("PrimarySponsorName") or "",
                    "url": "https://apps.azleg.gov/BillStatus/BillOverview/%s" % b.get("BillId")})
    log.append("arizona: %d bills parsed, %d texts checked, %d matching" % (len(bills), checked_text, len(out)))
    return out


def src_openstates(log):
    key = os.environ.get("OPENSTATES_API_KEY")
    if not key:
        log.append("openstates: skipped (no OPENSTATES_API_KEY)")
        return []
    out = []
    kw = load_keywords()
    queries = ["animal", "pet", "dog", "cat", "veterinary", "veterinarian", "veterinary technician", "veterinary malpractice", "veterinary telemedicine", "declaw", "breed", "dog bite", "dangerous dog", "vicious dog", "spay", "neuter", "spay neuter", "sterilization", "animal population control"]
    seen = set()
    for q in queries:
        page = 1
        while page <= 5:
            params = urllib.parse.urlencode({"q": q, "sort": "updated_desc", "per_page": 20, "page": page, "include": "sponsorships"})
            try:
                data = json.loads(fetch("https://v3.openstates.org/bills?" + params, headers={"X-API-KEY": key}, retries=1))
            except Exception as e:  # noqa: BLE001
                log.append("openstates query %s failed: %s" % (q, e))
                break
            for b in data.get("results", []):
                bid = b.get("id")
                if bid in seen:
                    continue
                seen.add(bid)
                title = b.get("title", "")
                if not classify(title, kw):
                    continue
                jur = (b.get("jurisdiction") or {}).get("name", "")
                sp = [s.get("name") for s in b.get("sponsorships", []) if s.get("primary")]
                out.append({"key": "%s %s" % (jur, b.get("identifier")), "jurisdiction": jur, "number": b.get("identifier"),
                            "title": title, "status": "%s %s" % (b.get("latest_action_date", ""), b.get("latest_action_description", "")),
                            "sponsor": ", ".join(sp), "url": b.get("openstates_url", "")})
            pg = data.get("pagination", {})
            if page >= (pg.get("max_page") or 1):
                break
            page += 1
    log.append("openstates: %d matching bills" % len(out))
    return out


def src_legiscan(log):
    key = os.environ.get("LEGISCAN_API_KEY")
    if not key:
        log.append("legiscan: skipped (no LEGISCAN_API_KEY)")
        return []
    out = []
    kw = load_keywords()
    for q in ["companion animal", "pet", "veterinary", "veterinarian", "veterinary technician", "veterinary malpractice", "veterinary telemedicine", "declaw", "community cats", "breed specific", "dog bite", "dangerous dog", "vicious dog", "spay", "neuter", "spay neuter", "sterilization", "animal population control"]:
        params = urllib.parse.urlencode({"key": key, "op": "getSearchRaw", "state": "ALL", "query": q, "year": 2})
        try:
            data = json.loads(fetch("https://api.legiscan.com/?" + params, retries=1))
        except Exception as e:  # noqa: BLE001
            log.append("legiscan query %s failed: %s" % (q, e))
            continue
        res = data.get("searchresult", {})
        for k, b in res.items():
            if k == "summary" or not isinstance(b, dict):
                continue
            title = b.get("title", "")
            if not classify(title, kw):
                continue
            out.append({"key": "legiscan %s" % b.get("bill_id"), "jurisdiction": b.get("state", ""), "number": b.get("bill_number"),
                        "title": title, "status": b.get("last_action_date", "") + " " + b.get("last_action", ""), "sponsor": "",
                        "url": b.get("url", "")})
    log.append("legiscan: %d matching bills" % len(out))
    return out


SOURCES = {"govinfo": src_govinfo, "texas": src_texas, "florida": src_florida, "missouri": src_missouri,
           "arkansas": src_arkansas, "arizona": src_arizona,
           "openstates": src_openstates, "legiscan": src_legiscan}


def tracked_numbers():
    try:
        with open(BILLS) as f:
            d = json.load(f)
        return {(b.get("jurisdiction", "") + " " + b.get("number", "")).lower() for b in d.get("bills", [])}
    except Exception:  # noqa: BLE001
        return set()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sources", default="govinfo,florida,missouri,openstates,legiscan")
    args = ap.parse_args()
    os.makedirs(STATE_DIR, exist_ok=True)
    os.makedirs(REVIEW_DIR, exist_ok=True)
    kw = load_keywords()
    log = []
    found = {}
    for name in [s.strip() for s in args.sources.split(",") if s.strip()]:
        fn = SOURCES.get(name)
        if not fn:
            log.append("unknown source " + name)
            continue
        try:
            for b in fn(log):
                c = classify(b["title"] + " " + b.get("match_text", ""), kw)
                if not c:
                    continue
                b["categories"] = c["categories"]
                b["issue"] = c["issue"]
                b["needs_review"] = c["needs_review"]
                b["review_terms"] = c["review_terms"]
                found[b["key"]] = b
        except Exception as e:  # noqa: BLE001
            log.append("%s failed: %s" % (name, e))

    snap_path = os.path.join(STATE_DIR, "snapshot.json")
    prev = {}
    if os.path.exists(snap_path):
        with open(snap_path) as f:
            prev = json.load(f).get("bills", {})
    new = [b for k, b in found.items() if k not in prev]
    changed = [b for k, b in found.items() if k in prev and prev[k].get("status") != b.get("status")]
    tracked = tracked_numbers()

    stamp = now_ct()
    tag = stamp.strftime("%Y-%m-%d_%H%M")
    if os.path.exists(snap_path):
        os.replace(snap_path, os.path.join(STATE_DIR, "snapshot_prev.json"))
    merged = dict(prev)
    merged.update(found)
    with open(snap_path, "w") as f:
        json.dump({"generated_ct": stamp.strftime("%B %d, %Y %I:%M %p CT"), "bills": merged}, f, indent=2)

    lines = ["# National Companion Animal Bill Monitor digest", "",
             "Run: %s" % stamp.strftime("%B %d, %Y %I:%M %p CT"), "",
             "Nothing here is published. Review, confirm with the owner, then update the private bills.json by hand and re-run scripts/crypto_data.py encrypt.", "",
             "Sources:"] + ["- " + l for l in log] + ["",
             "## New matching bills (%d)" % len(new), ""]
    for b in sorted(new, key=lambda x: x["key"]):
        flag = " (already on site)" if (b["jurisdiction"] + " " + b["number"]).lower() in tracked else ""
        rv = " [needs review: %s]" % ", ".join(b["review_terms"]) if b.get("needs_review") else ""
        lines.append("- **%s**%s%s: %s | %s | suggested issue: %s | matched: %s | %s" % (b["key"], flag, rv, b["title"], b.get("status", ""), b.get("issue", ""), ", ".join(b["categories"]), b.get("url", "")))
    lines += ["", "## Changed status (%d)" % len(changed), ""]
    for b in sorted(changed, key=lambda x: x["key"]):
        lines.append("- **%s**: %s | now: %s | %s" % (b["key"], b["title"], b.get("status", ""), b.get("url", "")))
    digest = os.path.join(REVIEW_DIR, "digest_%s.md" % tag)
    with open(digest, "w") as f:
        f.write("\n".join(lines) + "\n")
    with open(os.path.join(REVIEW_DIR, "changes_%s.json" % tag), "w") as f:
        json.dump({"new": new, "changed": changed, "log": log}, f, indent=2)
    print("\n".join(log))
    print("matched: %d | new: %d | changed: %d" % (len(found), len(new), len(changed)))
    print("digest:", digest)


if __name__ == "__main__":
    main()
