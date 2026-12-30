#!/usr/bin/env python3
"""Process user-requested bills from the Manual Adds sheet through the sync bridge."""
import datetime as dt
import html
import ipaddress
import json
import os
import re
import socket
import time
import urllib.error
import urllib.parse
import urllib.request

import api_sweep
import campaign_enrich
import monitor
import session_filter


class Deferred(Exception):
    pass


PREFIXES = {
    "HOUSE FILE": "HF", "SENATE FILE": "SF", "HOUSE BILL": "HB", "SENATE BILL": "SB",
    "ASSEMBLY BILL": "AB", "LEGISLATIVE BILL": "LB", "LEGISLATIVE DOCUMENT": "LD",
    "HOUSE RESOLUTION": "HR", "SENATE RESOLUTION": "SR",
}
CONGRESS = {
    "house-bill": "HR", "senate-bill": "S", "house-resolution": "HRES",
    "senate-resolution": "SRES", "house-joint-resolution": "HJRES",
    "senate-joint-resolution": "SJRES", "house-concurrent-resolution": "HCONRES",
    "senate-concurrent-resolution": "SCONRES",
}


def normalize(number, jur=""):
    s = str(number or "").strip().upper()
    for a, b in sorted(PREFIXES.items(), key=lambda x: -len(x[0])):
        if s.startswith(a):
            if jur == "Federal" and a == "HOUSE BILL":
                b = "HR"
            elif jur == "Federal" and a == "SENATE BILL":
                b = "S"
            s = b + s[len(a):]
            break
    s = re.sub(r"[.\s#_-]+", "", s)
    m = re.fullmatch(r"([A-Z]{1,8})0*(\d{1,6})([A-Z]?)", s)
    if not m:
        return ""
    p, n, suffix = m.groups()
    if jur == "Federal":
        if p == "HR" and n:
            return "H.R. " + str(int(n)) + suffix
        if p == "S":
            return "S. " + str(int(n)) + suffix
    return p + " " + str(int(n)) + suffix


def keynum(number):
    return api_sweep.norm_number(str(number or ""))


def jurisdiction(value, rb):
    j = rb.jurisdiction_of({"jurisdiction": str(value or "").strip()})
    for name in rb.STATE_ABBR:
        if j.lower() == name.lower():
            return name
    return j


def extract_number(text, jur=""):
    text = urllib.parse.unquote(text or "")
    compact_words = re.sub(r"(?<=[A-Za-z])\.(?=[A-Za-z]|\d|\s)", "", text)
    for label, p in sorted(PREFIXES.items(), key=lambda x: -len(x[0])):
        m = re.search(r"\b" + label.replace(" ", r"[\s_-]+") + r"[\s#_-]*(\d{1,6})\b", compact_words, re.I)
        if m:
            return normalize(label + " " + m.group(1), jur)
    rx = r"(?i)(?<![A-Z0-9])(H\.?J\.?R\.?|S\.?J\.?R\.?|HCONRES|SCONRES|HJRES|SJRES|HRES|SRES|HB|SB|HF|SF|AB|LB|LD|HR|SR|HCR|SCR|ACR|LC|LD|H|S|A|B)[\s_.-]*0*(\d{1,5})(?!\d)"
    m = re.search(rx, text)
    if m:
        return normalize(m.group(1) + m.group(2), jur)
    return ""


