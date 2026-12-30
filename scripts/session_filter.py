#!/usr/bin/env python3
"""Keep 2027-and-later sessions, their prefiles, and live bills carrying into that year."""
import datetime as dt
import re
import urllib.parse
from zoneinfo import ZoneInfo

CT = ZoneInfo("America/Chicago")


def target_year():
    today = dt.datetime.now(CT).date()
    return max(2027, today.year + 1 if today.month >= 11 else today.year)


def num(v):
    try:
        return int(v or 0)
    except (TypeError, ValueError):
        return 0


def date_year(v):
    s = str(v or "")[:4]
    return int(s) if s.isdigit() else 0


def label_years(text):
    text = str(text or "")
    ranges = re.findall(r"(?<!\d)(20\d{2})\s*[-–/_]\s*(20\d{2}|\d{2})(?!\d)", text)
    compact = re.findall(r"(?<!\d)(20\d{2})(20\d{2})(?!\d)", text)
    years = [int(y) for y in re.findall(r"20\d{2}", text)]
    for a, b in ranges:
        years += [int(a), int(a[:2] + b) if len(b) == 2 else int(b)]
    for a, b in compact:
        years += [int(a), int(b)]
    return (min(years), max(years)) if years else (0, 0)


def span_kind(start, end):
    target = target_year()
    if not start and not end:
        return ""
    start = start or end
    end = end or start
    if end < target:
        return ""
    return "new" if start >= target else "carryover"


def legiscan_session(session):
    if not isinstance(session, dict):
        return ""
    start, end = num(session.get("year_start")), num(session.get("year_end"))
    kind = span_kind(start, end)
    if not kind:
        return ""
    if num(session.get("sine_die")) or num(session.get("prior")):
        return ""
    # Prefile sessions are named for the session in which the bills will be considered.
    if kind == "carryover" and num(session.get("prefile")):
        a, _ = label_years(session.get("session_title"))
        if a >= target_year():
            return "new"
    return kind


def openstates_session(session, legiscan_sessions=None, state=""):
    if not isinstance(session, dict):
        return ""
    start, end = label_years(session.get("name"))
    if not start:
        start, end = label_years(session.get("identifier"))
    sd = date_year(session.get("start_date"))
    ed = date_year(session.get("end_date"))
    if not start:
        start, end = sd, ed
        # Some legislatures end their previous term in early January; that is not a carryover biennium.
        if start and end == target_year() and start < target_year():
            e = str(session.get("end_date") or "")[:10]
            matching = [s for s in (legiscan_sessions or [])
                        if s.get("state_abbr") == state and not num(s.get("special"))
                        and num(s.get("year_start")) == start]
            if matching and not any(legiscan_session(s) for s in matching):
                return ""
            if not matching and e and e[5:] <= "01-31":
                return ""
    kind = span_kind(start, end)
    if not kind:
        return ""
    # A session whose actual end date has passed and whose labelled years are older is closed.
    if kind == "carryover" and legiscan_sessions:
        end_date = str(session.get("end_date") or "")[:10]
        if end_date and end_date < dt.datetime.now(CT).date().isoformat():
            return ""
    elif kind == "carryover":
        end_date = str(session.get("end_date") or "")[:10]
        if end_date and end_date < dt.datetime.now(CT).date().isoformat():
            return ""
    if kind == "carryover" and legiscan_sessions:
        special = (session.get("classification") or "") == "special" or "special" in str(session.get("name") or "").lower()
        matching = [s for s in legiscan_sessions
                    if s.get("state_abbr") == state
                    and bool(num(s.get("special"))) == special
                    and num(s.get("year_start")) <= start and num(s.get("year_end")) >= end]
        if matching and not any(legiscan_session(s) for s in matching):
            return ""
    return kind


TERMINAL = re.compile(
    r"\b(?:"
    r"signed by (?:the )?(?:governor|president)|"
    r"(?:governor|president)(?:'s)? signed|signed into law|"
    r"approved by (?:the )?(?:governor|president)|"
    r"became law|becomes law|become law|enacted as|enacted into|"
    r"^\W*enacted\b|chaptered|public law\s*(?:no\.?\s*)?\d|"
    r"vetoed|veto sustained|pocket veto|"
    r"died|dies|dead bill|bill dead|"
    r"withdrawn|withdrawn by author|"
    r"indefinitely postponed|postponed indefinitely|"
    r"adjourned sine die|"
    r"stricken from (?:the )?calendar|"
    r"failed to pass|failed passage|bill failed|^\W*failed\b|"
    r"tabled permanently"
    r")\b", re.I)
