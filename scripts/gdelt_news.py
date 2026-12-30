#!/usr/bin/env python3
"""GDELT DOC 2.0: free supplemental news source (US English outlets)."""
import datetime as dt
import difflib
import html
import json
import re
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.gdeltproject.org/api/v2/doc/doc"
MIN_INTERVAL = 8.0
MAX_QUERY = 240  # GDELT limits the length of search queries.
FILTERS = "sourcecountry:US sourcelang:english"
EXCLUSIONS = '-"puppy mill" -livestock'

JUNK_DOMAINS = (
    "news.google.com", "bing.com", "msn.com", "newsbreak.com", "flipboard.com",
    "yahoo.com", "aol.com", "headtopics.com", "pressreader.com", "newsnow.co.uk",
    "reddit.com", "facebook.com", "twitter.com", "x.com", "medium.com",
    "blogspot.com", "wordpress.com", "substack.com", "pinterest.com",
    "prnewswire.com", "businesswire.com", "globenewswire.com", "einpresswire.com",
    "einnews.com", "openpr.com", "prweb.com", "accesswire.com", "newswire.com",
    "marketwatch.com", "benzinga.com", "dailymail.co.uk", "dailymail.com",
    "themirror.com", "the-sun.com", "thesun.co.uk", "express.co.uk",
    "theguardian.com", "independent.co.uk", "beforeitsnews.com", "alertify.eu",
    "streetinsider.com", "marketscreener.com", "finanzen.net", "stocktitan.net",
)
JUNK_TITLE = re.compile(
    r"\bfundraising\b|\bpope\b|\bvatican\b|"
    r"you won't believe|you won’t believe|shocking|\bviral\b|\bgoes viral\b|"
    r"market (?:size|research|report|growth)|cagr|buy now|\bshop\b|"
    r"top \d+|\d+ best|\bquiz\b|\bhoroscope\b|\bradio show\b|"
    r"pet retail|selling (?:dogs|cats|puppies|kittens|pets)|"
    r"(?:dog|cat|puppy|kitten|pet) sales|\bbred\b", re.I,
)
NON_US_TLDS = re.compile(
    r"\.(?:uk|au|ca|nz|in|ie|de|fr|es|it|nl|be|ch|at|se|no|dk|fi|pl|pt|gr|ru|"
    r"ua|za|ng|ke|sg|hk|jp|cn|kr|ph|my|pk|bd|mx|br|ar|cl|tr|il|ae|eu)$", re.I)
TRACKING = {"fbclid", "gclid", "mc_cid", "mc_eid", "cmpid", "ocid", "ref",
            "rss", "src", "smid", "taid", "cid", "outputtype", "amp", "__twitter_impression"}


def host_of(url):
    try:
        h = (urllib.parse.urlsplit(url or "").hostname or "").lower()
    except ValueError:
        return ""
    for prefix in ("www.", "m.", "amp."):
        if h.startswith(prefix):
            h = h[len(prefix):]
    return h


def matches_domain(host, domain):
    return host == domain or host.endswith("." + domain)


def is_aggregator(url):
    h = host_of(url)
    return any(matches_domain(h, d) for d in (
        "news.google.com", "bing.com", "msn.com", "yahoo.com", "newsbreak.com",
        "aol.com", "flipboard.com", "headtopics.com", "newsnow.co.uk"))


def norm_url(url):
    try:
        p = urllib.parse.urlsplit((url or "").strip())
    except ValueError:
        return url or ""
    q = [(k, v) for k, v in urllib.parse.parse_qsl(p.query, keep_blank_values=True)
         if not k.lower().startswith("utm_") and k.lower() not in TRACKING]
    path = re.sub(r"/(?:amp|amp\.html)/?$", "", p.path)
    path = re.sub(r"^/amp/", "/", path)
    path = path.rstrip("/") or "/"
    return host_of(url) + path + ("?" + urllib.parse.urlencode(sorted(q)) if q else "")


STOP = set("""a an the and or of to in on for with at by from as is are was were be
this that these those it its into after over new says say said will would could""".split())


def title_tokens(title, source=""):
    t = html.unescape(title or "")
    if source:
        for sep in (" - ", " | ", " – ", " — "):
            if t.lower().endswith((sep + source).lower()):
                t = t[: -(len(sep) + len(source))]
    return re.findall(r"[a-z0-9]+", t.lower().replace("’", "'").replace("'", ""))