def parse_url(url, rb):
    out = {"jurisdiction": "", "number": "", "os_id": "", "session": ""}
    if not url:
        return out
    u = urllib.parse.urlsplit(url)
    if u.scheme not in ("http", "https") or not u.hostname:
        raise ValueError("The pasted URL must be an http or https link.")
    host = u.hostname.lower()
    path = urllib.parse.unquote(u.path + ("/" + u.fragment if u.fragment else ""))
    parts = [x for x in path.split("/") if x]
    q = urllib.parse.parse_qs(u.query)
    ql = {k.lower(): v[-1] for k, v in q.items() if v}

    if host.endswith("legiscan.com") and parts:
        out["jurisdiction"] = rb.ABBR_STATE.get(parts[0].upper(), "")
        if len(parts) >= 3 and parts[1].lower() in ("bill", "text"):
            out["number"] = normalize(parts[2], out["jurisdiction"])
        if len(parts) >= 4 and re.match(r"20\d\d", parts[3]):
            out["session"] = parts[3]
    elif host.endswith("openstates.org") or host.endswith("pluralpolicy.com"):
        m = re.search(r"ocd-bill/[0-9a-fA-F-]{36}", path)
        if m:
            out["os_id"] = m.group(0)
        if parts and parts[0].upper() in rb.ABBR_STATE:
            out["jurisdiction"] = rb.ABBR_STATE[parts[0].upper()]
        if "bills" in parts:
            i = parts.index("bills")
            if len(parts) > i + 2 and not parts[i + 1].startswith("ocd-bill"):
                out["session"] = parts[i + 1]
                out["number"] = normalize(parts[i + 2], out["jurisdiction"])
    elif host == "congress.gov" or host.endswith(".congress.gov") or host.endswith("govinfo.gov"):
        out["jurisdiction"] = "Federal"
        m = re.search(r"/bill/(\d+)(?:st|nd|rd|th)-congress/([a-z-]+)/(\d+)", path, re.I)
        if m and m.group(2).lower() in CONGRESS:
            out["number"] = normalize(CONGRESS[m.group(2).lower()] + m.group(3), "Federal")
            out["session"] = str(1787 + 2 * int(m.group(1)))
        m = re.search(r"BILLS?-(\d+)([a-z]+)(\d+)", path, re.I)
        if m and not out["number"]:
            out["number"] = normalize(m.group(2) + m.group(3), "Federal")
            out["session"] = str(1787 + 2 * int(m.group(1)))

    if not out["jurisdiction"]:
        labels = host.split(".")
        # Match state postal abbreviations in domains such as house.mo.gov and ia.us.
        if len(labels) >= 2 and labels[-1] in ("gov", "us", "org"):
            for lab in reversed(labels[:-1]):
                if lab.upper() in rb.ABBR_STATE and lab.upper() not in ("US",):
                    out["jurisdiction"] = rb.ABBR_STATE[lab.upper()]
                    break
        if not out["jurisdiction"]:
            for name in rb.STATE_ABBR:
                if name != "Federal" and name.lower().replace(" ", "") in host.replace("-", ""):
                    out["jurisdiction"] = name
                    break
            extra = {
                "legis.iowa.gov": "Iowa", "house.mo": "Missouri", "njleg": "New Jersey",
                "nysenate": "New York", "nyassembly": "New York", "flsenate": "Florida",
                "myfloridahouse": "Florida", "azleg": "Arizona", "alaleg": "Alabama",
                "akleg": "Alaska", "arkleg": "Arkansas", "mgaleg": "Maryland",
                "scstatehouse": "South Carolina", "malegislature": "Massachusetts",
                "ncleg": "North Carolina", "nh.gov": "New Hampshire", "ilga": "Illinois",
                "palegis": "Pennsylvania", "ca.gov": "California", "kslegislature": "Kansas",
                "oklegislature": "Oklahoma", "legis.la.gov": "Louisiana", "plains": "",
                "cga.ct.gov": "Connecticut", "legislature.maine.gov": "Maine",
                "leg.state.ri.us": "Rhode Island", "revisor.mn.gov": "Minnesota",
                "senate.mn": "Minnesota", "house.mn": "Minnesota", "leginfo.legislature.ca.gov": "California",
            }
            if not out["jurisdiction"]:
                for part, name in extra.items():
                    if name and part in host:
                        out["jurisdiction"] = name
                        break
            known = {
                "flsenate.gov": "Florida", "legmt.gov": "Montana", "myfloridahouse.gov": "Florida", "njleg.state.nj.us": "New Jersey",
                "nysenate.gov": "New York", "nyassembly.gov": "New York", "alaleg.gov": "Alabama",
                "akleg.gov": "Alaska", "azleg.gov": "Arizona", "arkleg.state.ar.us": "Arkansas",
                "mgaleg.maryland.gov": "Maryland", "scstatehouse.gov": "South Carolina",
                "malegislature.gov": "Massachusetts", "ncleg.gov": "North Carolina",
                "ilga.gov": "Illinois", "palegis.us": "Pennsylvania", "legis.wi.gov": "Wisconsin",
            }
            for dom, name in known.items():
                if host == dom or host.endswith("." + dom):
                    out["jurisdiction"] = name
                    break

    jur = out["jurisdiction"]
    if not out["number"]:
        bt = ql.get("billtype") or ql.get("bill_type")
        bn = ql.get("billnumber") or ql.get("bill_number")
        if bt and bn and re.fullmatch(r"[A-Za-z. ]+", bt) and re.fullmatch(r"\d+[A-Za-z]?", bn):
            out["number"] = normalize(bt + bn, jur)
        if not out["number"]:
            preferred = ["bill", "billno", "billnumber", "bill_number", "billnum", "billnumbers",
                         "root", "txtbillnumber", "measure", "identifier", "id"]
            for k in preferred:
                if k in ql:
                    n = normalize(ql[k], jur) or extract_number(ql[k], jur)
                    if n:
                        out["number"] = n
                        break
        if not out["number"]:
            m = re.search(r"/(house|senate|assembly)/(\d+)(?:/|$)", path, re.I)
            if m and jur == "Indiana":
                out["number"] = normalize(("HB" if m.group(1).lower() == "house" else "SB") + m.group(2), jur)
        if not out["number"]:
            # Later path segments usually contain the bill itself; skip session labels such as b2025_26.
            for segment in reversed(parts):
                if re.fullmatch(r"(?i)b?20\d\d(?:[_-]\d{2,4})?", segment):
                    continue
                n = extract_number(segment, jur)
                if n:
                    out["number"] = n
                    break
    if not out["session"]:
        m = re.search(r"(?<!\d)(20[1-3]\d)(?!\d{2})", path)
        if m:
            out["session"] = m.group(1)
        for k in ("year", "sy"):
            if re.fullmatch(r"20\d\d", ql.get(k, "")):
                out["session"] = ql[k]
    return out


