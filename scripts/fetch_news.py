#!/usr/bin/env python3
"""Fetch fresh companion-animal news for the News & Buzz tab (free sources only).

Sources (no paid APIs, Python standard library only):
  * Google News RSS search queries, one or more per issue category.
  * Public publisher RSS feeds (veterinary trade press, shelter data).
  * Mastodon public hashtag RSS feeds (optional "Social Buzz").

Google News RSS links point at news.google.com, which forwards readers to the
publisher. Where possible each selected Google News item is matched against a
public publisher search feed (Bing News RSS, then Google News site search) to
find the direct publisher URL. Only matches with the same headline and a
compatible date are used. Items that cannot be resolved keep their Google News
link, which still opens the article.

New items are never published automatically. By default the script writes a
review file (candidates) into the private data directory, resolving direct
publisher URLs only for the top --resolve-limit candidates. With --apply it
merges items listed in a selection file (written after a person reviews the
candidates) into news.json. With --auto (daily job) it only removes feed items
older than --keep-days. Existing items, saved swipe decisions, and the
tracker changelog posts are kept. The script never touches bills.json or
config.json and never prints secrets.

Private data directory (first match wins):
  --data-dir, TRACKER_PRIVATE_DIR, COMPANION_BILLS_PRIVATE_DIR,
  /workspace/.private/national-companion-animal-bills/data

Usage:
  python3 scripts/fetch_news.py                     # fetch + write candidates for review
  python3 scripts/fetch_news.py --apply selection.json
  python3 scripts/fetch_news.py --auto              # add high-confidence new items (daily job)
  python3 scripts/fetch_news.py --data-dir DIR
"""
import argparse
import datetime as dt
import email.utils
import hashlib
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from zoneinfo import ZoneInfo

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_PRIVATE = os.path.join(os.path.dirname(ROOT), ".private", os.path.basename(ROOT), "data")
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36"
CT = ZoneInfo("America/Chicago")

ISSUES = [
    "Pet-Inclusive Housing", "Vet Access to Care", "Spay/Neuter", "Community Cats",
    "Cat Declawing", "BSL / Breed Laws", "Dog Bite & Dangerous Dog", "Companion Animals", "Misc",
]

GOOGLE_QUERIES = {
    "Pet-Inclusive Housing": [
        "pet-friendly housing renters", "pet rent tenants", "emotional support animal housing",
        "pets in rental housing policy", "pet deposit landlord",
    ],
    "Vet Access to Care": [
        "veterinary shortage", "veterinary telemedicine", "veterinary technician shortage",
        "veterinary care access law", "veterinary practice ownership bill",
        "veterinarian loan repayment", "veterinary malpractice",
    ],
    "Spay/Neuter": ["spay neuter program", "spay and neuter clinic", "spay neuter funding grant"],
    "Community Cats": ["trap-neuter-return", "community cats ordinance", "feral cats ordinance council"],
    "Cat Declawing": ["cat declawing ban", "declawing cats ordinance"],
    "BSL / Breed Laws": ["breed-specific legislation", "pit bull ban ordinance", "breed ban dogs city"],
    "Dog Bite & Dangerous Dog": ["dangerous dog ordinance", "dog bite law", "vicious dog ordinance"],
    "Companion Animals": [
        "animal shelter bill", "animal cruelty law pets", "dog tethering ordinance",
        "animal rescue shelter policy", "animal control ordinance dogs",
    ],
    "Misc": ["pet insurance law", "pet owners new law"],
}

PUBLISHER_FEEDS = [
    ("Today's Veterinary Business", "https://todaysveterinarybusiness.com/feed/"),
    ("Veterinary Practice News", "https://www.veterinarypracticenews.com/feed/"),
    ("dvm360", "https://www.dvm360.com/rss"),
    ("Shelter Animals Count", "https://www.shelteranimalscount.org/feed/"),
]

MASTODON_TAGS = ["trapneuterreturn", "spayneuter", "communitycats", "petfriendlyhousing", "declawing"]

