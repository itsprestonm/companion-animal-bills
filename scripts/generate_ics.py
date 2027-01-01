#!/usr/bin/env python3
"""Generate public ICS calendar feeds for hearings, upcoming votes, and 2027 session deadlines.

Published to feeds/calendar-<token>-priority.ics, feeds/calendar-<token>-watch.ics,
and feeds/calendar-<token>-all.ics. The random token lives in private config.json
(which is encrypted inside tracker.enc.json) so the URL stays stable across refreshes
while remaining unguessable.

Includes ONLY minimal, non-sensitive fields: bill number, state, short title, committee,
time, location, and official bill link. Never includes notes, positions, or private data.
"""
import datetime
import hashlib
import json
import os
import re
import secrets

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FEEDS_DIR = os.path.join(ROOT, "feeds")
SITE_BASE = "https://itsprestonm.github.io/companion-animal-bills"

VTIMEZONE_CHICAGO = [
    "BEGIN:VTIMEZONE",
    "TZID:America/Chicago",
    "X-LIC-LOCATION:America/Chicago",
    "BEGIN:DAYLIGHT",
    "TZOFFSETFROM:-0600",
    "TZOFFSETTO:-0500",
    "TZNAME:CDT",
    "DTSTART:19700308T020000",
    "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU",
    "END:DAYLIGHT",
    "BEGIN:STANDARD",
    "TZOFFSETFROM:-0500",
    "TZOFFSETTO:-0600",
    "TZNAME:CST",
    "DTSTART:19701101T020000",
    "RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU",
    "END:STANDARD",
    "END:VTIMEZONE",
]


def _ics_escape(text):
    s = str(text or "").replace("\\", "\\\\")
    s = s.replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\\n")
    s = s.replace(";", "\\;").replace(",", "\\,")
    return s


def _fold_line(line):
    """Fold ICS line at 75 octets per RFC 5545."""
    raw = line.encode("utf-8")
    if len(raw) <= 75:
        return line
    out = []
    cur = ""
    for ch in line:
        cand = cur + ch
        if len(cand.encode("utf-8")) > (75 if not out else 74):
            out.append(cur)
            cur = ch
        else:
            cur = cand
    if cur:
        out.append(cur)
    return "\r\n ".join(out)


def _uid(prefix, *parts):
    h = hashlib.sha256("|".join(str(p or "") for p in parts).encode("utf-8")).hexdigest()[:16]
    return "%s-%s@companion-animal-bills.local" % (prefix, h)


def _parse_iso_date(s):
    m = re.search(r"(\d{4}-\d{2}-\d{2})", str(s or ""))
    if not m:
        return None
    try:
        return datetime.date.fromisoformat(m.group(1))
    except ValueError:
        return None


def _parse_time_hm(t):
    s = str(t or "").strip()
    if not s:
        return None
    m = re.match(r"^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$", s, re.I)
    if not m:
        return None
    hh, mm = int(m.group(1)), int(m.group(2))
    ampm = (m.group(3) or "").upper()
    if ampm == "PM" and hh < 12:
        hh += 12
    elif ampm == "AM" and hh == 12:
        hh = 0
    if 0 <= hh <= 23 and 0 <= mm <= 59:
        return hh, mm
    return None


def _build_event(uid, summary, date_obj, time_str="", duration_min=60, location="", description="", url=""):
    dtstamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    lines = [
        "BEGIN:VEVENT",
        "UID:" + uid,
        "DTSTAMP:" + dtstamp,
    ]
    hm = _parse_time_hm(time_str)
    if hm:
        hh, mm = hm
        start_dt = datetime.datetime(date_obj.year, date_obj.month, date_obj.day, hh, mm, 0)
        end_dt = start_dt + datetime.timedelta(minutes=duration_min)
        lines.append("DTSTART;TZID=America/Chicago:" + start_dt.strftime("%Y%m%dT%H%M%S"))
        lines.append("DTEND;TZID=America/Chicago:" + end_dt.strftime("%Y%m%dT%H%M%S"))
    else:
        next_day = date_obj + datetime.timedelta(days=1)
        lines.append("DTSTART;VALUE=DATE:" + date_obj.strftime("%Y%m%d"))
        lines.append("DTEND;VALUE=DATE:" + next_day.strftime("%Y%m%d"))

    lines.append("SUMMARY:" + _ics_escape(summary))
    if location:
        lines.append("LOCATION:" + _ics_escape(location))
    if description:
        lines.append("DESCRIPTION:" + _ics_escape(description))
    if url:
        lines.append("URL:" + str(url).strip())
    lines.append("END:VEVENT")
    return lines