def close_dates(a, b, days=7):
    def get(x):
        if isinstance(x, dt.datetime):
            return x.date()
        v = x.get("date") or x.get("publishedDate")
        if isinstance(v, dt.datetime):
            return v.date()
        try:
            return dt.date.fromisoformat(str(v)[:10])
        except (TypeError, ValueError):
            return None
    da, db = get(a), get(b)
    return not da or not db or abs((da - db).days) <= days


def duplicate(a, b):
    ua, ub = norm_url(a.get("url", "")), norm_url(b.get("url", ""))
    if ua and ua == ub:
        return True
    ta, tb = title_tokens(a.get("title", ""), a.get("source", "")), title_tokens(b.get("title", ""), b.get("source", ""))
    if not ta or not tb:
        return False
    if ta == tb:
        return True
    if not close_dates(a, b):
        return False
    # Headlines differing only in a number or a negation often describe different events.
    na, nb = {w for w in ta if w.isdigit()}, {w for w in tb if w.isdigit()}
    if na and nb and na != nb:
        return False
    neg = {"no", "not", "fails", "failed", "rejects", "rejected"}
    if bool(set(ta) & neg) != bool(set(tb) & neg):
        return False
    sa = {w for w in ta if w not in STOP}
    sb = {w for w in tb if w not in STOP}
    if min(len(sa), len(sb)) >= 4:
        jaccard = len(sa & sb) / len(sa | sb)
        if jaccard >= 0.78:
            return True
    return min(len(ta), len(tb)) >= 5 and difflib.SequenceMatcher(None, " ".join(ta), " ".join(tb)).ratio() >= 0.88


def clean_title(title, domain=""):
    t = html.unescape(html.unescape(str(title or "")))
    t = re.sub(r"<[^>]+>", " ", t)
    t = " ".join(t.split())
    t = re.sub(r"\s+([,.;:!?%])", r"\1", t)
    t = re.sub(r"([‘“(])\s+", r"\1", t)
    t = re.sub(r"\s+([’”)])", r"\1", t)
    t = re.sub(r"\s+(['’]s)\b", r"\1", t)
    # GDELT sometimes splits punctuation around words; leave ordinary hyphens alone.
    if domain:
        base = re.sub(r"[^a-z0-9]", "", domain.split(".")[0].lower())
        for sep in (" | ", " - ", " – "):
            if sep in t:
                left, right = t.rsplit(sep, 1)
                r = re.sub(r"[^a-z0-9]", "", right.lower())
                if left and r and (r == base or right.lower() == domain.lower()):
                    t = left.strip()
    t = re.sub(r"(?<=[a-z]) - (?=[a-z])", "-", t)
    return t.strip()


def quote_term(term):
    term = term.strip().strip('"')
    term = re.sub(r"[()]", " ", term)
    term = " ".join(term.replace("-", " ").split())
    return '"' + term + '"' if " " in term else term


# Google matches unquoted words anywhere in an article, whereas GDELT quotes mean an exact phrase.
# Search for subject terms derived from each existing query; headline filters then require policy content.
GENERIC = set("""housing renters tenants policy law laws bill bills legislature state council
program funding grant access ownership clinic city ordinance""".split())

SUBJECTS = {
    "pet friendly housing renters": ["pet friendly"],
    "pet deposit landlord": ["pet deposit"],
    "pets in rental housing policy": ["renters with pets"],
    "veterinary shortage": ["veterinary"],
    "veterinary telemedicine": ["veterinary"],
    "veterinary technician shortage": ["veterinary"],
    "veterinary care access law": ["veterinary"],
    "veterinary practice ownership bill": ["veterinary"],
    "veterinarian loan repayment": ["veterinarian"],
    "veterinary malpractice": ["veterinary"],
    "spay neuter program": ["spay"],
    "spay and neuter clinic": ["spay"],
    "spay neuter funding grant": ["spay"],
    "trap neuter return": ["trap neuter return", "TNR"],
    "community cats ordinance": ["community cats"],
    "feral cats ordinance council": ["feral cats"],
    "cat declawing ban": ["declawing"],
    "declawing cats ordinance": ["declawing"],
    "breed specific legislation": ["breed specific"],
    "pit bull ban ordinance": ["pit bull", "pitbull"],
    "breed ban dogs city": ["breed ban"],
    "animal cruelty law pets": ["animal cruelty"],
    "animal rescue shelter policy": ["animal rescue"],
    "animal control ordinance dogs": ["animal control"],
    "pet owners new law": ["pet owners"],
}