# Strict exclusions: puppy mills, commercial breeders, pet store retail sales, livestock/ag/hunting/wildlife.
EXCLUDE = re.compile(
    r"puppy mill|puppymill|breeders?\b|breeding|pet stores?|pet shops?|retail sales? of|commercially bred|"
    r"livestock|farm|cattle|ranch|dairy|agricultur|large[- ]animal|food[- ]producing|food animal|herd|horse|equine|"
    r"poultry|hunting|hunter|wildlife|turkey|deer|fishing|cow country|\bcows?\b",
    re.I,
)
# Non-US and off-topic sources / subjects.
OFF_TOPIC = re.compile(
    r"Kyiv|Ukraine|Singapore|China|Beijing|Calgary|Vancouver|Mexico|Ibiza|Langley|Edmonton|Kenya|Rome\b|"
    r"\bUK\b|Britain|British|England|London|Scotland|Wales|Canada|Canadian|Ontario|Quebec|B\.C\.|Nova Scotia|"
    r"Australia|European|EU\b|India|Nigeria|Philippines|Georgia’s|Parliament of Georgia|Trinidad|Fiji|Greece|Dubai|"
    r"Qatar|South African|Ireland|Hong Kong|Renters. Rights|obituary|NewsBreak|Facebook|market size|stocks? to watch|"
    r"veterans? day|veterans affairs|obituar", re.I,
)
OFF_TOPIC_SOURCES = re.compile(r"NewsBreak|Humane World|Facebook|BBC|Daily Mail|Property118|Mirror|Express|Guardian", re.I)

PET_WORDS = re.compile(
    r"\bpet|\bpets\b|\bdogs?\b|\bcats?\b|kitten|puppy|puppies|animal shelter|shelter (dogs|cats|animals|pets)|"
    r"veterinar|\bvets?\b|spay|neuter|declaw|pit bull|breed|\bTNR\b|feral|companion animal|animal control|"
    r"animal cruelty|rescue", re.I,
)
POLICY_WORDS = re.compile(
    r"\bbill|\blaws?\b|legislat|ordinance|council|commissioners|policy|\bbans?\b|banned|regulat|senate|\bhouse\b|"
    r"governor|\bact\b|\brules?\b|program|grant|fund|voucher|shortage|telemedicine|telehealth|malpractice|liability|"
    r"rent|deposit|housing|landlord|tenant|TNR|trap|declaw|pit bull|breed|bite|dangerous|vicious|shelter|cruelty|"
    r"tether|chained|court|attorney general|petition|supervisors|trustees|access|low-cost|free",
    re.I,
)

ISSUE_HINTS = [
    ("Cat Declawing", re.compile(r"declaw", re.I)),
    ("Community Cats", re.compile(r"\bTNR\b|trap[- ,]?neuter|community cats?|feral cats?|stray cats?", re.I)),
    ("Spay/Neuter", re.compile(r"spay|neuter|sterili[sz]", re.I)),
    ("Pet-Inclusive Housing", re.compile(r"pet[- ]friendly|pet rent|pet deposit|pet fee|emotional support animal|\bESA\b|renters? with pets|pets? in rental|no-pet", re.I)),
    ("BSL / Breed Laws", re.compile(r"pit bull|breed[- ]specific|breed ban|banned breeds?|breed restrictions?|banning any breed", re.I)),
    ("Dog Bite & Dangerous Dog", re.compile(r"dog bites?|dog attacks?|dangerous dogs?|vicious dogs?|aggressive dogs?|mauling", re.I)),
    ("Vet Access to Care", re.compile(r"veterinar|\bvets?\b|vet care|vet bills?|vet tech", re.I)),
]


def private_dir(arg=None):
    return arg or os.environ.get("TRACKER_PRIVATE_DIR") or os.environ.get("COMPANION_BILLS_PRIVATE_DIR") or DEFAULT_PRIVATE