def public_page_number(url, jur):
    """Read a public legislature page when its URL contains only an internal ID."""
    def check(u):
        p = urllib.parse.urlsplit(u)
        if p.scheme not in ("http", "https") or not p.hostname:
            raise ValueError("Unsupported URL")
        for info in socket.getaddrinfo(p.hostname, p.port or (443 if p.scheme == "https" else 80)):
            if not ipaddress.ip_address(info[4][0]).is_global:
                raise ValueError("URL does not point to a public site")

    class Redirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            check(newurl)
            return super().redirect_request(req, fp, code, msg, headers, newurl)

    check(url)
    req = urllib.request.Request(url, headers={"User-Agent": monitor.UA})
    with urllib.request.build_opener(Redirect).open(req, timeout=20) as r:
        raw = r.read(500000).decode("utf-8", "ignore")
    for tag in ("title", "h1", "h2"):
        for m in re.findall(r"<" + tag + r"[^>]*>(.*?)</" + tag + r">", raw, re.I | re.S)[:5]:
            text = html.unescape(re.sub(r"<[^>]+>", " ", m))
            n = extract_number(text, jur)
            if n:
                return n
    return ""


class Client:
    def __init__(self, pdir):
        self.path = api_sweep.state_file_path(pdir)
        self.state = api_sweep.load_state(self.path)
        self.calls = {"legiscan": 0, "openstates": 0}
        self.last_os = 0.0

    def call(self, provider, params, detail=None):
        key = os.environ.get("LEGISCAN_API_KEY" if provider == "legiscan" else "OPENSTATES_API_KEY", "").strip()
        if not key:
            raise Deferred(provider + " API key is unavailable")
        day = api_sweep.utc_today()
        usage = self.state[provider + "_usage"]
        cap = min(250 if provider == "legiscan" else 160,
                  int(os.environ.get("LEGISCAN_DAILY_BUDGET" if provider == "legiscan" else "OPENSTATES_DAILY_BUDGET")
                      or (250 if provider == "legiscan" else 160)))
        if int(usage.get(day, 0)) >= cap or self.calls[provider] >= (30 if provider == "legiscan" else 12):
            raise Deferred(("LegiScan" if provider == "legiscan" else "Open States") + " API budget reached; will retry")
        if provider == "legiscan":
            time.sleep(0.6)
        else:
            time.sleep(max(0, 6.5 - (time.time() - self.last_os)))
        if provider == "legiscan":
            url = "https://api.legiscan.com/?" + urllib.parse.urlencode({"key": key, **params})
            headers = {}
        else:
            endpoint = "https://v3.openstates.org/bills"
            if detail:
                endpoint += "/" + urllib.parse.quote(detail, safe=":")
            url = endpoint + "?" + urllib.parse.urlencode(params, doseq=True)
            headers = {"X-API-KEY": key}
        usage[day] = int(usage.get(day, 0)) + 1
        self.calls[provider] += 1
        api_sweep.save_state(self.path, self.state)
        if provider == "openstates":
            self.last_os = time.time()
        return api_sweep._http_json(url, headers=headers, timeout=30)


