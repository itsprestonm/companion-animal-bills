#!/usr/bin/env python3
"""Cluster duplicate news articles covering the same underlying story.

Uses normalized token Jaccard + overlap coefficient + distinctive entity/bigram
matching within a date window. Pure Python, zero external dependencies, free.
"""
import datetime
import re

STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "been", "being", "by", "can",
    "could", "do", "does", "for", "from", "get", "gets", "has", "have", "in",
    "into", "is", "it", "its", "may", "more", "new", "not", "of", "on", "or",
    "our", "out", "over", "report", "says", "say", "should", "so", "that",
    "the", "their", "them", "they", "this", "to", "under", "up", "us", "was",
    "we", "were", "what", "when", "where", "which", "who", "why", "will",
    "with", "would", "your", "about", "after", "ahead", "all", "also", "back",
    "before", "between", "both", "but", "during", "first", "here", "how",
    "including", "just", "know", "make", "makes", "need", "now", "off", "one",
    "only", "other", "part", "push", "set", "sets", "some", "still", "such",
    "take", "takes", "than", "then", "there", "these", "through", "two",
    "very", "want", "wants", "way", "ways", "year", "years", "2026", "2027",
}

GENERIC_DOMAIN_TOKENS = {
    "animal", "animals", "pet", "pets", "dog", "dogs", "cat", "cats",
    "bill", "law", "laws", "ordinance", "state", "city", "county", "council",
    "town", "program", "act", "rule", "rules", "change", "changes", "vote",
    "pass", "passes", "passed", "propose", "proposed", "ban", "bans", "banned",
    "welfare", "shelter", "shelters", "vet", "veterinary", "care",
    "trap", "neuter", "return", "tnr", "spay", "community", "feral", "stray",
    "control", "fund", "voucher", "grant", "clinic", "shortage", "owner",
    "renter", "tenant", "fee", "fine", "report", "officer", "protection",
}

STEM_MAP = {
    "animals": "animal", "pets": "pet", "dogs": "dog", "cats": "cat",
    "shelters": "shelter", "laws": "law", "ordinances": "ordinance",
    "bills": "bill", "bans": "ban", "banned": "ban", "banning": "ban",
    "passes": "pass", "passed": "pass", "passing": "pass",
    "selling": "sale", "sales": "sale", "sells": "sale", "sell": "sale",
    "stores": "store", "retailers": "retail", "requirements": "require",
    "requiring": "require", "microchipping": "microchip", "microchips": "microchip",
    "donations": "donation", "donors": "donation", "protects": "protect",
    "protection": "protect", "protections": "protect", "protecting": "protect",
    "supporting": "support", "supports": "support", "supported": "support",
    "proposes": "propose", "proposed": "propose", "proposing": "propose",
    "veterinarians": "vet", "veterinarian": "vet", "veterinary": "vet",
    "clinics": "clinic", "vouchers": "voucher", "grants": "grant",
    "funding": "fund", "funds": "fund", "fees": "fee", "fines": "fine",
    "officers": "officer", "owners": "owner", "renters": "renter",
    "tenants": "tenant", "attacks": "attack", "bites": "bite",
    "declawing": "declaw", "feral": "feral", "strays": "stray",
    "spaying": "spay", "neutering": "neuter", "sterilization": "sterilize",
    "sterilizes": "sterilize", "amendments": "amend", "amends": "amend",
    "changes": "change", "stronger": "strong", "tighter": "tight",
}