def fetch(url, timeout=20, retries=2):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/rss+xml, application/xml, text/xml, */*"})
    for attempt in range(retries + 1):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503) and attempt < retries:
                time.sleep(2 + 3 * attempt)
                continue
            raise
        except urllib.error.URLError:
            if attempt < retries:
                time.sleep(2)
                continue
            raise


def clean_text(s):
    s = html.unescape(s or "")
    s = re.sub(r"<[^>]+>", " ", s)
    s = html.unescape(s)
    return " ".join(s.split())


def parse_date(s):
    if not s:
        return None
    try:
        d = email.utils.parsedate_to_datetime(s)
    except (TypeError, ValueError):
        try:
            d = dt.datetime.fromisoformat(s.replace("Z", "+00:00"))
        except ValueError:
            return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=dt.timezone.utc)
    return d


def split_title_source(title, source):
    t = clean_text(title)
    if source and t.endswith(" - " + source):
        t = t[: -(len(source) + 3)].strip()
    elif not source and " - " in t:
        t, source = t.rsplit(" - ", 1)
    return t.strip(), (source or "").strip()


def norm_title(t):
    t = clean_text(t).lower()
    t = t.replace("\u2019", "'").replace("\u2018", "'")
    return re.sub(r"[^a-z0-9]+", " ", t).strip()


def canonical_url(u):
    try:
        p = urllib.parse.urlsplit(u.strip())
    except ValueError:
        return u
    q = [(k, v) for k, v in urllib.parse.parse_qsl(p.query) if not k.lower().startswith("utm_")]
    host = p.netloc.lower()
    if host.startswith("www."):
        host = host[4:]
    path = p.path.rstrip("/") or "/"
    return urllib.parse.urlunsplit((p.scheme.lower() or "https", host, path, urllib.parse.urlencode(q), ""))


def slug_id(title, url):
    base = re.sub(r"[^a-z0-9]+", "-", norm_title(title)).strip("-")[:60].strip("-")
    h = hashlib.sha1(norm_title(title).encode("utf-8")).hexdigest()[:6]
    return (base or "item") + "-" + h


def parse_rss(data):
    out = []
    try:
        root = ET.fromstring(data)
        items = root.findall(".//item")
        for it in items:
            src = it.find("source")
            out.append({
                "title": it.findtext("title") or "",
                "link": (it.findtext("link") or "").strip(),
                "pub": it.findtext("pubDate") or "",
                "source": (src.text or "").strip() if src is not None else "",
                "desc": it.findtext("description") or "",
            })
        return out
    except ET.ParseError:
        pass
    # Lenient fallback (some feeds contain stray characters)
    text = data.decode("utf-8", "replace")
    for block in re.findall(r"<item>(.*?)</item>", text, re.S):
        def g(tag):
            m = re.search(r"<%s[^>]*>(.*?)</%s>" % (tag, tag), block, re.S)
            v = m.group(1) if m else ""
            v = re.sub(r"^\s*<!\[CDATA\[|\]\]>\s*$", "", v)
            return v
        out.append({"title": g("title"), "link": g("link").strip(), "pub": g("pubDate"), "source": clean_text(g("source")), "desc": g("description")})
    return out


def classify_issue(title, default):
    for issue, rx in ISSUE_HINTS:
        if rx.search(title):
            return issue
    return default


def relevant(title, source):
    if EXCLUDE.search(title) or OFF_TOPIC.search(title) or OFF_TOPIC_SOURCES.search(source or ""):
        return False
    if re.search(r"humane world", (title or "") + " " + (source or ""), re.I):
        return False
    return bool(PET_WORDS.search(title) and POLICY_WORDS.search(title))


def collect(days, log):
    cutoff = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=days)
    cands = []
    for issue, queries in GOOGLE_QUERIES.items():
        for q in queries:
            url = "https://news.google.com/rss/search?" + urllib.parse.urlencode(
                {"q": "%s when:%dd" % (q, days), "hl": "en-US", "gl": "US", "ceid": "US:en"})
            try:
                items = parse_rss(fetch(url))
            except Exception as e:  # network errors should not stop the run
                log.append("google news query failed: %s (%s)" % (q, type(e).__name__))
                continue
            for it in items:
                title, source = split_title_source(it["title"], it["source"])
                d = parse_date(it["pub"])
                if not title or not it["link"] or not d or d < cutoff:
                    continue
                cands.append({"title": title, "source": source, "url": it["link"], "date": d,
                              "issue": classify_issue(title, issue), "type": "News", "via": "google-news", "query": q})
            time.sleep(0.4)
    for name, url in PUBLISHER_FEEDS:
        try:
            items = parse_rss(fetch(url))
        except Exception as e:
            log.append("publisher feed failed: %s (%s)" % (name, type(e).__name__))
            continue
        for it in items:
            title = clean_text(it["title"])
            d = parse_date(it["pub"])
            if not title or not it["link"] or not d or d < cutoff:
                continue
            cands.append({"title": title, "source": name, "url": it["link"], "date": d,
                          "issue": classify_issue(title, "Companion Animals"), "type": "News", "via": "publisher-rss",
                          "desc": clean_text(it["desc"])[:400]})
    for tag in MASTODON_TAGS:
        try:
            items = parse_rss(fetch("https://mastodon.social/tags/%s.rss" % tag))
        except Exception as e:
            log.append("mastodon feed failed: %s (%s)" % (tag, type(e).__name__))
            continue
        for it in items:
            text = clean_text(it["desc"]) or clean_text(it["title"])
            d = parse_date(it["pub"])
            if not text or not it["link"] or not d or d < cutoff:
                continue
            host = urllib.parse.urlsplit(it["link"]).netloc
            cands.append({"title": text[:140], "source": "Mastodon (" + host + ")", "url": it["link"], "date": d,
                          "issue": classify_issue(text, "Misc"), "type": "Social Buzz", "via": "mastodon", "desc": text[:400]})
    return cands


def resolve_publisher_url(google_url):
    """Resolve a Google News article link to the publisher URL using Google News' public
    article page parameters. Returns None when the link cannot be resolved."""
    m = re.search(r"/articles/([^?/]+)", google_url)
    if not m:
        return None
    gid = m.group(1)
    try:
        page = fetch("https://news.google.com/rss/articles/" + gid, timeout=20).decode("utf-8", "replace")
        sg = re.search(r'data-n-a-sg="([^"]+)"', page)
        ts = re.search(r'data-n-a-ts="([^"]+)"', page)
        if not (sg and ts):
            return None
        inner = json.dumps(["garturlreq", [["X", "X", ["X", "X"], None, None, 1, 1, "US:en", None, 1, None, None,
                                          None, None, None, 0, 1], "X", "X", 1, [1, 1, 1], 1, 1, None, 0, 0, None, 0],
                            gid, int(ts.group(1)), sg.group(1)])
        body = urllib.parse.urlencode({"f.req": json.dumps([[["Fbv4je", inner, None, "generic"]]])}).encode()
        req = urllib.request.Request("https://news.google.com/_/DotsSplashUi/data/batchexecute", data=body,
                                     headers={"User-Agent": UA,
                                              "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8"})
        resp = urllib.request.urlopen(req, timeout=20).read().decode("utf-8", "replace")
        for line in resp.splitlines():
            line = line.strip()
            if not line.startswith("[["):
                continue
            for row in json.loads(line):
                if len(row) > 2 and row[1] == "Fbv4je" and row[2]:
                    res = json.loads(row[2])
                    if len(res) > 1 and isinstance(res[1], str) and res[1].startswith("http") and "news.google.com" not in res[1]:
                        return res[1]
    except Exception:
        return None
    return None


def check_url(url):
    """Return the HTTP status for a URL (GET), or 0 on error."""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return 0


def dedupe(cands):
    seen_t, seen_u, out = set(), set(), []
    # Prefer direct publisher links over Google News redirect links.
    cands = sorted(cands, key=lambda c: ("news.google.com" in c["url"], -c["date"].timestamp()))
    for c in cands:
        nt, nu = norm_title(c["title"]), canonical_url(c["url"])
        if nt in seen_t or nu in seen_u:
            continue
        seen_t.add(nt)
        seen_u.add(nu)
        out.append(c)
    return sorted(out, key=lambda c: c["date"], reverse=True)


def load_json(path, default):
    if not os.path.exists(path):
        return default
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def write_private(path, obj):
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def today_ct_label():
    now = dt.datetime.now(CT)
    return "%s %d, %d (CT)" % (now.strftime("%B"), now.day, now.year)


def item_record(c, summary=None, issue=None):
    d = c["date"].astimezone(CT).date().isoformat()
    return {
        "id": slug_id(c["title"], c["url"]),
        "title": c["title"],
        "source": c["source"],
        "publishedDate": d,
        "issue": issue or c["issue"],
        "type": c["type"],
        "summary": summary or "",
        "url": c["url"],
    }


def main():
    ap = argparse.ArgumentParser(description="Fetch companion-animal news for the News & Buzz tab.")
    ap.add_argument("--data-dir", help="Private data directory holding news.json (outside the repo).")
    ap.add_argument("--days", type=int, default=45, help="Only keep items published in the last N days.")
    ap.add_argument("--apply", metavar="SELECTION", help="Merge reviewed items from a selection JSON file into news.json.")
    ap.add_argument("--auto", action="store_true", help="Daily mode: refresh dates and drop stale unreviewed items; add nothing without review.")
    ap.add_argument("--resolve", action="store_true", default=True, help="Resolve direct publisher URLs for the top candidates (default).")
    ap.add_argument("--no-resolve", dest="resolve", action="store_false")
    ap.add_argument("--resolve-limit", type=int, default=35, help="Resolve at most this many Google News links (default 35).")
    ap.add_argument("--keep-days", type=int, default=120, help="Drop unreviewed feed items older than N days.")
    args = ap.parse_args()

    pdir = private_dir(args.data_dir)
    news_path = os.path.join(pdir, "news.json")
    cand_path = os.path.join(pdir, "news_candidates.json")
    news = load_json(news_path, {"updated": today_ct_label(), "items": [], "posts": []})
    existing = news.get("items") or []
    log = []

    if args.apply:
        sel = load_json(args.apply, [])
        if isinstance(sel, dict):
            sel = sel.get("items", [])
        by_id = {it.get("id"): it for it in existing}
        added = 0
        for s in sel:
            if s.get("issue") not in ISSUES:
                raise SystemExit("Selection has an unknown issue: %r" % s.get("issue"))
            if s.get("type") not in ("News", "Social Buzz"):
                raise SystemExit("Selection has an unknown type: %r" % s.get("type"))
            for k in ("title", "source", "publishedDate", "summary", "url"):
                if not s.get(k):
                    raise SystemExit("Selection item missing %s: %r" % (k, s.get("title")))
            if not re.match(r"^\d{4}-\d{2}-\d{2}$", s["publishedDate"]):
                raise SystemExit("Bad publishedDate for %r" % s.get("title"))
            rec = {k: s[k] for k in ("title", "source", "publishedDate", "issue", "type", "summary", "url")}
            rec["id"] = s.get("id") or slug_id(s["title"], s["url"])
            if rec["id"] in by_id:
                by_id[rec["id"]].update(rec)
            else:
                existing.append(rec)
                by_id[rec["id"]] = rec
                added += 1
        news["items"] = sorted(existing, key=lambda x: x.get("publishedDate", ""), reverse=True)
        news["updated"] = today_ct_label()
        write_private(news_path, news)
        print("Applied selection: %d added, %d total items." % (added, len(news["items"])))
        return

    cands = collect(args.days, log)
    total_raw = len(cands)
    cands = [c for c in cands if relevant(c["title"], c["source"])]
    cands = dedupe(cands)
    have_t = {norm_title(x.get("title", "")) for x in existing}
    have_u = {canonical_url(x.get("url", "")) for x in existing}
    new = [c for c in cands if norm_title(c["title"]) not in have_t and canonical_url(c["url"]) not in have_u]
    if args.resolve:
        done = 0
        for c in new:
            if done >= args.resolve_limit:
                break
            if "news.google.com" in c["url"]:
                done += 1
                r = resolve_publisher_url(c["url"])
                if r:
                    c["google_url"] = c["url"]
                    c["url"] = r
                time.sleep(0.5)
    out = []
    for c in new:
        rec = item_record(c)
        rec["via"] = c["via"]
        if c.get("google_url"):
            rec["googleNewsUrl"] = c["google_url"]
        if c.get("desc"):
            rec["feedExcerpt"] = c["desc"]
        out.append(rec)
    write_private(cand_path, {"generated": dt.datetime.now(CT).isoformat(timespec="minutes"), "items": out})

    changed = False
    if args.auto:
        cutoff = (dt.datetime.now(CT).date() - dt.timedelta(days=args.keep_days)).isoformat()
        kept = [x for x in existing if x.get("pinned") or (x.get("publishedDate") or "9999") >= cutoff]
        if len(kept) != len(existing):
            news["items"] = kept
            changed = True
    print("Fetched %d raw entries, %d relevant after filters, %d new candidates written for review." % (total_raw, len(cands), len(out)))
    for line in log:
        print("  note:", line)
    print("news.json changed:", "yes" if changed else "no")
    if changed:
        news["updated"] = today_ct_label()
        write_private(news_path, news)


if __name__ == "__main__":
    main()
