#!/usr/bin/env python3
"""Manually import the law-landscape and polling Google Sheets. No schedule.

Public law fields -> data/law_landscape.json (repository).
Polling, landscape notes, and known allies -> encrypted data/tracker.enc.json,
stored under config.referenceData so the existing daily workflows preserve them.

Both source Sheets are private. Use either an exported workbook or Google's API:

  # Download each Sheet as Microsoft Excel (.xlsx), then:
  python3 scripts/import_reference_data.py --landscape-file landscape.xlsx --polling-file polling.xlsx

  # CSV exports, one file per tab, named like "3. Cat Declawing.csv" or "3_Cat_Declawing.csv":
  python3 scripts/import_reference_data.py --landscape-file ./landscape-csv --polling-file ./polling-csv

  # Google Sheets API (free), read-only OAuth token:
  GOOGLE_ACCESS_TOKEN=... python3 scripts/import_reference_data.py

  # Or a service account shared with both Sheets (read-only access is enough):
  python3 scripts/import_reference_data.py --credentials /path/to/service-account.json

Also accepted: JSON returned by the Google Sheets connector's read_range.
Add --dry-run to validate without writing. Never put credentials in the repository.
"""
import argparse
import base64
import csv
import datetime as dt
import io
import json
import os
import posixpath
import re
import secrets
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import crypto_data as crypto
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ROOT = crypto.ROOT
LANDSCAPE_ID = "1XrUDGGVqeQlijdmhuA-2Hld85PpllalCJ7lnIsqAunA"
POLLING_ID = "1DDGneTMF_zSS4O5Jk6PupEix-peW-YXOyWWpzD4EQrM"
ISSUES = [
    ("housing", "Pet-Inclusive Housing", "1. Pet-Inclusive Housing", "Pet-Inclusive Housing"),
    ("bsl", "Breed-Specific Legislation", "2. BSL Preemption", "Breed-Specific Legislation"),
    ("declaw", "Cat Declawing", "3. Cat Declawing", "Cat Declawing Bans"),
    ("retail", "Retail Pet Sales", "4. Retail Pet Sales", "Retail Pet Sale Bans"),
    ("telemedicine", "Vet Telemedicine / VCPR", "5. Vet Telemedicine", "Vet Telemedicine / VCPR"),
    ("community_cats", "Community Cats / TNR", "6. Community Cats TNR", "Community Cats / TNR"),
    ("spay_neuter", "Spay/Neuter Funding", "7. Spay-Neuter Funding", "State Spay/Neuter Funding"),
    ("insurance", "Pet Insurance", "8. Pet Insurance", "Pet Insurance (NAIC)"),
]
STATES = dict(x.split(":") for x in (
    "AL:Alabama|AK:Alaska|AZ:Arizona|AR:Arkansas|CA:California|CO:Colorado|CT:Connecticut|"
    "DE:Delaware|DC:District of Columbia|FL:Florida|GA:Georgia|HI:Hawaii|ID:Idaho|IL:Illinois|"
    "IN:Indiana|IA:Iowa|KS:Kansas|KY:Kentucky|LA:Louisiana|ME:Maine|MD:Maryland|MA:Massachusetts|"
    "MI:Michigan|MN:Minnesota|MS:Mississippi|MO:Missouri|MT:Montana|NE:Nebraska|NV:Nevada|"
    "NH:New Hampshire|NJ:New Jersey|NM:New Mexico|NY:New York|NC:North Carolina|ND:North Dakota|"
    "OH:Ohio|OK:Oklahoma|OR:Oregon|PA:Pennsylvania|RI:Rhode Island|SC:South Carolina|"
    "SD:South Dakota|TN:Tennessee|TX:Texas|UT:Utah|VT:Vermont|VA:Virginia|WA:Washington|"
    "WV:West Virginia|WI:Wisconsin|WY:Wyoming").split("|"))
NAME_TO_ABBR = {v.lower(): k for k, v in STATES.items()}


def sheet_url(sid):
    return "https://docs.google.com/spreadsheets/d/%s/edit" % sid


def fail(msg):
    raise SystemExit(msg)