def _render_calendar(cal_name, events):
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Companion Animal Policy Tracker//Calendar//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        "X-WR-CALNAME:" + _ics_escape(cal_name),
        "X-WR-TIMEZONE:America/Chicago",
    ]
    lines.extend(VTIMEZONE_CHICAGO)
    for ev in events:
        lines.extend(ev)
    lines.append("END:VCALENDAR")
    return "\r\n".join(_fold_line(l) for l in lines) + "\r\n"


def ensure_ics_token(private_dir):
    env_tok = (os.environ.get("ICS_FEED_TOKEN") or "").strip()
    if env_tok:
        return env_tok
    cfg_path = os.path.join(private_dir, "config.json")
    cfg = {}
    if os.path.exists(cfg_path):
        try:
            with open(cfg_path, encoding="utf-8") as f:
                cfg = json.load(f)
        except Exception:
            cfg = {}
    tok = (cfg.get("icsToken") or "").strip()
    if not tok:
        tok = secrets.token_hex(20)
        cfg["icsToken"] = tok
        os.makedirs(private_dir, mode=0o700, exist_ok=True)
        tmp = cfg_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(cfg, f, indent=2)
            f.write("\n")
        os.replace(tmp, cfg_path)
    return tok


def _short_title(title, limit=95):
    t = re.sub(r"\s+", " ", (title or "").strip())
    if len(t) <= limit:
        return t
    return t[:limit].rsplit(" ", 1)[0].rstrip(",;:") + "..."


def _bill_events(bills, campaign_bills, triage_map, allowed_tiers, today):
    events = []
    cutoff = today - datetime.timedelta(days=1)
    for b in bills:
        bid = b.get("id") or ""
        tier = triage_map.get(bid, "inbox")
        if tier not in allowed_tiers:
            continue
        ec = campaign_bills.get(bid) or {}
        jur = b.get("jurisdiction") or ""
        num = b.get("number") or ""
        short = _short_title(b.get("title") or "")
        url = b.get("official_url") or ""

        # Hearings & scheduled floor votes
        for h in (ec.get("hearings") or []):
            d = _parse_iso_date(h.get("date"))
            if not d or d < cutoff:
                continue
            htype = (h.get("type") or "Hearing").strip()
            comm = (h.get("committee") or "").strip()
            loc = (h.get("location") or "").strip()
            tstr = (h.get("time") or "").strip()
            summary = "%s %s — %s: %s" % (jur, num, htype, short) if short else "%s %s — %s" % (jur, num, htype)
            desc_parts = ["Bill: %s %s" % (jur, num)]
            if short:
                desc_parts.append("Title: " + short)
            if comm:
                desc_parts.append("Committee: " + comm)
            if loc:
                desc_parts.append("Location: " + loc)
            if url:
                desc_parts.append("Official link: " + url)
            events.append(_build_event(
                uid=_uid("hearing", bid, d.isoformat(), tstr, comm or htype),
                summary=summary,
                date_obj=d,
                time_str=tstr,
                location=loc or comm,
                description="\n".join(desc_parts),
                url=url,
            ))
    return events


def _deadline_events(deadlines, active_states, today):
    events = []
    cutoff = today - datetime.timedelta(days=7)
    default_src = (deadlines or {}).get("source_url") or ""
    states_map = (deadlines or {}).get("states") or {}
    milestones = [
        ("start_date", "convene", "2027 Legislative Session Convenes"),
        ("house_intro_deadline", "hintro", "House Bill Intro Deadline"),
        ("senate_intro_deadline", "sintro", "Senate Bill Intro Deadline"),
        ("crossover_deadline", "crossover", "Crossover Deadline"),
        ("end_date", "adjourn", "2027 Session Adjournment Target"),
    ]
    for st, info in sorted(states_map.items()):
        if not isinstance(info, dict):
            continue
        if active_states is not None and st not in active_states:
            continue
        src_url = info.get("source_url") or default_src
        notes = (info.get("notes") or "").strip()
        for field, tag, label in milestones:
            d = _parse_iso_date(info.get(field))
            if not d or d < cutoff:
                continue
            desc = "%s — %s" % (st, label)
            if notes:
                desc += "\nNotes: " + notes
            if src_url:
                desc += "\nSource: " + src_url
            events.append(_build_event(
                uid=_uid(tag, st, d.isoformat()),
                summary="%s — %s" % (st, label),
                date_obj=d,
                description=desc,
                url=src_url,
            ))
    return events