NEGATED = re.compile(r"\b(?:not|never|unless|before|motion to|would be)\s+(?:be\s+)?(?:withdrawn|vetoed|failed|died)\b", re.I)
ACTION_TERMINAL_CLASSES = {"executive-signature", "executive-veto", "became-law", "veto-override-failure",
                           "withdrawal", "governor-veto", "veto-override-passage"}


def terminal_action(text):
    text = str(text or "").strip()
    if not text:
        return False
    if re.match(r"^\s*chapter\s+\d+\s*,?\s*(?:acts|laws|statutes)", text, re.I):
        return True
    if re.search(r"\b(amendment|substitute|motion|amendments)\b.{0,30}\b(withdrawn|failed)\b|\b(withdrawn|failed)\b.{0,15}\b(amendment|substitute)\b", text, re.I):
        return False
    m = TERMINAL.search(text)
    if not m:
        return False
    if NEGATED.search(text):
        return False
    return True


def legiscan_terminal(bill):
    # 4 passed, 5 vetoed, 6 failed, 7 override enacted, 8 chaptered.
    status = num(bill.get("status"))
    if status in (4, 5, 6, 7, 8):
        return True
    hist = [h for h in (bill.get("history") or []) if isinstance(h, dict)]
    actions = [h.get("action") or "" for h in hist]
    if not actions:
        return terminal_action(bill.get("last_action"))
    # A later continuation into a new session revives an earlier non-final action.
    for action in reversed(actions):
        if re.search(r"continued from last session|carried over|carryover|reconsidered and passed", action, re.I):
            return False
        if terminal_action(action):
            return True
    return False


def openstates_terminal(bill):
    actions = [a for a in (bill.get("actions") or []) if isinstance(a, dict)]
    # Open States returns actions oldest first.
    acts = sorted(actions, key=lambda a: str(a.get("date") or ""))
    for a in reversed(acts):
        desc = a.get("description") or ""
        if re.search(r"continued from last session|carried over|carryover", desc, re.I):
            return False
        classes = set(a.get("classification") or [])
        if classes & ACTION_TERMINAL_CLASSES or terminal_action(desc):
            return True
    return terminal_action(bill.get("latest_action_description"))


def official_session(c):
    """Determine the session of a free official-site scraper result without using API quota."""
    jur = c.get("jurisdiction") or ""
    url = urllib.parse.unquote(c.get("url") or "")
    target = target_year()
    if jur == "Federal":
        m = re.search(r"/(\d+)(?:st|nd|rd|th)-congress/", url)
        if not m:
            return ""
        return span_kind(1787 + 2 * int(m.group(1)), 1788 + 2 * int(m.group(1)))
    if jur == "Texas":
        m = re.search(r"[?&]LegSess=(\d+)([R1-9])", url, re.I)
        if not m:
            return ""
        y = 2027 + 2 * (int(m.group(1)) - 90)
        return span_kind(y, y)
    patterns = [
        r"[?&]year=(20\d{2})", r"/Session/Bill/(20\d{2})/",
        r"[?&]ddBienniumSession=(20\d{2})",
    ]
    for p in patterns:
        m = re.search(p, url)
        if m:
            y = int(m.group(1))
            return span_kind(y, y)
    if jur == "Florida":
        return ""
    if jur == "Arizona":
        # The Arizona scraper selects its session from the official session list.
        y = num(c.get("official_session_year")) or 2027
        return span_kind(y, y)
    return ""


def candidate_kind(c):
    source = c.get("source") or ""
    if source in ("legiscan", "openstates"):
        kind = c.get("session_kind") or ""
    else:
        kind = official_session(c)
    if not kind:
        return ""
    if c.get("terminal") or terminal_action(c.get("last_action") or c.get("status") or ""):
        return ""
    return kind