def clean(v):
    if v is None:
        return ""
    if isinstance(v, (dt.datetime, dt.date)):
        return v.isoformat()[:10]
    return str(v).strip()


def norm_tab(name):
    return re.sub(r"[^a-z0-9]+", "", str(name).lower())


def state_abbr(value):
    v = clean(value)
    if v.upper() in STATES:
        return v.upper()
    return NAME_TO_ABBR.get(v.lower(), "")


def request(url, token=None, data=None):
    headers = {"User-Agent": "companion-animal-tracker-reference-import"}
    if token:
        headers["Authorization"] = "Bearer " + token
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers, data=data), timeout=60) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        fail("Download failed (HTTP %d). Both Sheets are private by default. Set GOOGLE_ACCESS_TOKEN, "
             "use --credentials, or pass downloaded exports with --landscape-file and --polling-file." % e.code)
    except urllib.error.URLError as e:
        fail("Download failed: %s" % e.reason)


def b64url(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


def access_token(credentials):
    token = os.environ.get("GOOGLE_ACCESS_TOKEN", "").strip()
    if token and not credentials:
        return token
    path = credentials or os.environ.get("GOOGLE_APPLICATION_CREDENTIALS", "")
    if not path:
        return ""
    with open(path, encoding="utf-8") as f:
        cred = json.load(f)
    if cred.get("type") == "service_account":
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import padding
        now = int(dt.datetime.now(dt.timezone.utc).timestamp())
        endpoint = "https://oauth2.googleapis.com/token"
        head = b64url(json.dumps({"alg": "RS256", "typ": "JWT"}, separators=(",", ":")).encode())
        claims = b64url(json.dumps({
            "iss": cred["client_email"],
            "scope": "https://www.googleapis.com/auth/spreadsheets.readonly",
            "aud": endpoint, "iat": now, "exp": now + 3600
        }, separators=(",", ":")).encode())
        signing = (head + "." + claims).encode()
        key = serialization.load_pem_private_key(cred["private_key"].encode(), password=None)
        sig = key.sign(signing, padding.PKCS1v15(), hashes.SHA256())
        form = {
            "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "assertion": signing.decode() + "." + b64url(sig),
        }
    elif cred.get("type") == "authorized_user":
        endpoint = "https://oauth2.googleapis.com/token"
        form = {
            "grant_type": "refresh_token", "client_id": cred["client_id"],
            "client_secret": cred["client_secret"], "refresh_token": cred["refresh_token"],
        }
    else:
        fail("Unsupported credentials file. Use a Google service-account or authorized-user JSON file.")
    return json.loads(request(endpoint, data=urllib.parse.urlencode(form).encode()))["access_token"]


def parse_csv(text):
    return list(csv.reader(io.StringIO(text.lstrip("\ufeff"), newline="")))


def read_xlsx(path):
    """Read cached cell values from an .xlsx workbook using only the standard library."""
    ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    rel_attr = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
    out = {}
    with zipfile.ZipFile(path) as z:
        book = ET.fromstring(z.read("xl/workbook.xml"))
        rels = {}
        for rel in ET.fromstring(z.read("xl/_rels/workbook.xml.rels")):
            target = rel.attrib["Target"]
            rels[rel.attrib["Id"]] = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join("xl", target))
        shared = []
        if "xl/sharedStrings.xml" in z.namelist():
            for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall("m:si", ns):
                shared.append("".join(t.text or "" for t in si.iter("{%s}t" % ns["m"])))
        date_styles = set()
        if "xl/styles.xml" in z.namelist():
            styles = ET.fromstring(z.read("xl/styles.xml"))
            custom = {}
            for f in styles.findall("m:numFmts/m:numFmt", ns):
                custom[int(f.attrib["numFmtId"])] = f.attrib.get("formatCode", "")
            for i, xf in enumerate(styles.findall("m:cellXfs/m:xf", ns)):
                fid = int(xf.attrib.get("numFmtId", "0"))
                code = re.sub(r'"[^"]*"|\[[^\]]*\]', "", custom.get(fid, "")).lower()
                if 14 <= fid <= 22 or (fid in custom and re.search(r"[yd]", code) and not re.search(r"[#0]", code)):
                    date_styles.add(i)
        pr = book.find("m:workbookPr", ns)
        epoch = dt.datetime(1904, 1, 1) if pr is not None and pr.attrib.get("date1904") in ("1", "true") else dt.datetime(1899, 12, 30)
        for sh in book.findall("m:sheets/m:sheet", ns):
            name = sh.attrib["name"]
            xml = ET.fromstring(z.read(rels[sh.attrib[rel_attr]]))
            rows = []
            for row in xml.findall("m:sheetData/m:row", ns):
                ridx = int(row.attrib.get("r", len(rows) + 1)) - 1
                while len(rows) < ridx:
                    rows.append([])
                vals = []
                for col, c in enumerate(row.findall("m:c", ns)):
                    ref = re.match(r"[A-Z]+", c.attrib.get("r", ""))
                    if ref:
                        col = 0
                        for ch in ref.group(0):
                            col = col * 26 + ord(ch) - 64
                        col -= 1
                    while len(vals) <= col:
                        vals.append("")
                    typ = c.attrib.get("t", "")
                    v = c.find("m:v", ns)
                    value = v.text if v is not None and v.text is not None else ""
                    if typ == "s":
                        value = shared[int(value)] if value else ""
                    elif typ == "inlineStr":
                        value = "".join(t.text or "" for t in c.findall(".//m:t", ns))
                    elif typ not in ("str", "e") and value and int(c.attrib.get("s", "0")) in date_styles:
                        value = (epoch + dt.timedelta(days=float(value))).date().isoformat()
                    vals[col] = value
                rows.append(vals)
            out[name] = rows
    return out