def build_queries(queries):
    """Translate one issue's Google News searches into GDELT OR queries, splitting long ones."""
    if queries and all("veterinar" in q.lower() for q in queries):
        # Broad veterinary searches hit GDELT's 250-record limit within a couple of days.
        topics = []
        for q in queries:
            for word, term in (
                ("shortage", "shortage"), ("telemedicine", "telemedicine"),
                ("technician", "technician"), ("ownership", "ownership"),
                ("loan", "loan"), ("malpractice", "malpractice"),
                ("access", "access"),
            ):
                if word in q.lower() and term not in topics:
                    topics.append(term)
        if topics:
            if "telemedicine" in topics:
                topics.append("telehealth")
            return ["(veterinary OR veterinarian) (" + " OR ".join(topics) + ") " + EXCLUSIONS + " " + FILTERS]
    terms = []
    for q in queries:
        q = re.sub(r"\bwhen:\S+", "", q)
        for part in q.split(" OR "):
            part = part.strip()
            m = re.search(r'"([^"]+)"', part)
            if m:
                cores = [m.group(1)]
            else:
                key = " ".join(part.lower().replace("-", " ").split())
                if key in SUBJECTS:
                    cores = SUBJECTS[key]
                else:
                    words = key.split()
                    while len(words) > 1 and words[-1] in GENERIC:
                        words.pop()
                    cores = [" ".join(words)]
            for core in cores:
                t = quote_term(core)
                if t and t not in terms:
                    terms.append(t)

    def assemble(group):
        body = "(" + " OR ".join(group) + ")" if len(group) > 1 else group[0]
        return body + " " + EXCLUSIONS + " " + FILTERS

    out, group = [], []
    for t in terms:
        if group and len(assemble(group + [t])) > MAX_QUERY:
            out.append(assemble(group))
            group = []
        group.append(t)
    if group:
        out.append(assemble(group))
    return out


class Unavailable(Exception):
    pass


class Client:
    def __init__(self, log, budget_seconds=480):
        self.log = log
        self.last = 0.0
        self.failures = 0
        self.stopped = False
        self.deadline = time.monotonic() + budget_seconds
        self.requests = 0

    def _wait(self, seconds):
        if time.monotonic() + seconds >= self.deadline:
            raise Unavailable("GDELT time budget reached")
        if seconds > 0:
            time.sleep(seconds)

    def get(self, query, mode="ArtList", timespan="2d", maxrecords=75):
        if self.stopped:
            raise Unavailable("GDELT skipped after repeated errors")
        params = {"query": query, "mode": mode, "format": "json", "timespan": timespan}
        if mode == "ArtList":
            params.update({"maxrecords": str(maxrecords), "sort": "DateDesc"})
        url = API + "?" + urllib.parse.urlencode(params)
        error = "unknown error"
        for attempt in range(4):
            wait = MIN_INTERVAL - (time.monotonic() - self.last) if self.last else 0
            self._wait(wait)
            delay = 0
            try:
                req = urllib.request.Request(url, headers={
                    "User-Agent": "Mozilla/5.0 (compatible; CompanionAnimalNews/1.0)",
                    "Accept": "application/json, text/plain, */*"})
                self.requests += 1
                try:
                    with urllib.request.urlopen(req, timeout=35) as r:
                        raw = r.read().decode("utf-8", "replace").strip()
                finally:
                    self.last = time.monotonic()
                if not raw:
                    data = {}
                else:
                    data = json.loads(raw)
                if not isinstance(data, dict):
                    raise ValueError("unexpected GDELT response")
                self.failures = 0
                return data
            except urllib.error.HTTPError as e:
                error = "HTTP %s" % e.code
                retry_after = e.headers.get("Retry-After") if e.headers else None
                if retry_after and str(retry_after).isdigit():
                    delay = min(120, int(retry_after))
                if e.code not in (429, 500, 502, 503, 504):
                    break
            except json.JSONDecodeError:
                # GDELT returns some errors as plain text with HTTP 200.
                error = "non-JSON response"
                if "limit requests" not in raw.lower() and "rate" not in raw.lower():
                    error += ": " + " ".join(raw.split())[:180]
                    break
            except Exception as e:
                error = type(e).__name__
            if attempt < 3:
                self._wait(max(delay, 10 * (2 ** attempt)))
        self.failures += 1
        if self.failures >= 2:
            self.stopped = True
        raise RuntimeError(error)


