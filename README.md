# National Companion Animal Bill Action Tracker

A $0 static website hosted on GitHub Pages that tracks federal and state legislation on companion animals, pet-inclusive housing, veterinary access to care, spay and neuter, community cats, cat declawing, breed-specific legislation, and dog bite and dangerous dog laws, with stage-by-stage action steps and plain-language talking points.

Puppy mill, commercial breeder, pet store retail-sale, and livestock bills are excluded from this tracker.

## Structure

- `index.html`, `styles.css`, `app.js`: zero-build static site with **Bill Tracker** (`#bills`) and **News & Buzz** (`#news`) tabs, plus filters by search, State/Jurisdiction, Issue, Stance, and Stage, plus a Sort by menu (most recent update newest first, file date newest first, file date oldest first, or bill status). Issue filters include Pet-Inclusive Housing, Vet Access to Care, Spay/Neuter, Community Cats, Cat Declawing, BSL / Breed Laws, Dog Bite & Dangerous Dog, Companion Animals, and Misc for other pet bills.
- Password protection: the site shows a lock screen, and the browser decrypts the data only after the correct password is entered (Web Crypto API, PBKDF2-SHA-256 with 600,000 iterations, AES-GCM 256-bit). "Remember in this browser" keeps the unlocked key in that browser; the Lock button clears it.
- `data/tracker.enc.json`: the encrypted bill and news data. Plaintext `bills.json` and `news.json` are kept outside the repo in a private working folder and are never committed.
- `scripts/crypto_data.py`: encrypts the private plaintext data into `data/tracker.enc.json`, or decrypts it back to the private folder. It reads the password from a passphrase file outside the repo (override with `COMPANION_BILLS_PASSPHRASE_FILE`; `TRACKER_PASSPHRASE` is used instead when set). The private data folder can be set with `TRACKER_PRIVATE_DIR`.
- Private `bills.json`: verified bill records (each with `filed_date` and `last_action_date_iso` in YYYY-MM-DD format), stage contacts, official links, and talking points.
- Private `news.json`: `items` (the swipeable News & Buzz feed: id, title, source, publishedDate, issue, type, summary, url) plus `posts` (tracker changelog posts shown in a collapsed Tracker changelog section).
- Private `config.json` (optional): `{"syncWebhookUrl": ""}`. The shared sync webhook URL is stored only inside the encrypted `data/tracker.enc.json`. When set, saving a news item to share sends `{kind: "news", action: "save", ...}`, and the first move of a bill to Priority Monitoring sends `{kind: "bill", action: "priority", ...}`.
- `scripts/fetch_news.py`: free news collector (Google News RSS, publisher RSS feeds, public social feeds). It writes review candidates to the private folder; reviewed items are merged into the private `news.json` with `--apply selection.json`. Nothing is published without review.
- `scripts/keywords.json`: include categories and exclude rules for monitoring.
- `scripts/monitor.py`: $0 monitor that checks official public feeds (GovInfo Congress RSS/BILLSTATUS, Missouri House & Senate 2027 lists, Florida Senate 2027 list, Texas 90R bill lookup) plus optional free **Open States API v3** (`OPENSTATES_API_KEY`) and **LegiScan API** (`LEGISCAN_API_KEY`) for full 50-state coverage. Never auto-publishes; writes snapshots to `state/` and review digests to `reviews/` (both gitignored).

## Updating the data

```bash
python3 scripts/crypto_data.py decrypt   # encrypted file -> private plaintext copies
# edit the private bills.json / news.json
python3 scripts/crypto_data.py encrypt   # private plaintext copies -> data/tracker.enc.json
python3 scripts/crypto_data.py status    # check the private copies match the encrypted file
```

Each encrypt uses a fresh random salt, so browsers that remembered an older key will simply ask for the password again.

## Running locally

```bash
python3 -m http.server 8000
```

Open the site through a local web server (not as a file) so the browser can fetch and decrypt the data.

## Running the monitor

```bash
python3 scripts/monitor.py
# Optional 50-state expansion with free API keys:
OPENSTATES_API_KEY=... LEGISCAN_API_KEY=... python3 scripts/monitor.py
```

## Static law and polling reference data

- `data/law_landscape.json`: public state-law information for 50 states and DC across eight issues.
- `data/reference_mapping.json`: editable mapping from tracker topics and bill keywords to landscape issues and polling topics.
- `data/known_allies.json`: public known-allies list, currently empty. Minnesota declawing allies are stored only in the encrypted payload.
- Polling and landscape research notes are stored only in the encrypted `data/tracker.enc.json`, under `config.referenceData`. Existing daily workflows preserve this data.

To refresh manually, download both Google Sheets as Excel workbooks and run:

```bash
python3 scripts/import_reference_data.py --landscape-file landscape.xlsx --polling-file polling.xlsx
```

The script also supports CSV directories and the Google Sheets API; see `python3 scripts/import_reference_data.py --help`. Use `--dry-run` to validate first. Commit `data/law_landscape.json` and `data/tracker.enc.json` after importing. There is no scheduled refresh.

To refresh the Minnesota allies manually, download that Sheet as an Excel workbook and run:

```bash
python3 scripts/import_allies.py --file minnesota-allies.xlsx
```

Refreshing the law landscape and polling data keeps the existing encrypted allies.
