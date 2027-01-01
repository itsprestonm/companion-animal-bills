#!/usr/bin/env python3
"""Fetch US-only Local Ordinance Watch, Interim Study Watch, and Ballot Measure Watch feeds.

Uses ONLY free Google News RSS + GDELT (US English) + classification of existing news.json items,
deduplicated via cluster_news.py. Zero paid APIs, zero AI/LLM calls.
"""
import datetime
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from email.utils import parsedate_to_datetime

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import cluster_news  # noqa: E402

UA = "companion-animal-bills-watch/1.0"

RSS_QUERIES = {
    "local_ordinances": [
        '"city council" ("pet store" OR "retail pet" OR "puppy mill") (ban OR ordinance) when:30d',
        '("city council" OR "county commission") ("tethering" OR "breed ban" OR "breed-specific" OR "pit bull" OR "declawing") ordinance when:30d',
        '("city council" OR "town council" OR "county board") ("trap-neuter-return" OR "feral cat" OR "community cat" OR "microchip" OR "animal control ordinance") when:30d',
    ],
    "interim_studies": [
        '("interim committee" OR "study committee" OR "legislative task force") ("animal shelter" OR "veterinary" OR "spay" OR "companion animal" OR "pet") when:60d',
        '("interim study" OR "legislative study") ("animal welfare" OR "veterinarian" OR "pet rent" OR "pet fee" OR "animal control") when:60d',
    ],
    "ballot_measures": [
        '("ballot measure" OR "ballot initiative" OR "referendum" OR "proposition") ("animal shelter" OR "spay" OR "veterinary" OR "pet" OR "dog" OR "cat") when:60d',
        '("voters" OR "on the ballot") ("animal welfare" OR "pet store ban" OR "animal control" OR "shelter funding" OR "declawing") when:60d',
    ],
}

GDELT_QUERIES = {
    "local_ordinances": '(ordinance OR "city council" OR "town council" OR "county commission") ("animal welfare" OR "pet store" OR "feral cat" OR "tethering" OR "animal control" OR "microchip" OR "declawing") sourcelang:eng sourcecountry:US',
    "interim_studies": '("interim committee" OR "study committee" OR "task force") ("animal shelter" OR "veterinary" OR "animal control" OR "spay") sourcelang:eng sourcecountry:US',
    "ballot_measures": '("ballot measure" OR "ballot initiative" OR "referendum") ("animal shelter" OR "animal welfare" OR "pet store" OR "veterinary") sourcelang:eng sourcecountry:US',
}

LOCAL_PAT = re.compile(r"\b(ordinance|city council|town council|village council|county commission|county board|borough|municipality|board of health|countywide)\b", re.I)
INTERIM_PAT = re.compile(r"\b(interim committee|study committee|task force|interim study|legislative study|working group)\b", re.I)
BALLOT_PAT = re.compile(r"\b(ballot measure|ballot initiative|referendum|proposition|on the ballot|voters approve|voters reject)\b", re.I)
NON_US_HINT = re.compile(r"\b(australia|canberra|sydney|melbourne|uk|britain|england|scotland|wales|anglesey|canada|ontario|toronto|vancouver|india|hoshiarpur|new zealand|ireland|south korea|georgia|tbilisi|caucasian|europe|parliament)\b", re.I)


def _fetch_google_rss(query, limit=10):
    url = "https://news.google.com/rss/search?" + urllib.parse.urlencode({
        "q": query, "hl": "en-US", "gl": "US", "ceid": "US:en"
    })
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    out = []
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            xml_bytes = r.read(600000)
        root = ET.fromstring(xml_bytes)
        for item in root.findall("./channel/item")[:limit]:
            raw_title = (item.findtext("title") or "").strip()
            link = (item.findtext("link") or "").strip()
            pub = (item.findtext("pubDate") or "").strip()
            src = (item.findtext("source") or "").strip()
            title = raw_title
            if src and raw_title.endswith(" - " + src):
                title = raw_title[:-(len(src) + 3)].strip()
            elif " - " in raw_title and not src:
                parts = raw_title.rsplit(" - ", 1)
                title, src = parts[0].strip(), parts[1].strip()
            if not title or not link or NON_US_HINT.search(title + " " + src):
                continue
            pub_iso = ""
            if pub:
                try:
                    pub_iso = parsedate_to_datetime(pub).date().isoformat()
                except Exception:
                    pub_iso = ""
            slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:55]
            out.append({
                "id": "%s-%s" % (slug, str(abs(hash(link)))[:6]),
                "title": title,
                "source": src or "Google News",
                "publishedDate": pub_iso or datetime.date.today().isoformat(),
                "url": link,
                "feedSource": "Google News RSS",
            })
    except Exception:
        pass
    return out