def session_score(years, wanted):
    years = [int(y) for y in years if str(y).isdigit()]
    if wanted:
        wy = re.findall(r"20\d\d", wanted)
        if wy:
            w = int(wy[0])
            if len(years) >= 2 and min(years) <= w <= max(years):
                return 10000
            if w in years:
                return 10000
    return max(years or [0])


def legiscan_result(b, jur):
    hist = [h for h in (b.get("history") or []) if isinstance(h, dict)]
    last = hist[-1] if hist else {}
    sess = b.get("session") if isinstance(b.get("session"), dict) else {}
    enrich = campaign_enrich._parse_legiscan_bill(b, jur)
    enrich["fetched_at"] = time.time()
    c = {
        "jurisdiction": jur,
        "number": normalize(b.get("bill_number"), jur) or str(b.get("bill_number") or ""),
        "title": (b.get("title") or "").strip(),
        "description": (b.get("description") or "").strip(),
        "last_action": last.get("action") or "",
        "last_action_date": last.get("date") or b.get("status_date") or "",
        "filed": api_sweep._legiscan_filed_date(b),
        "sponsor": api_sweep._legiscan_primary_sponsor(b),
        "url": (b.get("state_link") or b.get("url") or "").strip(),
        "source": "legiscan",
        "session": sess.get("session_title") or "",
        "session_kind": session_filter.legiscan_session(sess) or "manual",
        "prefile_session": bool(sess.get("prefile")),
        "sast_companions": api_sweep._legiscan_companions(b),
    }
    return c, enrich


def openstates_result(b, jur, rb):
    org = ((b.get("jurisdiction") or {}).get("name") or "").strip()
    actual = jurisdiction(org, rb) if org else jur
    sponsors = []
    for s in b.get("sponsorships") or []:
        if s.get("name"):
            name = s["name"].strip()
            person = s.get("person") if isinstance(s.get("person"), dict) else {}
            sponsors.append({
                "id": "name:%s:%s" % (actual.lower(), name.lower()),
                "name": name,
                "role": "Primary" if s.get("primary") else "Cosponsor",
                "party": person.get("party") or "",
                "district": "",
                "chamber_role": ((b.get("from_organization") or {}).get("name") or ""),
                "url": "",
            })
    sources = [s.get("url") for s in (b.get("sources") or []) if isinstance(s, dict) and s.get("url")]
    abstracts = [a.get("abstract") for a in (b.get("abstracts") or []) if isinstance(a, dict) and a.get("abstract")]
    companions = []
    for r in b.get("related_bills") or []:
        rel = str(r.get("relation_type") or "").lower()
        if r.get("identifier") and any(w in rel for w in ("companion", "identical", "same")):
            companions.append(r["identifier"])
    session = str(b.get("session") or "")
    sm = re.findall(r"20\d\d", session)
    ys = int(sm[0]) if sm else 0
    ye = int(sm[-1]) if sm else 0
    if len(sm) == 1:
        m = re.search(r"(20\d\d)[-/](\d\d)$", session)
        if m:
            ye = int(sm[0][:2] + m.group(2))
    c = {
        "jurisdiction": actual,
        "number": normalize(b.get("identifier"), actual) or str(b.get("identifier") or ""),
        "title": (b.get("title") or "").strip(),
        "description": abstracts[0] if abstracts else "",
        "last_action": b.get("latest_action_description") or "",
        "last_action_date": (b.get("latest_action_date") or "")[:10],
        "filed": (b.get("first_action_date") or "")[:10],
        "sponsor": ", ".join(s["name"] for s in sponsors if s["role"] == "Primary"),
        "url": sources[0] if sources else (b.get("openstates_url") or ""),
        "source": "openstates",
        "session": session,
        "session_kind": session_filter.openstates_session({"identifier": session, "name": session}, [], rb.STATE_ABBR.get(actual, "")) or "manual",
    }
    if ys:
        c["session_year_start"] = ys
        c["session_year_end"] = ye
    c["sast_companions"] = companions
    enrich = {
        "bill_id_ls": None, "change_hash": "", "hearings": [], "sponsors": sponsors,
        "committee": None, "votes": [], "last_action": c["last_action"],
        "last_action_date": c["last_action_date"], "fetched_at": time.time(),
    }
    return c, enrich