def read_local(path):
    if os.path.isdir(path):
        out = {}
        for name in sorted(os.listdir(path)):
            if name.lower().endswith(".csv"):
                with open(os.path.join(path, name), encoding="utf-8-sig", newline="") as f:
                    out[name[:-4]] = parse_csv(f.read())
        return out
    if path.lower().endswith(".xlsx"):
        return read_xlsx(path)
    if path.lower().endswith(".json"):
        with open(path, encoding="utf-8-sig") as f:
            d = json.load(f)
        if not isinstance(d, dict):
            fail("Unsupported JSON export: %s" % path)
        if d.get("truncated"):
            fail("The connector export is truncated: %s" % path)
        out = {}
        if isinstance(d.get("ranges"), list):
            for r in d["ranges"]:
                out[r["sheet"]] = parse_csv(r["content"]) if "content" in r else r.get("values", [])
            return out
        if isinstance(d.get("valueRanges"), list):
            for r in d["valueRanges"]:
                tab = r.get("range", "").split("!")[0]
                if tab.startswith("'") and tab.endswith("'"):
                    tab = tab[1:-1].replace("''", "'")
                out[tab] = r.get("values", [])
            return out
        if isinstance(d.get("tabs"), dict):
            return d["tabs"]
        fail("Unsupported JSON export: %s" % path)
    fail("Use an .xlsx workbook, a JSON export, or a directory of CSV files: %s" % path)


def read_google(sid, tabs, token):
    if token:
        params = urllib.parse.urlencode(
            [("ranges", "'" + t.replace("'", "''") + "'!A1:Z") for t in tabs] +
            [("valueRenderOption", "FORMATTED_VALUE")])
        url = "https://sheets.googleapis.com/v4/spreadsheets/%s/values:batchGet?%s" % (sid, params)
        d = json.loads(request(url, token=token))
        ranges = d.get("valueRanges", [])
        if len(ranges) != len(tabs):
            fail("Google Sheets returned an incomplete workbook.")
        return {t: r.get("values", []) for t, r in zip(tabs, ranges)}

    # Works only if the workbook's owner has chosen to make it publicly readable.
    # This script never changes sharing settings.
    raw = request("https://docs.google.com/spreadsheets/d/%s/export?format=xlsx" % sid)
    with tempfile.NamedTemporaryFile(suffix=".xlsx") as f:
        f.write(raw)
        f.flush()
        return read_xlsx(f.name)