def _fetch_gdelt(query, limit=12):
    url = "https://api.gdeltproject.org/api/v2/doc/doc?" + urllib.parse.urlencode({
        "query": query, "mode": "ArtList", "maxrecords": str(limit), "timespan": "30d", "format": "json"
    })
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    out = []
    try:
        with urllib.request.urlopen(req, timeout=12) as r:
            data = json.loads(r.read(600000).decode("utf-8", "ignore"))
        for art in (data.get("articles") or [])[:limit]:
            title = (art.get("title") or "").strip()
            link = (art.get("url") or "").strip()
            src = (art.get("domain") or "GDELT").strip()
            if not title or not link or NON_US_HINT.search(title + " " + src):
                continue
            sd = str(art.get("seendate") or "")
            pub_iso = "%s-%s-%s" % (sd[:4], sd[4:6], sd[6:8]) if len(sd) >= 8 and sd[:8].isdigit() else datetime.date.today().isoformat()
            slug = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:55]
            out.append({
                "id": "%s-%s" % (slug, str(abs(hash(link)))[:6]),
                "title": title,
                "source": src,
                "publishedDate": pub_iso,
                "url": link,
                "feedSource": "GDELT",
            })
    except Exception:
        pass
    return out


def _classify_existing_items(news_data):
    buckets = {"local_ordinances": [], "interim_studies": [], "ballot_measures": []}
    for it in (news_data.get("items") or []):
        blob = " ".join([it.get("title") or "", it.get("summary") or "", it.get("source") or ""])
        if NON_US_HINT.search(blob):
            continue
        rec = {
            "id": it.get("id") or "",
            "title": it.get("title") or "",
            "source": it.get("source") or "",
            "publishedDate": it.get("publishedDate") or "",
            "url": it.get("url") or "",
            "issue": it.get("issue") or "",
            "feedSource": it.get("feedSource") or "Tracker News",
        }
        if LOCAL_PAT.search(blob):
            buckets["local_ordinances"].append(rec)
        if INTERIM_PAT.search(blob):
            buckets["interim_studies"].append(rec)
        if BALLOT_PAT.search(blob):
            buckets["ballot_measures"].append(rec)
    return buckets


def refresh_watch_feeds(news_data, log=None):
    """Fetch & cluster US-only local ordinances, interim studies, and ballot measures into news_data."""
    seeded = _classify_existing_items(news_data)
    for key in ("local_ordinances", "interim_studies", "ballot_measures"):
        raw = list(seeded.get(key) or [])
        for q in RSS_QUERIES.get(key) or []:
            raw.extend(_fetch_google_rss(q, limit=10))
        raw.extend(_fetch_gdelt(GDELT_QUERIES[key], limit=12))
        existing = news_data.get(key) or []
        by_url = {}
        for it in existing + raw:
            u = (it.get("url") or "").split("#")[0].rstrip("/")
            if u and u not in by_url:
                by_url[u] = it
        merged = sorted(by_url.values(), key=lambda x: x.get("publishedDate") or "", reverse=True)[:50]
        clustered = cluster_news.cluster_articles(merged)
        news_data[key] = clustered[:30]
        if log is not None:
            log.append("watch_feeds/%s: %d clustered US items" % (key, len(news_data[key])))
    return news_data


if __name__ == "__main__":
    pdir = (os.environ.get("TRACKER_PRIVATE_DIR")
            or os.environ.get("COMPANION_BILLS_PRIVATE_DIR")
            or "/workspace/.private/national-companion-animal-bills/data")
    npath = os.path.join(pdir, "news.json")
    news = json.load(open(npath, encoding="utf-8"))
    logs = []
    refresh_watch_feeds(news, logs)
    tmp = npath + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(news, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, npath)
    for l in logs:
        print(l)