def junk_reason(a, fn):
    url = a.get("url") or ""
    if not isinstance(url, str):
        return "invalid URL"
    host = host_of(url)
    try:
        scheme = urllib.parse.urlsplit(url).scheme.lower()
    except ValueError:
        return "invalid URL"
    if scheme not in ("http", "https") or not host:
        return "invalid URL"
    if str(a.get("sourcecountry") or "").lower() not in ("united states", "us", "usa"):
        return "non-US outlet"
    if str(a.get("language") or "").lower() not in ("english", "eng"):
        return "non-English"
    foreign = (
        "bbc.co.uk", "bbc.com", "theguardian.com", "dailymail.co.uk", "dailymail.com",
        "cbc.ca", "ctvnews.ca", "ctv.ca", "globalnews.ca", "independent.co.uk",
        "irishtimes.com", "indiatimes.com", "hindustantimes.com", 
        "aljazeera.com", "scmp.com", "straitstimes.com", 
        "mirror.co.uk", "express.co.uk", "telegraph.co.uk", "smh.com.au",
        "torontosun.com",  "nationalpost.com", "news.com.au",
        "abc.net.au", "rte.ie", "thejournal.ie", "ndtv.com", "thehindu.com",
    )
    if NON_US_TLDS.search(host) or any(matches_domain(host, d) for d in foreign):
        return "non-US outlet"
    if any(matches_domain(host, d) for d in JUNK_DOMAINS):
        return "aggregator or syndicated source"
    if not re.search(r"\d", host) and host.count(".") == 0:
        return "invalid URL"
    if re.match(r"^\d+\.\d+\.\d+\.\d+$", host):
        return "invalid URL"
    if re.search(r"\.(?:xyz|top|click|loan|work|buzz|rest|cyou)$", host):
        return "spam domain"
    title = clean_title(a.get("title"), host)
    if not title or len(title.split()) < 3:
        return "missing headline"
    path = urllib.parse.unquote(urllib.parse.urlsplit(url).path)
    if JUNK_TITLE.search(title) or re.search(r"/(?:sponsored|press-releases?|paid-content|marketplace)/", path, re.I):
        return "junk"
    if fn.EXCLUDE.search(title) or fn.EXCLUDE.search(path.replace("-", " ").replace("_", " ")):
        return "excluded topic"
    text = title + " " + host
    if re.search(r"preston|moore|humane world", text, re.I):
        return "excluded topic"
    if not fn.relevant(title, host) or not fn.auto_ok({"title": title, "source": "GDELT US outlet", "via": "gdelt"}):
        return "filtered headline"
    return ""


def _collect(fn, client, days=2, backfill=False):
    """Return per-issue filtered GDELT candidates. Errors are logged and never abort Google News."""
    now = dt.datetime.now(dt.timezone.utc)
    cutoff = now - dt.timedelta(days=days)
    out = []
    names = {}
    client.stats = {issue: {"raw": 0, "filtered": 0, "kept": 0, "errors": 0} for issue in fn.GOOGLE_QUERIES}
    for issue, queries in fn.GOOGLE_QUERIES.items():
        for q in build_queries(queries):
            if client.stopped:
                client.stats[issue]["errors"] += 1
                continue
            try:
                data = client.get(q, timespan="%dd" % days, maxrecords=250 if backfill else 75)
                articles = data.get("articles") or []
                for a in articles:
                    if not isinstance(a, dict):
                        continue
                    client.stats[issue]["raw"] += 1
                    reason = junk_reason(a, fn)
                    if reason:
                        client.stats[issue]["filtered"] += 1
                        continue
                    try:
                        d = dt.datetime.strptime(str(a.get("seendate") or ""), "%Y%m%dT%H%M%SZ").replace(tzinfo=dt.timezone.utc)
                    except ValueError:
                        client.stats[issue]["filtered"] += 1
                        continue
                    if d < cutoff or d > now + dt.timedelta(hours=1):
                        client.stats[issue]["filtered"] += 1
                        continue
                    host = host_of(a["url"])
                    title = clean_title(a.get("title"), host)
                    source = names.get(host) or host
                    out.append({"title": title, "source": source, "url": a["url"], "date": d,
                                "issue": fn.classify_issue(title, issue), "type": "News",
                                "via": "gdelt", "query": q})
            except Unavailable as e:
                client.stats[issue]["errors"] += 1
                client.stopped = True
                client.log.append(str(e))
            except Exception as e:
                client.stats[issue]["errors"] += 1
                client.log.append("GDELT %s failed: %s" % (issue, e))
    return out


class _IssueView:
    def __init__(self, fn, issues):
        self._fn = fn
        self.GOOGLE_QUERIES = {i: q for i, q in fn.GOOGLE_QUERIES.items() if i in issues}

    def __getattr__(self, name):
        return getattr(self._fn, name)


