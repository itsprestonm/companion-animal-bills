# National Companion Animal Bill Action Tracker

A $0 static website hosted on GitHub Pages that tracks federal and state legislation on companion animals, pet-inclusive housing, veterinary access to care, community cats, cat declawing, and breed-specific legislation, with stage-by-stage action steps and plain-language talking points.

Puppy mill, commercial breeder, pet store retail-sale, and livestock bills are excluded from this tracker.

## Structure

- `index.html`, `styles.css`, `app.js`: zero-build static site with **Bill Tracker** (`#bills`) and **News & Updates** (`#news`) tabs, plus filters by search, State/Jurisdiction, Issue, Stance, and Stage.
- `data/bills.json`: verified bill records, stage contacts, official links, and talking points.
- `data/news.json`: updates and explainers shown on the News & Updates tab.
- `scripts/keywords.json`: include categories and exclude rules for monitoring.
- `scripts/monitor.py`: $0 monitor that checks official public feeds (GovInfo Congress RSS/BILLSTATUS, Missouri House & Senate 2027 lists, Florida Senate 2027 list, Texas 90R bill lookup) plus optional free **Open States API v3** (`OPENSTATES_API_KEY`) and **LegiScan API** (`LEGISCAN_API_KEY`) for full 50-state coverage. Never auto-publishes; writes snapshots to `state/` and review digests to `reviews/` (both gitignored).

## Running locally

```bash
python3 -m http.server 8000
```

## Running the monitor

```bash
python3 scripts/monitor.py
# Optional 50-state expansion with free API keys:
OPENSTATES_API_KEY=... LEGISCAN_API_KEY=... python3 scripts/monitor.py
```