def lookup(client, jur, number, parsed, rb):
    errors = []
    deferred = False
    ab = rb.STATE_ABBR.get(jur, "").upper()
    wanted = parsed.get("session") or ""
    if os.environ.get("LEGISCAN_API_KEY", "").strip() and jur and number:
        try:
            for year in (2, 1):
                res = client.call("legiscan", {"op": "getSearch", "state": ab,
                                             "query": keynum(number), "year": year, "page": 1})
                if not res or res.get("status") != "OK":
                    raise RuntimeError("LegiScan search error")
                sr = res.get("searchresult") or {}
                items = sr.values() if isinstance(sr, dict) else sr
                hits = [x for x in items if isinstance(x, dict)
                        and str(x.get("state") or "").upper() == ab
                        and keynum(x.get("bill_number")) == keynum(number)]
                if not hits:
                    continue

                def hit_score(x):
                    url = urllib.parse.unquote(str(x.get("url") or ""))
                    years = re.findall(r"(?<!\d)(20[1-3]\d)", url)
                    if not years:
                        years = re.findall(r"(?<!\d)(20[1-3]\d)", str(x.get("last_action_date") or ""))
                    return (session_score(years, wanted), str(x.get("last_action_date") or ""), int(x.get("bill_id") or 0))

                hits.sort(key=hit_score, reverse=True)
                # Fetch at most the best candidate; inspect up to two if the pasted URL names a past session.
                chosen = None
                for hit in hits[:2]:
                    full = client.call("legiscan", {"op": "getBill", "id": hit["bill_id"]})
                    b = (full or {}).get("bill")
                    if not full or full.get("status") != "OK" or not isinstance(b, dict):
                        raise RuntimeError("LegiScan bill lookup error")
                    if str(b.get("state") or "").upper() != ab or keynum(b.get("bill_number")) != keynum(number):
                        continue
                    if chosen is None:
                        chosen = b
                    if not wanted:
                        break
                    sess = b.get("session") or {}
                    if session_score([sess.get("year_start"), sess.get("year_end")], wanted) == 10000:
                        chosen = b
                        break
                if chosen:
                    return legiscan_result(chosen, jur), ""
                break
        except Deferred as e:
            deferred = True
            errors.append(str(e))
        except Exception as e:
            deferred = True
            errors.append("LegiScan lookup failed (" + type(e).__name__ + ")")

    if os.environ.get("OPENSTATES_API_KEY", "").strip() and (jur or parsed.get("os_id")):
        try:
            includes = ["sponsorships", "sources", "abstracts", "actions", "related_bills"]
            if parsed.get("os_id"):
                b = client.call("openstates", {"include": includes}, detail=parsed["os_id"])
                if b and b.get("identifier"):
                    result = openstates_result(b, jur, rb)
                    if (not jur or result[0]["jurisdiction"] == jur) and (not number or keynum(result[0]["number"]) == keynum(number)):
                        return result, ""
            elif number:
                params = {"jurisdiction": ab.lower(), "identifier": number,
                          "sort": "updated_desc", "per_page": 20, "include": includes}
                if wanted and parsed.get("from_openstates_session"):
                    params["session"] = wanted
                res = client.call("openstates", params)
                hits = [b for b in (res or {}).get("results", [])
                        if keynum(b.get("identifier")) == keynum(number)
                        and jurisdiction((b.get("jurisdiction") or {}).get("name"), rb) == jur]
                if hits:
                    hits.sort(key=lambda b: (session_score(re.findall(r"20\d\d", str(b.get("session") or "")), wanted),
                                             str(b.get("latest_action_date") or "")), reverse=True)
                    return openstates_result(hits[0], jur, rb), ""
        except Deferred as e:
            deferred = True
            errors.append(str(e))
        except urllib.error.HTTPError as e:
            if e.code != 404:
                deferred = True
            errors.append("Open States lookup failed (HTTP %s)" % e.code)
        except Exception as e:
            deferred = True
            errors.append("Open States lookup failed (" + type(e).__name__ + ")")

    if deferred:
        raise Deferred("; ".join(errors))
    if not os.environ.get("LEGISCAN_API_KEY", "").strip() and not os.environ.get("OPENSTATES_API_KEY", "").strip():
        raise Deferred("Legislative API keys are unavailable in this run")
    return None, "; ".join(errors)


