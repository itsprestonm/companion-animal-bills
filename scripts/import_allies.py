#!/usr/bin/env python3
"""Manually import the Minnesota declawing allies Sheet into the encrypted tracker.

  python3 scripts/import_allies.py --file minnesota-allies.xlsx
  python3 scripts/import_allies.py --file ./ally-csv-tabs
  GOOGLE_ACCESS_TOKEN=... python3 scripts/import_allies.py

Imports People and Organizations as Minnesota / Cat Declawing allies, and keeps
Possible/Needs confirmation entries separate. Contact notes are not imported.
"""
import argparse
import copy
import datetime as dt
import json
import os
import re
import secrets
import sys
from zoneinfo import ZoneInfo

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import crypto_data as crypto
import import_reference_data as ref
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ALLIES_ID = "1usG3LbTTv6-wjE1HWFFjL4Y16-ZODKi8oCKUcyeHDs4"
TABS = ["People", "Organizations", "Possible/Needs confirmation"]
STRENGTHS = {
    "authored bill": 0,
    "voted yes (committee)": 1,
    "testified": 2,
    "public statement": 3,
    "policy only": 4,
}


def one_line(text, limit=300):
    text = re.sub(r"\s+", " ", ref.clean(text)).strip()
    # Take the first complete sentence without splitting abbreviations,
    # parenthetical citations, or quotations.
    for m in re.finditer(r"""[.!?][""”’']?(?=\s+[A-Z"“'(])""", text):
        before = text[:m.end()]
        if re.search(r"\b(?:Dr|Mr|Mrs|Ms|St|Rep|Sen|Minn|Stat|Statutes|No|Jr|Sr|U\.S|Inc|vs|e\.g|i\.e|[A-Z])\.$", before):
            continue
        if m.start() < 35:
            continue
        if before.count('"') % 2 == 1 or before.count("“") != before.count("”"):
            continue
        if before.count("(") > before.count(")"):
            continue
        text = before.strip()
        break
    if len(text) > limit:
        # Prefer a clause boundary when it leaves a meaningful summary.
        clauses = [m.start() for m in re.finditer(r"; ", text[:limit]) if m.start() >= 70]
        if clauses:
            text = text[:clauses[-1]].rstrip() + "."
        else:
            cut = text[:limit - 1]
            if " " in cut:
                cut = cut.rsplit(" ", 1)[0]
            text = cut.rstrip(" ,;:—-") + "…"
    return text


def rank(p):
    return STRENGTHS.get(p.get("strength", "").strip().lower(), len(STRENGTHS))


def build(book, as_of):
    people = []
    confirmed = []

    def add(target, name, role, category, strength, summary, url, kind, needs=False):
        if not name:
            ref.fail("An allies row is missing a name.")
        item = {
            "name": name, "role": role, "category": category, "strength": strength,
            "summary": re.sub(r"\s+", " ", ref.clean(summary)).strip() if needs else one_line(summary), "url": url, "type": kind,
            "needs_confirmation": needs,
        }
        key = re.sub(r"\W+", " ", name.lower()).strip()
        if any(re.sub(r"\W+", " ", p["name"].lower()).strip() == key for p in people):
            return
        people.append(item)
        target.append(item)

    for r in ref.records(book, "People", ["Name", "Role / Affiliation", "Category", "What They Said or Did (with Quote)", "Source URL", "Strength"]):
        add(confirmed, r["Name"], r["Role / Affiliation"], r["Category"], r["Strength"],
            r["What They Said or Did (with Quote)"], r["Source URL"], "person")
    for r in ref.records(book, "Organizations", ["Organization", "Type", "Public Position / Policy (with Quote)", "Source URL", "Strength"]):
        add(confirmed, r["Organization"], "Organization", r["Type"], r["Strength"],
            r["Public Position / Policy (with Quote)"], r["Source URL"], "organization")

    possible = []
    for r in ref.records(book, "Possible/Needs confirmation", ["Name / Entity", "Role / Affiliation", "Why Flagged / Ambiguity", "Source URL"]):
        add(possible, r["Name / Entity"], r["Role / Affiliation"], "Needs confirmation", "",
            r["Why Flagged / Ambiguity"], r["Source URL"], "possible", True)
    if not confirmed:
        ref.fail("The allies Sheet contains no people or organizations.")
    confirmed.sort(key=rank)
    return {
        "state": "MN", "topic": "Cat Declawing", "as_of": as_of,
        "source": ref.sheet_url(ALLIES_ID), "people": confirmed + possible,
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--file", help="Exported .xlsx, connector JSON, or directory of CSV tabs")
    ap.add_argument("--credentials", help="Google service-account or authorized-user JSON file outside the repository")
    ap.add_argument("--as-of", help="Reference date, YYYY-MM-DD (default: today in America/Chicago)")
    ap.add_argument("--dry-run", action="store_true", help="Validate and print counts without writing")
    args = ap.parse_args()
    try:
        as_of = dt.date.fromisoformat(args.as_of).isoformat() if args.as_of else dt.datetime.now(ZoneInfo("America/Chicago")).date().isoformat()
    except ValueError:
        ref.fail("--as-of must be YYYY-MM-DD.")

    book = ref.read_local(args.file) if args.file else ref.read_google(ALLIES_ID, TABS, ref.access_token(args.credentials))
    entry = build(book, as_of)
    n_possible = sum(1 for p in entry["people"] if p["needs_confirmation"])
    summary = "%s: %d confirmed allies, %d need confirmation" % (
        entry["state"] + " / " + entry["topic"], len(entry["people"]) - n_possible, n_possible)
    unknown = sorted(set(p["strength"] for p in entry["people"] if not p["needs_confirmation"] and p["strength"].lower() not in STRENGTHS))
    if unknown:
        print("Unknown strength values will be sorted last: " + ", ".join(unknown))
    if args.dry_run:
        print("Valid: " + summary + ". Nothing written.")
        return

    passphrase = crypto.read_passphrase()
    with open(crypto.ENC_PATH, "rb") as f:
        before = f.read()
    payload = crypto.decrypt_payload(json.loads(before), passphrase)
    cfg = payload.get("config")
    if not isinstance(cfg, dict):
        cfg = {"syncWebhookUrl": payload.get("syncWebhookUrl", "")}
    data = cfg.get("referenceData")
    if not isinstance(data, dict):
        ref.fail("Import the law landscape and polling data first with scripts/import_reference_data.py.")

    def merged(existing):
        keep = [e for e in (existing or []) if not (
            ref.state_abbr(e.get("state")) == "MN" and str(e.get("topic", "")).lower() == "cat declawing")]
        return keep + [copy.deepcopy(entry)]

    data["knownAllies"] = merged(data.get("knownAllies"))
    cfg["referenceData"] = data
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
        ref.fail("Encryption round-trip check failed. Nothing written.")
    with open(crypto.ENC_PATH, "rb") as f:
        if f.read() != before:
            ref.fail("Encrypted data changed during import. Nothing written; try again.")
    ref.write_atomic(crypto.ENC_PATH, ref.dumps(env))

    cfg_path = crypto.private_path("config.json")
    if os.path.exists(cfg_path):
        with open(cfg_path, encoding="utf-8") as f:
            local = json.load(f)
        local_data = local.get("referenceData")
        if isinstance(local_data, dict):
            local_data["knownAllies"] = merged(local_data.get("knownAllies"))
        else:
            local["referenceData"] = copy.deepcopy(data)
        crypto.write_private("config.json", local)
    print("Imported " + summary + " into the encrypted payload.")
    print("Commit data/tracker.enc.json, then push.")


if __name__ == "__main__":
    main()