def records(book, tab, required):
    found = [k for k in book if norm_tab(k) == norm_tab(tab)]
    if not found:
        fail("Missing tab: %s" % tab)
    rows = book[found[0]]
    for i, row in enumerate(rows[:10]):
        heads = [clean(c) for c in row]
        if all(h in heads for h in required):
            out = []
            for n, vals in enumerate(rows[i + 1:], start=i + 2):
                if not any(clean(v) for v in vals):
                    continue
                rec = {h: clean(vals[j]) if j < len(vals) else "" for j, h in enumerate(heads) if h}
                rec["_row"] = n
                out.append(rec)
            return out
    fail("Tab '%s' is missing required columns: %s" % (tab, ", ".join(required)))


def original(rec):
    return {k: v for k, v in rec.items() if k != "_row"}


def build_landscape(book, as_of):
    public = {
        "as_of": as_of,
        "source": sheet_url(LANDSCAPE_ID),
        "issues": [{"id": i[0], "label": i[1]} for i in ISSUES],
        "states": {},
    }
    notes = {}
    for iid, label, tab, matrix_col in ISSUES:
        rows = records(book, tab, ["State", "Abbr", "Status", "One-Line Summary", "Citation", "Source URL", "Verified"])
        seen = set()
        for r in rows:
            ab = state_abbr(r.get("Abbr"))
            if not ab or state_abbr(r.get("State")) != ab:
                fail("Unknown or inconsistent state in '%s', row %s." % (tab, r["_row"]))
            if ab in seen:
                fail("Duplicate state %s in '%s'." % (ab, tab))
            seen.add(ab)
            if not r.get("Status"):
                fail("Missing status for %s in '%s'." % (ab, tab))
            st = public["states"].setdefault(ab, {"name": STATES[ab], "laws": {}})
            st["laws"][iid] = {
                "status": r["Status"],
                "summary": r["One-Line Summary"],
                "citation": r["Citation"],
                "url": r["Source URL"],
                "checked": r.get("Date Checked", ""),
                "verified": r["Verified"],
            }
            private = {k: v for k, v in (
                ("notes", r.get("Notes", "")),
                ("verification_note", r.get("Verification Note", "")),
            ) if v}
            if private:
                notes.setdefault(ab, {})[iid] = private
        missing = sorted(set(STATES) - seen)
        if missing:
            fail("Tab '%s' is missing jurisdictions: %s" % (tab, ", ".join(missing)))
    if any(norm_tab(k) == norm_tab("Summary Matrix") for k in book):
        cols = [i[3] for i in ISSUES]
        for r in records(book, "Summary Matrix", ["State", "Abbr"] + cols):
            ab = state_abbr(r.get("Abbr"))
            if not ab:
                continue
            for iid, label, tab, col in ISSUES:
                if r.get(col) != public["states"][ab]["laws"][iid]["status"]:
                    fail("Summary Matrix disagrees with '%s' for %s. Fix the Sheet and import again." % (tab, ab))
    public["states"] = dict(sorted(public["states"].items()))
    return public, notes


def poll_tag(source_type):
    s = source_type.lower()
    if s.startswith("independent academic / coalition"):
        return "Independent academic / coalition"
    if s.startswith("independent"):
        return "Independent"
    if s.startswith("joint"):
        return "Joint / independent pollster"
    if s.startswith("industry"):
        return "Industry-sponsored"
    if s.startswith("advocacy"):
        return "Advocacy-sponsored"
    return "Source type not specified"