def find_existing(bills, jur="", number="", url="", companions=None):
    n = keynum(number)
    comp = {keynum(x) for x in (companions or []) if x}
    # Exact matches take precedence over companion matches.
    for b in bills:
        bj = b.get("jurisdiction")
        if jur and n and bj == jur and keynum(b.get("number")) == n:
            return b, False
        if url and b.get("official_url") == url:
            return b, False
    for b in bills:
        if jur and b.get("jurisdiction") == jur:
            stored = {keynum(x) for x in (b.get("companion_bills") or [])}
            if (n and n in stored) or keynum(b.get("number")) in comp:
                return b, True
    return None, False


def bridge(cfg, payload=None):
    url = (cfg.get("syncWebhookUrl") or "").strip()
    token = (cfg.get("syncToken") or "").strip()
    if not url:
        return {}
    headers = {"User-Agent": campaign_enrich.UA}
    data = None
    if payload is None:
        url += ("&" if "?" in url else "?") + "token=" + urllib.parse.quote(token)
    else:
        data = json.dumps(dict(payload, token=token)).encode("utf-8")
        headers["Content-Type"] = "text/plain;charset=utf-8"
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data else "GET")
    with urllib.request.urlopen(req, timeout=30) as r:
        result = json.loads(r.read().decode("utf-8", "ignore"))
    if not result.get("ok"):
        raise RuntimeError("Sync bridge rejected manual-add request")
    return result


def bill_payload(b):
    return {
        "billId": b["id"], "jurisdiction": b.get("jurisdiction", ""), "number": b.get("number", ""),
        "companionBills": ", ".join(b.get("companion_bills") or []), "title": b.get("title", ""),
        "issue": b.get("issue", ""), "statusLatest": b.get("last_action", ""),
        "stage": b.get("stage", ""), "url": b.get("official_url", ""),
    }


def publish_enrichment(data, bid, enrich):
    campaign = data.setdefault("meta", {}).setdefault("campaign", {})
    bills = campaign.setdefault("bills", {})
    if bid not in bills or not bills[bid].get("sponsors"):
        committee_key = ""
        comm = enrich.get("committee")
        if comm:
            jur = next((b["jurisdiction"] for b in data["bills"] if b["id"] == bid), "")
            for k, v in (campaign.get("committees") or {}).items():
                if v.get("state") == jur and str(v.get("name", "")).lower() == str(comm.get("name", "")).lower():
                    committee_key = k
                    break
        bills[bid] = {
            "hearings": enrich.get("hearings") or [],
            "sponsors": enrich.get("sponsors") or [],
            "committee": comm, "committee_key": committee_key,
            "votes": enrich.get("votes") or [],
            "similar_bills": [], "related_news": [],
            "last_action": enrich.get("last_action") or "",
            "last_action_date": enrich.get("last_action_date") or "",
        }