def _norm_text(text):
    s = (text or "").lower()
    # Fold hyphenated compounds like bi-partisan -> bipartisan, spay-neuter -> spay neuter
    s = re.sub(r"\bbi-partisan\b", "bipartisan", s)
    s = re.sub(r"\bu\.s\.\b", "us", s)
    s = re.sub(r"['’]s\b", "", s)
    s = re.sub(r"[^a-z0-9\s]", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def _tokens(text):
    raw = _norm_text(text).split()
    out = []
    for w in raw:
        if len(w) <= 1 or w in STOPWORDS:
            continue
        w = STEM_MAP.get(w, w)
        if len(w) > 4 and w.endswith("s") and not w.endswith("ss"):
            w = STEM_MAP.get(w[:-1], w[:-1])
        if w not in STOPWORDS:
            out.append(w)
    return out


def _bigrams(tokens):
    return {"%s %s" % (tokens[i], tokens[i + 1]) for i in range(len(tokens) - 1)}


def _extract_entities(title):
    """Extract capitalized multi-word proper nouns / acronyms from original title."""
    ents = set()
    # Acronyms like BARK, TNR, PETS, USDA, NYC
    for m in re.findall(r"\b[A-Z]{3,}\b", title or ""):
        if m not in {"THE", "AND", "FOR", "NEW", "ACT", "LAW", "PET", "DOG", "CAT"}:
            ents.add(m.lower())
    # Multi-word capitalized phrases (e.g., "Mount Pleasant", "Oklahoma City", "Santa Fe")
    for m in re.findall(r"\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b", title or ""):
        low = m.lower()
        # Strip leading generic words
        parts = [p for p in low.split() if p not in {"the", "new", "city", "county", "town", "state", "council", "animal", "welfare", "senate", "house"}]
        if len(parts) >= 2:
            ents.add(" ".join(parts[:2]))
    return ents


def _parse_date(item):
    for k in ("publishedDate", "published_date", "published", "date", "date_iso", "publishedAt"):
        v = str(item.get(k) or "").strip()
        m = re.search(r"(\d{4}-\d{2}-\d{2})", v)
        if m:
            try:
                return datetime.date.fromisoformat(m.group(1))
            except ValueError:
                pass
    return None


def _are_same_story(a, b, max_days=14):
    da, db = _parse_date(a), _parse_date(b)
    if da and db and abs((da - db).days) > max_days:
        return False

    ta = _tokens(a.get("title") or "")
    tb = _tokens(b.get("title") or "")
    if not ta or not tb:
        return False
    sa, sb = set(ta), set(tb)
    inter = sa & sb
    union = sa | sb
    if not inter:
        return False

    jacc = len(inter) / float(len(union))
    overlap = len(inter) / float(min(len(sa), len(sb)))

    # Distinctive (non-generic) shared tokens
    spec_a = sa - GENERIC_DOMAIN_TOKENS
    spec_b = sb - GENERIC_DOMAIN_TOKENS
    spec_inter = spec_a & spec_b

    # Shared bigrams & proper entities
    bg_inter = _bigrams(ta) & _bigrams(tb)
    ent_inter = _extract_entities(a.get("title") or "") & _extract_entities(b.get("title") or "")

    # Rule 1: Strong overall lexical similarity
    if jacc >= 0.42 and len(spec_inter) >= 1:
        return True
    if overlap >= 0.55 and len(inter) >= 4 and len(spec_inter) >= 2:
        return True

    # Rule 2: Shared multi-word proper entity (e.g. "mount pleasant", "oklahoma city") + shared topic tokens
    if ent_inter and len(inter) >= 3 and (overlap >= 0.35 or len(spec_inter) >= 2):
        return True

    # Rule 3: Shared distinctive bigram + at least 4 overlapping tokens (e.g., BARK Act / bipartisan senate shelter bill)
    non_generic_bg = [bg for bg in bg_inter if any(w not in GENERIC_DOMAIN_TOKENS for w in bg.split())]
    if non_generic_bg and len(inter) >= 4 and overlap >= 0.45:
        return True

    # Rule 4: Both mention "bipartisan" + "senate" + "shelter" (or similar 3+ specific tokens + pass/bill)
    if len(spec_inter) >= 2 and len(inter) >= 5 and overlap >= 0.50:
        return True

    return False


def _lead_score(item, triage_map=None):
    """Higher score = better lead article for a cluster."""
    score = 0
    iid = item.get("id") or ""
    if triage_map:
        st = (triage_map.get(iid) or "").lower()
        if st in ("saved", "share"):
            score += 100
    title = (item.get("title") or "").lower()
    # Prefer outcome/passed articles over "to vote" / "proposed" previews
    if re.search(r"\b(passes|passed|bans|banned|approves|approved|adopts|adopted|signs|signed)\b", title):
        score += 20
    if re.search(r"\b(to vote|proposed|could ban|weighs|considers)\b", title):
        score -= 10
    # Prefer more specific/informative headline (moderate length)
    score += min(len(title), 110) * 0.1
    d = _parse_date(item)
    if d:
        score += (d - datetime.date(2025, 1, 1)).days * 0.05
    return score


def cluster_articles(items, triage_map=None, max_days=14):
    """Group duplicate articles into clusters.

    Returns a list of clustered lead-article dicts (copies), each augmented with:
      - cluster_id: lead article id
      - cluster_ids: list of all article ids in the cluster (lead first)
      - also_covered_by: list of {id, title, source, url, published} for secondary articles
    If triage_map is supplied (id -> 'saved'|'skipped'|'review' or 'Share'|'Skip'),
    a cluster is considered 'saved' if ANY member is 'saved'/'Share'.
    """
    n = len(items)
    parent = list(range(n))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(x, y):
        rx, ry = find(x), find(y)
        if rx != ry:
            parent[ry] = rx

    for i in range(n):
        for j in range(i + 1, n):
            if _are_same_story(items[i], items[j], max_days=max_days):
                union(i, j)

    groups = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(items[i])

    clustered = []
    # Preserve approximate original order using earliest index in each group
    ordered_groups = sorted(groups.items(), key=lambda kv: kv[0])
    for _, members in ordered_groups:
        ranked = sorted(members, key=lambda it: _lead_score(it, triage_map), reverse=True)
        lead = dict(ranked[0])
        others = ranked[1:]
        lead["cluster_id"] = lead.get("id") or ""
        lead["cluster_ids"] = [m.get("id") or "" for m in ranked if m.get("id")]
        lead["also_covered_by"] = [
            {
                "id": m.get("id") or "",
                "title": m.get("title") or "",
                "source": m.get("source") or "",
                "url": m.get("url") or "",
                "published": m.get("published") or m.get("published_date") or m.get("date") or "",
            }
            for m in others
        ]
        clustered.append(lead)
    return clustered


def annotate_items_with_clusters(items, triage_map=None, max_days=14):
    """Return a mapping of article_id -> {cluster_id, is_lead, cluster_ids, also_covered_by}."""
    clusters = cluster_articles(items, triage_map=triage_map, max_days=max_days)
    by_id = {}
    for c in clusters:
        cid = c["cluster_id"]
        for idx, mid in enumerate(c["cluster_ids"]):
            by_id[mid] = {
                "cluster_id": cid,
                "is_lead": idx == 0,
                "cluster_ids": c["cluster_ids"],
                "also_covered_by": c["also_covered_by"] if idx == 0 else [],
            }
    return clusters, by_id