MONTHS = {m: i + 1 for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"])}


def poll_date(text):
    """Extract a sortable field date; use the end of an explicit date range when possible."""
    m = re.search(r"\b(20\d{2})-(\d{2})-(\d{2})\b", text)
    if m:
        return m.group(0)
    # Ignore publication information when an earlier field date exists.
    primary = text.split("(")[0].strip() or text
    iso = None
    dates = []
    pat = re.compile(r"\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*(?:(\d{1,2})(?:\s*[–-]\s*(\d{1,2}))?)?\s*,?\s*(20\d{2})\b", re.I)
    for m in pat.finditer(primary):
        dates.append("%04d-%02d-%02d" % (int(m.group(4)), MONTHS[m.group(1).lower()[:3]], int(m.group(3) or m.group(2) or 1)))
    if dates:
        return max(dates)
    years = re.findall(r"\b20\d{2}\b", primary) or re.findall(r"\b20\d{2}\b", text)
    return (max(years) + "-01-01") if years else ""


def build_polling(book):
    rows = records(book, "All Polls", ["State / Scope", "Topic", "Poll Sponsor", "Pollster", "Field Dates", "Key Result (Exact %)", "Source URL"])
    source_types = {}
    sources = []
    if any(norm_tab(k) == norm_tab("Sources") for k in book):
        sources = [original(r) for r in records(book, "Sources", ["Sponsor", "Source Type", "Source URL"])]
        for s in sources:
            source_types[(s.get("Sponsor", ""), s.get("Source URL", ""))] = s.get("Source Type", "")
    polls = []
    for r in rows:
        scope = r["State / Scope"]
        ab = state_abbr(scope)
        national = scope.lower() in ("national", "us", "u.s.", "united states")
        if not r["Topic"] or not r["Key Result (Exact %)"]:
            fail("Incomplete poll in 'All Polls', row %s." % r["_row"])
        note = r.get("Reliability & Methodology Note", "")
        prefix = re.split(r"\s+[—–]\s+", note, maxsplit=1)[0].strip()
        sheet_type = source_types.get((r["Poll Sponsor"], r["Source URL"]), "")
        source_type = sheet_type or prefix
        polls.append({
            "id": "poll-%d" % (len(polls) + 1),
            "scope": "National" if national else (STATES[ab] if ab else scope),
            "state": ab,
            "national": national,
            "topic": r["Topic"],
            "sponsor": r["Poll Sponsor"],
            "pollster": r["Pollster"],
            "field_dates": r["Field Dates"],
            "date": poll_date(r["Field Dates"]),
            "sample": r.get("Sample Size & Population", ""),
            "question": r.get("Question Wording (Exact / Summary)", ""),
            "result": r["Key Result (Exact %)"],
            "crosstabs": r.get("Notable Crosstabs (Party / Rural / Demo)", ""),
            "url": r["Source URL"],
            "methodology": note,
            "source_type": source_type,
            "tag": poll_tag(source_type),
        })
    if not polls:
        fail("All Polls contains no polls.")
    for label, tab in (("By State", "By State"), ("National", "National")):
        if not any(norm_tab(k) == norm_tab(tab) for k in book):
            fail("Missing tab: %s" % tab)
    by_state = {}
    for r in records(book, "By State", ["State", "State Polls Found"]):
        ab = state_abbr(r["State"])
        if ab:
            by_state[ab] = {k: v for k, v in original(r).items() if k != "State" and v}
    national = [original(r) for r in records(book, "National", ["Topic", "Poll Sponsor", "Key Result (Exact %)", "Source URL"])]
    known = {(p["topic"], p["sponsor"], p["url"], p["result"]) for p in polls if p["national"]}
    for r in national:
        key = (r["Topic"], r["Poll Sponsor"], r["Source URL"], r["Key Result (Exact %)"])
        if key not in known:
            fail("A row in the National tab is missing from All Polls (%s). Add it to All Polls and import again." % r["Topic"])
    return {"polls": polls, "by_state": by_state, "national": national, "sources": sources}


def write_atomic(path, text, private=False):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".reference-", dir=os.path.dirname(os.path.abspath(path)))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(tmp, 0o600 if private else 0o644)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def dumps(obj):
    return json.dumps(obj, ensure_ascii=False, indent=2) + "\n"


