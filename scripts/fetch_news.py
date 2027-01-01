#!/usr/bin/env python3
"""Fetch fresh companion-animal news for the News & Buzz tab (free sources only).

Sources (no paid APIs, Python standard library only):
  * Google News RSS search queries, one or more per issue category.
  * GDELT DOC 2.0 supplemental US English news (automatic daily mode).
  * Public publisher RSS feeds (veterinary trade press, shelter data).
  * Mastodon public hashtag RSS feeds (optional "Social Buzz").

Google News RSS links point at news.google.com, which forwards readers to the
publisher. Where possible each selected Google News item is matched against a
public publisher search feed (Bing News RSS, then Google News site search) to
find the direct publisher URL. Only matches with the same headline and a
compatible date are used. Items that cannot be resolved keep their Google News
link, which still opens the article.

Default mode writes a review file (candidates) into the private data directory,
resolving direct publisher URLs only for the top --resolve-limit candidates.
With --apply it merges items listed in a selection file (written after a person
reviews the candidates) into news.json.

Daily mode (--auto) inserts the highest-signal new filtered items straight into
news.json (they appear in Needs Review on the site), adds at most --max-add
items per run, resolves at most --resolve-limit Google News links, and prunes
feed-added items older than --keep-days (default 60). Existing items keep their
ids and metadata; if a feed item cannot be resolved to a direct publisher URL,
or has no usable feed date, it is left out rather than guessed. config.json is only read when
the feed nears capacity. news.json is rewritten only when items
were added or pruned, and the script prints "news.json changed: yes" or
"news.json changed: no". Existing items, saved swipe decisions, and the
tracker changelog posts are kept. The automatic refresh also updates related-news metadata in bills.json.
The script never prints secrets.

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

import gdelt_news
import cluster_news
import watch_feeds
from zoneinfo import ZoneInfo

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_PRIVATE = os.path.join(os.path.dirname(ROOT), ".private", os.path.basename(ROOT), "data")
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36"
CT = ZoneInfo("America/Chicago")

ISSUES = [
    "Pet-Inclusive Housing", "Vet Access to Care", "Spay/Neuter", "Community Cats",
    "Cat Declawing", "BSL / Breed Laws", "Dog Bite & Dangerous Dog", "Companion Animals",
    "State Animal Agencies", "Misc",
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
    "State Animal Agencies": [
        '"office of animal welfare" state bill',
        '"office of animal protection" bill legislature',
        '"department of animal welfare" OR "bureau of animal welfare" bill',
        '"animal welfare commission" OR "animal protection commission" state bill',
        '"state animal welfare agency" OR "companion animal board" bill',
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
    r"puppy mill|puppymill|breeders?\b|breeding|pet stores?|pet shops?|retail sales?|retailers?|pet sales|sales of (dogs|cats|pets)|commercially bred|"
    r"livestock|farm|cattle|ranch|dairy|agricultur|large[- ]animal|food[- ]producing|food animal|herd|horse|equine|"
    r"poultry|hunting|hunter|wildlife|turkey|deer|fishing|cow country|\bcows?\b",
    re.I,
)
# Non-US and off-topic sources / subjects.
OFF_TOPIC = re.compile(
    r"Kyiv|Ukraine|Singapore|China|Beijing|Calgary|Vancouver|Mexico|Ibiza|Langley|Edmonton|Kenya|Rome\b|"
    r"AFCD|Hong Kong|Papuashvili|Tbilisi|Georgian|\bGeorgia(?:'s|’s)? (?:toughened|to jail|passes|passed) |stray dogs in Georgia|hemp|cannabi|CBD|\bGeorgia(?:'s|’s)? (?:toughened|to jail)|"
    r"\bUK\b|Britain|British|England|London|Scotland|Wales|Canada|Canadian|Ontario|Quebec|B\.C\.|Nova Scotia|"
    r"Australia|European|EU\b|India|Nigeria|Philippines|Georgia’s|Parliament of Georgia|Trinidad|Fiji|Greece|Dubai|"
    r"Qatar|South African|Ireland|Hong Kong|Renters. Rights|obituary|NewsBreak|Facebook|market size|stocks? to watch|"
    r"veterans? day|veterans affairs|obituar", re.I,
)
# Extra noise for automatically added items: opinion pieces, market reports, listicles, sponsored posts.
AUTO_NOISE = re.compile(
    r"poll\b|sharks?\b|raccoons?|exotic pets?|house fire|die after|dies after|killed in|petition|change\.org|house of horrors|rooster|hurricane katrina|years ago|anniversary|history of|fundraiser|raffle|gala|giveaway|contest|"
    r"\bopinion\b|editorial|\bmarket\b|forecast|\bCAGR\b|stocks?\b|review:|best pet insurance|"
    r"sponsored|press release|webinar|podcast|horoscope|recipe|\bvs\.?\b|coupon|\bdeals?\b|gift guide|"
    r"newsletter|obituar|weekly roundup|calendar", re.I)
NON_US_SOURCE = re.compile(
    r"\.co\.uk|\.uk\b|\.com\.au|\.ca\b|Brockville|Recorder and Times|Pet Gazette|Meduza|JAMnews|OC Media|SOVA|1TV|Civil.ge|Agenda.ge|"
    r"CBC|CTV|Global News|Toronto|Vancouver|Calgary|Montreal|BBC|Guardian|Telegraph|Independent\b|"
    r"Sky News|Mirror|Express|Mail Online|Daily Mail|Irish|Australia|Sydney|Melbourne|NZ|India|Times of India|"
    r"Philippine|Manila|China Daily|Kyiv|Georgia Today|Jamaica|Trinidad|South China|Straits Times", re.I)
STRONG_POLICY = re.compile(
    r"\bbills?\b|\blaws?\b|legislat\w*|ordinance|council|commissioners|supervisors|policy|\bbans?\b|banned|"
    r"regulat\w*|senate|\bhouse\b|governor|\bact\b|\brules?\b|grant|fund\w*|voucher|program|shortage|"
    r"telehealth|telemedicine|malpractice|liability|passes|passed|approves?|approved|vote[sd]?|proposal|proposed", re.I)

OFF_TOPIC_SOURCES = re.compile(r"NewsBreak|Humane World|Facebook|BBC|Daily Mail|Property118|Mirror|Express|Guardian", re.I)

PET_WORDS = re.compile(
    r"\bpet|\bpets\b|\bdogs?\b|\bcats?\b|kitten|puppy|puppies|animal shelter|shelter (dogs|cats|animals|pets)|"
    r"veterinar|\bvets?\b|spay|neuter|declaw|pit bull|breed|\bTNR\b|feral|companion animal|animal control|"
    r"animal cruelty|rescue|animal welfare|animal protection", re.I,
)
POLICY_WORDS = re.compile(
    r"\bbill|\blaws?\b|legislat|ordinance|council|commissioners|policy|\bbans?\b|banned|regulat|senate|\bhouse\b|"
    r"governor|\bact\b|\brules?\b|program|grant|fund|voucher|shortage|telemedicine|telehealth|malpractice|liability|"
    r"rent|deposit|housing|landlord|tenant|TNR|trap|declaw|pit bull|breed|bite|dangerous|vicious|shelter|cruelty|"
    r"tether|chained|court|attorney general|petition|supervisors|trustees|access|low-cost|free",
    re.I,
)

ISSUE_HINTS = [
    ("State Animal Agencies", re.compile(
        r"office of animal (welfare|protection)|department of animal (welfare|protection)|"
        r"bureau of animal (welfare|protection)|animal (welfare|protection) (agency|commission|office|board)|"
        r"companion animal (board|commission)|commissioner of animal welfare|division of animal welfare|"
        r"state animal welfare agency", re.I)),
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


SPECIFIC_DEFAULTS = {"Community Cats", "Spay/Neuter", "Cat Declawing", "BSL / Breed Laws",
                     "Dog Bite & Dangerous Dog", "Pet-Inclusive Housing", "Vet Access to Care",
                     "State Animal Agencies"}


def classify_issue(title, default):
    for issue, rx in ISSUE_HINTS:
        if rx.search(title):
            return issue
    if default in SPECIFIC_DEFAULTS:
        return "Companion Animals"
    return default


def relevant(title, source):
    if EXCLUDE.search(title) or OFF_TOPIC.search(title) or OFF_TOPIC_SOURCES.search(source or ""):
        return False
    if re.search(r"humane world", (title or "") + " " + (source or ""), re.I):
        return False
    return bool(PET_WORDS.search(title) and POLICY_WORDS.search(title))


def collect(days, log):
    from concurrent.futures import ThreadPoolExecutor
    cutoff = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=days)
    jobs = []
    for issue, queries in GOOGLE_QUERIES.items():
        for q in queries:
            url = "https://news.google.com/rss/search?" + urllib.parse.urlencode(
                {"q": "%s when:%dd" % (q, days), "hl": "en-US", "gl": "US", "ceid": "US:en"})
            jobs.append(("google", issue, q, url))
    for name, url in PUBLISHER_FEEDS:
        jobs.append(("publisher", "Companion Animals", name, url))
    for tag in MASTODON_TAGS:
        jobs.append(("mastodon", "Misc", tag, "https://mastodon.social/tags/%s.rss" % tag))

    def run(job):
        kind, issue, label, url = job
        try:
            return job, parse_rss(fetch(url)), None
        except Exception as e:  # network errors should not stop the run
            return job, [], type(e).__name__

    cands = []
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(run, jobs))
    for (kind, issue, label, url), items, err in results:
        if err:
            log.append("%s feed failed: %s (%s)" % (kind, label, err))
            continue
        for it in items:
            d = parse_date(it["pub"])
            if not d or d < cutoff or not it["link"]:
                continue
            if kind == "google":
                title, source = split_title_source(it["title"], it["source"])
                if not title:
                    continue
                cands.append({"title": title, "source": source, "url": it["link"], "date": d,
                              "issue": classify_issue(title, issue), "type": "News", "via": "google-news", "query": label})
            elif kind == "publisher":
                title = clean_text(it["title"])
                if not title:
                    continue
                cands.append({"title": title, "source": label, "url": it["link"], "date": d,
                              "issue": classify_issue(title, issue), "type": "News", "via": "publisher-rss",
                              "desc": clean_text(it["desc"])[:600]})
            else:
                text = clean_text(it["desc"]) or clean_text(it["title"])
                if not text:
                    continue
                host = urllib.parse.urlsplit(it["link"]).netloc
                cands.append({"title": text[:140], "source": "Mastodon (" + host + ")", "url": it["link"], "date": d,
                              "issue": classify_issue(text, "Misc"), "type": "Social Buzz", "via": "mastodon",
                              "desc": text[:600]})
    return cands


def feed_summary(c):
    """Plain-language summary built only from feed text: the publisher excerpt when the feed
    provides one, otherwise the headline itself. No facts are added."""
    desc = c.get("desc") or ""
    desc = re.sub(r"The post .*? appeared first on .*?\.?$", "", desc).strip()
    title = c["title"].strip()
    if desc and c["via"] == "publisher-rss":
        if norm_title(desc).startswith(norm_title(title)):
            desc = desc[len(title):].strip(" -:.|")
        sentences = re.split(r"(?<=[.!?])\s+", desc)
        out = ""
        for sent in sentences:
            if not sent:
                continue
            if out and len(out) + len(sent) > 320:
                break
            out = (out + " " + sent).strip()
            if len(out) > 120 and len(re.findall(r"[.!?](\s|$)", out)) >= 2:
                break
        if len(out) >= 40:
            return out.replace("\u2014", ", ").replace("\u2013", "-")
    base = title if re.search(r"[.!?]$", title) else title + "."
    return base.replace("\u2014", ", ").replace("\u2013", "-")


def auto_ok(c):
    title, source = c["title"], c.get("source") or ""
    if c["via"] == "mastodon":
        return False  # social posts are not auto-added; they are too noisy without review
    if AUTO_NOISE.search(title) or NON_US_SOURCE.search(source):
        return False
    if re.search(r"£|€|pence|quid", title):
        return False
    letters = [ch for ch in (title + source) if ch.isalpha()]
    if letters and sum(1 for ch in letters if ord(ch) > 0x24F) / len(letters) > 0.2:
        return False
    if not STRONG_POLICY.search(title):
        return False
    # "vets" often means veterans; require an animal context in that case.
    if re.search(r"\bvets\b", title, re.I) and not re.search(
            r"veterinar|animal|\bpets?\b|\bdogs?\b|\bcats?\b|clinic|care act", title, re.I):
        return False
    return True


AUTO_MIN_SCORE = 5.0


def auto_score(c):
    title = c["title"]
    score = 0.0
    score += 2.0 * len(set(m.lower() for m in STRONG_POLICY.findall(title)))
    if c["via"] == "publisher-rss":
        score += 1.0
    if c.get("issue") != "Misc":
        score += 0.5
    age_days = (dt.datetime.now(dt.timezone.utc) - c["date"]).total_seconds() / 86400
    score += max(0.0, 3.0 - age_days / 5.0)
    return score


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


STOPWORDS = set("""a an the and or of to in on for with at by from as is are was were be been it its this that these those
new news says say said after before over into about more most than their they them has have had will would could can may
up out how what why who which when where not no all also just now first year years day days week""".split())


def story_tokens(title):
    words = re.findall(r"[a-z0-9]+", norm_title(title))
    return {w for w in words if len(w) > 2 and w not in STOPWORDS}


def named_acts(title):
    """Named laws in a headline, e.g. 'bark act', 'pets over profits act'."""
    out = set()
    for m in re.finditer(r"((?:[A-Z][\w'-]*|Over|the)\s+){1,4}(Act|Law|Bill)\b", title):
        name = norm_title(m.group(0))
        name = re.sub(r"^(the )", "", name)
        if len(name.split()) >= 2:
            out.add(name)
    return out


def same_story(title_a, title_b):
    a, b = story_tokens(title_a), story_tokens(title_b)
    if a and b:
        inter = len(a & b)
        if inter / len(a | b) >= 0.5 or (inter >= 3 and inter / min(len(a), len(b)) >= 0.6):
            return True
    for x in named_acts(title_a):
        for y in named_acts(title_b):
            if x == y or x.endswith(" " + y) or y.endswith(" " + x):
                return True
    # The BARK Act is widely covered as a bill about donations to animal shelters.
    la, lb = title_a.lower(), title_b.lower()
    def bark(t):
        return "bark act" in t or ("shelter" in t and ("donat" in t or "feed shelter" in t or "pet food" in t))
    if bark(la) and bark(lb):
        return True
    # The Pets Over Profits Act is also covered as a bill on corporate or private equity ownership of veterinary practices.
    def pop(t):
        return "pets over profits" in t or (("corporate ownership" in t or "private equity" in t) and ("veterinar" in t or "vet " in t))
    if pop(la) and pop(lb):
        return True
    def nj_ins(t):
        return "new jersey" in t.replace("new jerseys", "new jersey") and "pet insurance" in t
    if nj_ins(la) and nj_ins(lb):
        return True
    def ca_vet(t):
        return "california" in t and "law" in t and ("veterinar" in t or "vet care" in t or "spay" in t)
    return ca_vet(la) and ca_vet(lb)


def run_auto(args, pdir, news_path, news, existing, log):
    started = time.time()
    days = min(args.days, 14)
    cands = collect(days, log)
    base_raw = list(cands)
    total_raw = len(cands)
    cands = [c for c in cands if relevant(c["title"], c["source"]) and auto_ok(c)]
    cands = dedupe(cands)
    have_t = {norm_title(x.get("title", "")) for x in existing}
    have_u = {canonical_url(x.get("url", "")) for x in existing}
    have_ids = {x.get("id") for x in existing}
    existing_titles = [x.get("title", "") for x in existing]
    new = [c for c in cands if norm_title(c["title"]) not in have_t and canonical_url(c["url"]) not in have_u
           and not any(same_story(c["title"], t) for t in existing_titles)]
    new.sort(key=auto_score, reverse=True)

    added, resolutions, attempts = [], 0, 0
    metadata_changed = False
    # The feed previously stopped forever at 60 items. Keep a larger bounded feed,
    # and when full, retire the oldest automatic articles while preserving saved ones.
    evicted = set()
    if len(existing) + args.max_add + 10 > args.max_items and not args.gdelt_backfill_only:
        evicted = retire_for_capacity(pdir, existing, len(existing) + args.max_add + 10 - args.max_items, log)
    existing = [x for x in existing if x.get("id") not in evicted]
    room = max(0, args.max_items - len(existing))
    for c in new:
        if len(added) >= min(args.max_add, room):
            break
        if auto_score(c) < AUTO_MIN_SCORE:
            break  # sorted by score, so the rest are lower
        if "news.google.com" in c["url"]:
            if attempts >= args.resolve_limit:
                continue
            attempts += 1
            r = resolve_publisher_url(c["url"])
            if not r:
                time.sleep(2.0)
                r = resolve_publisher_url(c["url"])
            time.sleep(0.4)
            if not r:
                log.append("could not resolve publisher URL, skipped: %s" % c["title"][:80])
                continue
            resolutions += 1
            c["url"] = r
        cu = canonical_url(c["url"])
        if cu in have_u or "news.google.com" in cu:
            continue
        summary = feed_summary(c)
        if re.search(r"preston|moore|humane world", " ".join([c["title"], c["source"], summary]), re.I):
            continue
        if any(gdelt_news.norm_url(c["url"]) == gdelt_news.norm_url(x.get("url", "")) or
               (x.get("feedSource") and "GDELT" in (x.get("feedSources") or []) and gdelt_news.duplicate(c, x))
               for x in existing + added):
            match = next((x for x in existing + added if gdelt_news.duplicate(c, x)), None)
            if match is not None and c["via"] == "google-news":
                if gdelt_news.add_tag(match, "Google News") and any(match is x for x in existing):
                    metadata_changed = True
            continue
        rec = item_record(c, summary=summary)
        gdelt_news.add_tag(rec, gdelt_news.tag(c))
        if rec["id"] in have_ids or not rec["source"]:
            continue
        if any(same_story(rec["title"], a["title"]) for a in added):
            continue
        rec["autoAdded"] = True
        added.append(rec)
        have_u.add(cu)
        have_ids.add(rec["id"])

    if not args.no_gdelt:
        try:
            gd = args.gdelt_days or 2
            client = gdelt_news.Client(log, budget_seconds=900 if args.gdelt_backfill else 600)
            gcands = gdelt_news.collect(sys.modules[__name__], client, days=gd, backfill=args.gdelt_backfill)
            # Use the same minimum relevance score; backfilled articles are scored as recent
            # because they are intentionally being collected after publication.
            def merit(c):
                if args.gdelt_backfill:
                    c = dict(c, date=dt.datetime.now(dt.timezone.utc))
                return auto_score(c)
            gcands = [c for c in gcands if merit(c) >= AUTO_MIN_SCORE]
            supplemental, stats, changed_meta = gdelt_news.merge(
                sys.modules[__name__], client, gcands, base_raw, existing, added,
                limit_per_issue=4 if args.gdelt_backfill else 2,
                max_total=30 if args.gdelt_backfill else 10,
                room=max(0, args.max_items - len(existing) - len(added)))
            added.extend(supplemental)
            metadata_changed = metadata_changed or changed_meta
            print("GDELT: %d articles returned, %d relevant after filters, %d added." % (
                sum(v["raw"] for v in client.stats.values()), len(gcands), len(supplemental)))
            for issue, st in stats.items():
                if any(st.values()):
                    print("GDELT issue: %s | unique %d | overlap with Google News %d | duplicates %d | added %d | capped %d" % (
                        issue, st["unique"], st["overlap_google"], st["duplicate"], st["added"], st["capped"]))
            if args.report:
                write_private(args.report, {"fetch": client.stats, "merge": stats,
                                            "candidates": [dict(c, date=c["date"].isoformat()) for c in gcands]})
        except Exception as e:
            log.append("GDELT skipped (%s); other news sources are unaffected" % type(e).__name__)

    # Prune feed-added items older than keep-days. Reviewed/curated items are kept.
    cutoff = (dt.datetime.now(CT).date() - dt.timedelta(days=args.keep_days)).isoformat()
    kept = [x for x in existing if not (x.get("autoAdded") and (x.get("publishedDate") or "9999") < cutoff)]
    pruned = len(existing) - len(kept) + len(evicted)

    changed = bool(added) or pruned > 0 or metadata_changed
    print("Auto refresh: fetched %d raw entries, %d passed filters, %d new after dedupe, %d Google News links tried, %d resolved." % (
        total_raw, len(cands), len(new), attempts, resolutions))
    print("Auto refresh: added %d, pruned %d, total items %d, %.0f seconds." % (
        len(added), pruned, len(kept) + len(added), time.time() - started))
    for rec in added:
        print("  added: %s | %s | %s | %s" % (rec["publishedDate"], rec["issue"], rec["title"][:90], rec["source"]))
    for line in log:
        print("  note:", line)
    print("news.json changed:", "yes" if changed else "no")
    if changed:
        items = kept + added
        news["items"] = sorted(items, key=lambda x: x.get("publishedDate", ""), reverse=True)
        news["updated"] = today_ct_label()
        annotate_clusters(news.get('items') or [])
        try:
            watch_feeds.refresh_watch_feeds(news, log)
        except Exception:
            pass
        write_private(news_path, news)
        try:
            import campaign_enrich
            bills_path = os.path.join(pdir, "bills.json")
            bills = load_json(bills_path, None)
            if bills is not None:
                campaign = (bills.get("meta") or {}).get("campaign") or {}
                cb = campaign.get("bills")
                if isinstance(cb, dict):
                    matched = campaign_enrich._match_news_to_bills(bills.get("bills") or [], cb, pdir)
                    billing_changed = False
                    for b in bills.get("bills") or []:
                        bid = b["id"]
                        entry = cb.get(bid)
                        if entry is None:
                            if bid not in matched:
                                continue
                            entry = cb[bid] = {}
                        old = entry.get("related_news") or []
                        new_matches = matched.get(bid) or []
                        live_ids = {x.get("id") for x in news["items"]}
                        # Keep previously matched articles only while they remain in the feed.
                        combined = list(new_matches)
                        seen = {x.get("id") for x in combined}
                        for x in old:
                            if x.get("id") in live_ids and x.get("id") not in seen:
                                combined.append(x)
                                seen.add(x.get("id"))
                        combined.sort(key=lambda x: x.get("publishedDate") or "", reverse=True)
                        combined = combined[:5]
                        if combined != old:
                            entry["related_news"] = combined
                            billing_changed = True
                    if billing_changed:
                        write_private(bills_path, bills)
                        print("Updated bill-news matches.")
        except Exception as e:
            print("  note: bill-news matching deferred (%s)" % type(e).__name__)


def retire_for_capacity(pdir, existing, count, log):
    # Retire old automatic articles only when the feed is near capacity.
    try:
        cfg = load_json(os.path.join(pdir, "config.json"), {})
        url = (cfg.get("syncWebhookUrl") or "").strip()
        token = (cfg.get("syncToken") or "").strip()
        if not url:
            return set()
        url += ("&" if "?" in url else "?") + "token=" + urllib.parse.quote(token)
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=30) as r:
            remote = json.loads(r.read().decode("utf-8", "ignore"))
        if not remote.get("ok") or not isinstance(remote.get("news"), dict):
            return set()
        states = remote["news"]
        cutoff = (dt.datetime.now(CT).date() - dt.timedelta(days=15)).isoformat()
        eligible = []
        for x in existing:
            if not x.get("autoAdded") or (x.get("publishedDate") or "9999") >= cutoff:
                continue
            st = states.get(x.get("id")) or {}
            state = st.get("state") or st.get("triage") or ""
            if state in ("saved", "Share") or str(st.get("notes") or "").strip():
                continue
            # Unknown remote states are preserved rather than risk deleting a saved article.
            if st and state not in ("skipped", "review", "Skip"):
                continue
            eligible.append((0 if state in ("skipped", "Skip") else 1, x.get("publishedDate") or "", x.get("id")))
        eligible.sort()
        return {x[2] for x in eligible[:max(0, count)]}
    except Exception as e:
        log.append("news capacity check skipped (%s)" % type(e).__name__)
        return set()


def annotate_clusters(items):
    """Annotate items in-place with cluster_id, is_cluster_lead, cluster_ids, and also_covered_by."""
    _, by_id = cluster_news.annotate_items_with_clusters(items)
    for it in items:
        info = by_id.get(it.get("id"))
        if not info:
            continue
        it["cluster_id"] = info["cluster_id"]
        it["is_cluster_lead"] = info["is_lead"]
        it["cluster_ids"] = info["cluster_ids"]
        if info["also_covered_by"]:
            it["also_covered_by"] = info["also_covered_by"]
        else:
            it.pop("also_covered_by", None)


def main():
    ap = argparse.ArgumentParser(description="Fetch companion-animal news for the News & Buzz tab.")
    ap.add_argument("--data-dir", help="Private data directory holding news.json (outside the repo).")
    ap.add_argument("--days", type=int, default=45, help="Only keep items published in the last N days.")
    ap.add_argument("--apply", metavar="SELECTION", help="Merge reviewed items from a selection JSON file into news.json.")
    ap.add_argument("--cluster-only", action="store_true", help="Annotate duplicate story clusters in news.json without fetching")
    ap.add_argument("--auto", action="store_true", help="Daily mode: insert top filtered new items into news.json and prune old feed-added items.")
    ap.add_argument("--max-add", type=int, default=10, help="Auto mode: add at most this many new items per run (default 10).")
    ap.add_argument("--max-items", type=int, default=180, help="Auto mode: maximum news items (default 180).")
    ap.add_argument("--resolve", action="store_true", default=True, help="Resolve direct publisher URLs for the top candidates (default).")
    ap.add_argument("--no-resolve", dest="resolve", action="store_false")
    ap.add_argument("--resolve-limit", type=int, default=None, help="Resolve at most this many Google News links (default 35; 18 in auto mode).")
    ap.add_argument("--keep-days", type=int, default=None, help="Auto mode: prune feed-added items older than N days (default 60).")
    ap.add_argument("--no-gdelt", action="store_true", help="Auto mode: skip the supplemental GDELT source.")
    ap.add_argument("--gdelt-days", type=int, choices=range(1, 15), default=None, help="GDELT lookback in days (default 2).")
    ap.add_argument("--gdelt-backfill", action="store_true", help="Allow a larger GDELT backfill (use with --gdelt-days 7).")
    ap.add_argument("--gdelt-backfill-only", action="store_true", help="Backfill GDELT only, without adding other news or retiring items.")
    ap.add_argument("--report", help="Optional path for a private GDELT run report.")
    args = ap.parse_args()
    if args.gdelt_backfill_only:
        args.gdelt_backfill = True
        args.max_add = 0
        args.gdelt_days = args.gdelt_days or 7

    pdir = private_dir(args.data_dir)
    news_path = os.path.join(pdir, "news.json")
    cand_path = os.path.join(pdir, "news_candidates.json")
    news = load_json(news_path, {"updated": today_ct_label(), "items": [], "posts": []})
    existing = news.get("items") or []
    log = []

    if args.cluster_only:
        annotate_clusters(news.get("items") or [])
        write_private(news_path, news)
        multi = sum(1 for it in (news.get("items") or []) if it.get("also_covered_by"))
        print("Annotated clusters on %d items (%d multi-article clusters)." % (len(news.get("items") or []), multi))
        return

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
        annotate_clusters(news.get('items') or [])
        write_private(news_path, news)
        print("Applied selection: %d added, %d total items." % (added, len(news["items"])))
        return

    if args.resolve_limit is None:
        args.resolve_limit = 18 if args.auto else 35
    if args.keep_days is None:
        args.keep_days = 60

    if args.auto:
        run_auto(args, pdir, news_path, news, existing, log)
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
    print("Fetched %d raw entries, %d relevant after filters, %d new candidates written for review." % (total_raw, len(cands), len(out)))
    for line in log:
        print("  note:", line)
    print("news.json changed:", "yes" if changed else "no")
    if changed:
        news["updated"] = today_ct_label()
        annotate_clusters(news.get('items') or [])
        write_private(news_path, news)


if __name__ == "__main__":
    main()