def process(data, pdir, today, log, rb):
    """Append resolved manual bills to data. Completion is reported after the data is saved."""
    cfg = campaign_enrich._load_config(pdir)
    try:
        remote = bridge(cfg)
    except Exception as e:
        log.append("manual adds: could not read requests (" + type(e).__name__ + ")")
        return []
    if not (remote.get("capabilities") or {}).get("manualAdds"):
        return []
    requests = []
    bills = data.setdefault("bills", [])
    ids = {b["id"] for b in bills}
    now = dt.datetime.now(dt.timezone.utc)
    for r in remote.get("manualAdds") or []:
        if r.get("status") == "pending":
            requests.append(r)
        elif r.get("status") == "done" and r.get("billId") and r.get("billId") not in ids:
            # Recover a request completed just before an interrupted GitHub publication.
            try:
                updated = dt.datetime.fromisoformat(str(r.get("updatedAt") or "").replace("Z", "+00:00"))
                if updated.tzinfo is None:
                    updated = updated.replace(tzinfo=dt.timezone.utc)
                if (now - updated).total_seconds() < 7 * 24 * 3600:
                    requests.append(dict(r, recovery=True))
            except ValueError:
                pass
    if not requests:
        return []

    client = Client(pdir)
    completions = []

    def finish(r, b, details, duplicate=False, recover=False):
        if recover:
            # The original request may already be marked done for a different rescued ID.
            if r.get("billId") != b["id"]:
                bridge(cfg, {"op": "manual_add_retry", "requestId": r["requestId"]})
        completions.append({"op": "manual_add_update", "requestId": r["requestId"], "status": "done",
                            "bill": bill_payload(b), "details": details, "duplicate": duplicate,
                            "_recover": recover, "_previous": r.get("billId", "")})

    def report(r, status, details):
        try:
            bridge(cfg, {"op": "manual_add_update", "requestId": r["requestId"], "status": status, "details": details})
        except Exception as e:
            log.append("manual adds: status update failed (" + type(e).__name__ + ")")

    for r in requests[:10]:
        try:
            url = (r.get("url") or "").strip()
            parsed = parse_url(url, rb)
            parsed["from_openstates_session"] = bool(parsed.get("session") and re.search(r"openstates\.org|pluralpolicy\.com", url))
            jur = jurisdiction(r.get("jurisdiction"), rb)
            if jur and parsed["jurisdiction"] and jur != parsed["jurisdiction"]:
                raise ValueError("The selected jurisdiction does not match the pasted URL.")
            jur = jur or parsed["jurisdiction"]
            number = normalize(r.get("number"), jur) if r.get("number") else parsed["number"]
            if r.get("number") and not number:
                raise ValueError("Could not read the bill number. Use a format such as HF 12 or HB 12.")
            if number and parsed["number"] and keynum(number) != keynum(parsed["number"]):
                raise ValueError("The bill number does not match the pasted URL.")

            existing, companion = find_existing(bills, jur, number, url if not number else "")
            if existing:
                details = ("Already tracked as a companion of %s %s." if companion else "Already tracked as %s %s.") % (
                    existing["jurisdiction"], existing["number"])
                finish(r, existing, details, duplicate=True, recover=bool(r.get("recovery")))
                continue

            if not number and url and not parsed["os_id"]:
                try:
                    number = public_page_number(url, jur)
                except Exception:
                    number = ""
                if not number:
                    raise ValueError("Could not read a bill number from that URL. Enter the bill number as well.")
            if not jur and not parsed["os_id"]:
                raise ValueError("Select a state or Federal, or paste a URL that identifies the jurisdiction.")

            existing, companion = find_existing(bills, jur, number)
            if existing:
                finish(r, existing, "Already tracked as %s %s." % (existing["jurisdiction"], existing["number"]),
                       duplicate=True, recover=bool(r.get("recovery")))
                continue

            result, error = lookup(client, jur, number, parsed, rb)
            if not result:
                report(r, "not_found", ("Not found in LegiScan or Open States: %s %s. " % (jur, number)) + error)
                continue
            c, enrich = result
            jur = c["jurisdiction"]
            cls = monitor.classify((c.get("title") or "") + " " + (c.get("description") or ""), monitor.load_keywords())
            c["issue"] = cls.get("issue") if cls else "Misc"
            rec = rb.make_record(c, today)
            existing, companion = find_existing(bills, jur, rec["number"], rec.get("official_url"), c.get("sast_companions"))
            if not existing:
                existing = next((b for b in bills if b["id"] == rec["id"]), None)
            if existing:
                finish(r, existing, ("Already tracked as a companion of %s %s." if companion else "Already tracked as %s %s.") %
                       (existing["jurisdiction"], existing["number"]), duplicate=True, recover=bool(r.get("recovery")))
                continue

            rec = rb.combine_and_flag_companions(bills, [rec])[0][0]
            # Reuse an existing cross-chamber companion identified by a matching title.
            linked = {keynum(x) for x in (rec.get("companion_bills") or [])}
            existing = next((b for b in bills if b.get("jurisdiction") == jur and keynum(b.get("number")) in linked), None)
            if existing:
                finish(r, existing, "Already tracked as a companion of %s %s." % (existing["jurisdiction"], existing["number"]),
                       duplicate=True, recover=bool(r.get("recovery")))
                continue
            source = "LegiScan" if c["source"] == "legiscan" else "Open States"
            suffix = (" Companion bill: " + ", ".join(rec["companion_bills"]) + ".") if rec.get("companion_bills") else ""
            rec["status"] = "Manually added from %s on %s. Latest action: %s.%s" % (
                source, rb.readable(today), c.get("last_action") or "not posted", suffix)
            rec["auto_added"] = False
            rec["manual_added"] = True
            rec["added_at"] = rb.now_ct().isoformat()
            rec["manual_added_date"] = today.isoformat()
            for action in rec["actions"].values():
                action["status"] = action.get("status", "").replace("Found by the automatic bill monitor", "Manually added")
            if not rec.get("official_url") and url:
                rec["official_url"] = url
            bills.append(rec)
            # Manual inclusion supersedes any earlier session-cleanup removal.
            meta = data.setdefault("meta", {})
            if meta.get("removed_by_session_cleanup"):
                meta["removed_by_session_cleanup"] = [
                    x for x in meta["removed_by_session_cleanup"]
                    if not (x.get("id") == rec["id"] or
                            (x.get("jurisdiction") == jur and keynum(x.get("number")) == keynum(rec["number"])))
                ]
            client.state.setdefault("bill_enrich_cache", {})[rec["id"]] = enrich
            for sp in enrich.get("sponsors") or []:
                if sp.get("people_id"):
                    client.state.setdefault("people_cache", {})[str(sp["people_id"])] = dict(sp)
            api_sweep.save_state(client.path, client.state)
            publish_enrichment(data, rec["id"], enrich)
            campaign = data["meta"]["campaign"]
            similar = campaign_enrich._compute_similar_bills(bills)
            campaign["bills"][rec["id"]]["similar_bills"] = similar.get(rec["id"]) or []
            campaign["bills"][rec["id"]]["related_news"] = (
                campaign_enrich._match_news_to_bills([rec], campaign["bills"], pdir).get(rec["id"]) or [])
            campaign["legislators"] = campaign_enrich._build_legislator_scorecard(
                bills, campaign["bills"], client.state.get("people_cache") or {})
            finish(r, rec, "Added from %s." % source)
        except Deferred as e:
            report(r, "pending", str(e))
        except ValueError as e:
            report(r, "not_found", str(e))
        except Exception as e:
            log.append("manual adds: request deferred (" + type(e).__name__ + ")")
            report(r, "pending", "Lookup temporarily failed; the next run will retry.")
    log.append("manual adds: %d request(s) checked, %d LegiScan call(s), %d Open States call(s)" %
               (min(len(requests), 10), client.calls["legiscan"], client.calls["openstates"]))
    return completions


def complete(completions, pdir, log):
    cfg = campaign_enrich._load_config(pdir)
    for item in completions:
        payload = dict(item)
        recover = payload.pop("_recover", False)
        previous = payload.pop("_previous", "")
        try:
            if recover and previous != payload["bill"]["billId"]:
                bridge(cfg, {"op": "manual_add_retry", "requestId": payload["requestId"]})
            bridge(cfg, payload)
        except Exception as e:
            # The next run finds the already published bill and completes the request.
            log.append("manual adds: completion update failed (" + type(e).__name__ + ")")