def _enacted_events(enacted_laws, today):
    events = []
    cutoff = today - datetime.timedelta(days=7)
    for law in (enacted_laws or []):
        d = _parse_iso_date(law.get("effective_date_iso"))
        if not d or d < cutoff:
            continue
        events.append(_build_event(
            uid=_uid("effective", law.get("bill_id"), d.isoformat()),
            summary="%s %s — Effective Date: %s" % (law.get("state") or "", law.get("number") or "", _short_title(law.get("title") or "")),
            date_obj=d,
            description="Enacted law effective date for %s %s.\n%s" % (law.get("state") or "", law.get("number") or "", law.get("url") or ""),
            url=law.get("url") or "",
        ))
    return events


def generate_ics_feeds(data, private_dir, triage_map, log=None):
    """Generate Priority, Watch, and Combined ICS feeds under feeds/ and record paths in data['meta']['ics_feeds']."""
    token = ensure_ics_token(private_dir)
    os.makedirs(FEEDS_DIR, exist_ok=True)
    bills = data.get("bills") or []
    campaign = (data.get("meta") or {}).get("campaign") or {}
    campaign_bills = campaign.get("bills") or {}
    deadlines = campaign.get("session_deadlines") or {}
    today = datetime.date.today()

    priority_states = {b.get("jurisdiction") for b in bills if triage_map.get(b.get("id"), "inbox") == "priority" and b.get("jurisdiction")}
    watch_states = {b.get("jurisdiction") for b in bills if triage_map.get(b.get("id"), "inbox") == "watch" and b.get("jurisdiction")}
    tracked_states = priority_states | watch_states

    prio_hearings = _bill_events(bills, campaign_bills, triage_map, {"priority"}, today)
    watch_hearings = _bill_events(bills, campaign_bills, triage_map, {"watch"}, today)
    prio_deadlines = _deadline_events(deadlines, priority_states or tracked_states, today)
    all_deadlines = _deadline_events(deadlines, None, today)
    eff_events = _enacted_events(campaign.get("enacted_laws") or [], today)

    feeds = {
        "priority": {
            "filename": "calendar-%s-priority.ics" % token,
            "name": "Companion Animal Bills — Priority Hearings & Deadlines",
            "events": prio_hearings + prio_deadlines + eff_events,
            "hearings_count": len(prio_hearings),
            "deadlines_count": len(prio_deadlines),
        },
        "watch": {
            "filename": "calendar-%s-watch.ics" % token,
            "name": "Companion Animal Bills — Watch Hearings",
            "events": watch_hearings,
            "hearings_count": len(watch_hearings),
            "deadlines_count": 0,
        },
        "all": {
            "filename": "calendar-%s-all.ics" % token,
            "name": "Companion Animal Bills — Priority + Watch & 2027 Deadlines",
            "events": prio_hearings + watch_hearings + all_deadlines + eff_events,
            "hearings_count": len(prio_hearings) + len(watch_hearings),
            "deadlines_count": len(all_deadlines),
        },
    }

    meta_feeds = {}
    for key, spec in feeds.items():
        path = os.path.join(FEEDS_DIR, spec["filename"])
        ics_text = _render_calendar(spec["name"], spec["events"])
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8", newline="") as f:
            f.write(ics_text)
        os.replace(tmp, path)
        rel = "feeds/" + spec["filename"]
        meta_feeds[key] = {
            "path": rel,
            "url": "%s/%s" % (SITE_BASE, rel),
            "events": len(spec["events"]),
            "hearings": spec["hearings_count"],
            "deadlines": spec["deadlines_count"],
        }

    data.setdefault("meta", {})["ics_feeds"] = meta_feeds
    if log is not None:
        log.append(
            "ics feeds generated: priority=%d events, watch=%d events, all=%d events"
            % (meta_feeds["priority"]["events"], meta_feeds["watch"]["events"], meta_feeds["all"]["events"])
        )
    return meta_feeds