def collect(fn, client, days=2, backfill=False):
    """Collect GDELT articles, with one later pass for issues that hit temporary errors."""
    out = _collect(fn, client, days, backfill)
    first = client.stats
    missing = [i for i, v in first.items() if v["errors"]]
    remaining = client.deadline - time.monotonic()
    # If every query failed, GDELT is likely unavailable; don't spend more time.
    any_success = any(not v["errors"] for v in first.values())
    if not missing or not any_success or remaining < 60:
        return out
    try:
        client._wait(30)
        client.stopped = False
        client.failures = 0
        extra = _collect(_IssueView(fn, set(missing)), client, days, backfill)
        second = client.stats
        for i in missing:
            first[i] = {
                "raw": max(first[i]["raw"], second[i]["raw"]),
                "filtered": max(first[i]["filtered"], second[i]["filtered"]),
                "kept": max(first[i]["kept"], second[i]["kept"]),
                "errors": second[i]["errors"],
            }
        known = {(c["url"], c["title"]) for c in out}
        out.extend(c for c in extra if (c["url"], c["title"]) not in known)
    except Unavailable as e:
        client.stopped = True
        client.log.append(str(e))
    client.stats = first
    return out


def tag(candidate):
    return {"google-news": "Google News", "gdelt": "GDELT",
            "publisher-rss": "Publisher RSS", "mastodon": "Mastodon"}.get(candidate.get("via"), "")


def add_tag(item, label):
    """Record discovery sources without changing the outlet name stored in 'source'."""
    labels = list(item.get("feedSources") or ([item["feedSource"]] if item.get("feedSource") else []))
    before = list(labels)
    if label and label not in labels:
        labels.append(label)
    if labels and labels != before:
        item["feedSource"] = labels[0]
        item["feedSources"] = labels
        return True
    return False


def merge(fn, client, gdelt, base_raw, existing, added, limit_per_issue=3, max_total=20, room=60):
    """Merge GDELT into auto-refresh results. Returns newly added records and whether existing items changed."""
    known_hosts = {}
    for x in existing + added:
        h = host_of(x.get("url", ""))
        if h and x.get("source") and not is_aggregator(x.get("url", "")):
            known_hosts.setdefault(h, x["source"])
    existing_changed = False
    new = []
    stats = {issue: {"unique": 0, "added": 0, "overlap_google": 0, "duplicate": 0, "capped": 0,
                     "overlap_existing": 0} for issue in fn.ISSUES}
    ids = {x.get("id") for x in existing + added}
    google = [c for c in base_raw if c.get("via") == "google-news"]
    seen = []
    for c in sorted(gdelt, key=fn.auto_score, reverse=True):
        issue = c["issue"] if c["issue"] in stats else "Misc"
        st = stats[issue]
        h = host_of(c["url"])
        c["source"] = known_hosts.get(h) or c["source"]

        current = next((x for x in existing + added if duplicate(c, x)), None)
        gmatch = next((g for g in google if duplicate(c, g)), None)
        if current is not None:
            st["duplicate"] += 1
            if gmatch is not None or "Google News" in (current.get("feedSources") or []) or current.get("feedSource") == "Google News":
                st["overlap_google"] += 1
            st["overlap_existing"] += 1
            if current.get("feedSource") != "GDELT":
                if add_tag(current, "GDELT") and any(current is x for x in existing):
                    existing_changed = True
            if is_aggregator(current.get("url", "")):
                current["url"] = c["url"]
                if any(current is x for x in existing):
                    existing_changed = True
            continue

        if any(duplicate(c, x) for x in new):
            st["duplicate"] += 1
            continue
        # Broad story dedupe already used by the Google News pipeline.
        if any(fn.same_story(c["title"], x.get("title", "")) and close_dates(c, x)
               for x in existing + added + new):
            st["duplicate"] += 1
            if gmatch is not None:
                st["overlap_google"] += 1
            continue

        if any(duplicate(c, x) for x in seen):
            continue
        seen.append(c)

        if gmatch is not None:
            st["overlap_google"] += 1
            # Google found the same article but did not publish it (often because its
            # redirect could not be resolved). Preserve Google's category and use the direct URL.
            issue = gmatch["issue"] if gmatch.get("issue") in stats else issue
            c = dict(c, issue=issue)
            st = stats[issue]
        else:
            st["unique"] += 1

        if st["added"] >= limit_per_issue or len(new) >= max_total or len(new) >= room:
            st["capped"] += 1
            continue
        rec = fn.item_record(c, summary=fn.feed_summary(c))
        if rec["id"] in ids:
            continue
        rec["autoAdded"] = True
        add_tag(rec, "Google News" if gmatch is not None else "GDELT")
        if gmatch is not None:
            add_tag(rec, "GDELT")
        new.append(rec)
        ids.add(rec["id"])
        st["added"] += 1
    return new, stats, existing_changed