def load_allies(path):
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    if not isinstance(d, dict) or not isinstance(d.get("entries"), list):
        fail('Known allies JSON must be {"entries": [...]}.')
    for e in d["entries"]:
        if not isinstance(e, dict) or not e.get("state") or not e.get("topic") or not isinstance(e.get("people"), list):
            fail("Each known-allies entry needs state, topic, and a people list.")
    return d["entries"]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--landscape-file", help="Exported landscape .xlsx, connector JSON, or directory of CSV tabs")
    ap.add_argument("--polling-file", help="Exported polling .xlsx, connector JSON, or directory of CSV tabs")
    ap.add_argument("--credentials", help="Google service-account or authorized-user JSON file outside the repository")
    ap.add_argument("--allies-file", help="Optional private known-allies JSON; existing encrypted entries are kept if omitted")
    ap.add_argument("--as-of", help="Reference date, YYYY-MM-DD (default: today in America/Chicago)")
    ap.add_argument("--dry-run", action="store_true", help="Validate and print counts without writing")
    args = ap.parse_args()

    if args.as_of:
        try:
            as_of = dt.date.fromisoformat(args.as_of).isoformat()
        except ValueError:
            fail("--as-of must be YYYY-MM-DD.")
    else:
        from zoneinfo import ZoneInfo
        as_of = dt.datetime.now(ZoneInfo("America/Chicago")).date().isoformat()

    ltabs = ["Summary Matrix"] + [i[2] for i in ISSUES]
    ptabs = ["All Polls", "By State", "National", "Sources"]
    token = ""
    if not (args.landscape_file and args.polling_file):
        token = access_token(args.credentials)
    lb = read_local(args.landscape_file) if args.landscape_file else read_google(LANDSCAPE_ID, ltabs, token)
    pb = read_local(args.polling_file) if args.polling_file else read_google(POLLING_ID, ptabs, token)
    landscape, notes = build_landscape(lb, as_of)
    polling = build_polling(pb)
    polling.update({"as_of": as_of, "source": sheet_url(POLLING_ID)})

    counts = "%d law records across %d jurisdictions; %d polls (%d state, %d national)" % (
        sum(len(s["laws"]) for s in landscape["states"].values()), len(landscape["states"]),
        len(polling["polls"]), sum(1 for p in polling["polls"] if p["state"]),
        sum(1 for p in polling["polls"] if p["national"]))

    allies = load_allies(args.allies_file) if args.allies_file else None
    if args.dry_run:
        print("Valid: " + counts + ". Nothing written.")
        return

    # Start from the committed encrypted payload, not potentially stale private working copies.
    passphrase = crypto.read_passphrase()
    with open(crypto.ENC_PATH, "rb") as f:
        before = f.read()
    payload = crypto.decrypt_payload(json.loads(before), passphrase)
    cfg = payload.get("config")
    if not isinstance(cfg, dict):
        cfg = {"syncWebhookUrl": payload.get("syncWebhookUrl", "")}
    previous = cfg.get("referenceData") or {}
    private = {
        "as_of": as_of,
        "polling": polling,
        "landscapeNotes": notes,
        "knownAllies": allies if allies is not None else previous.get("knownAllies", []),
    }
    cfg["referenceData"] = private
    payload["config"] = cfg

    salt, iv = secrets.token_bytes(16), secrets.token_bytes(12)
    key = crypto.derive(passphrase, salt, crypto.ITERATIONS)
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    env = {
        "v": 1, "alg": "AES-GCM", "kdf": "PBKDF2", "hash": "SHA-256",
        "iterations": crypto.ITERATIONS, "salt": crypto.b64(salt), "iv": crypto.b64(iv),
        "ct": crypto.b64(AESGCM(key).encrypt(iv, raw, crypto.AAD)),
    }
    if crypto.decrypt_payload(env, passphrase) != payload:
        fail("Encryption round-trip check failed. Nothing written.")
    with open(crypto.ENC_PATH, "rb") as f:
        if f.read() != before:
            fail("Encrypted data changed during import. Nothing written; try again.")

    write_atomic(crypto.ENC_PATH, dumps(env))
    write_atomic(os.path.join(ROOT, "data", "law_landscape.json"), dumps(landscape))

    # Keep an existing private working config consistent with the encrypted payload.
    cfg_path = crypto.private_path("config.json")
    if os.path.exists(cfg_path):
        with open(cfg_path, encoding="utf-8") as f:
            local_cfg = json.load(f)
        local_cfg["referenceData"] = private
        crypto.write_private("config.json", local_cfg)
    print("Imported reference data as of %s: %s." % (as_of, counts))
    print("Commit data/law_landscape.json and data/tracker.enc.json, then push.")


if __name__ == "__main__":
    main()
