#!/usr/bin/env python3
"""Dataset ingest loader for JobPond: read trimmed per-ATS CSVs from the
jobpond-data GitHub release and upsert into JobPond's pool.

Uses Python csv (handles quoted newlines inside description fields correctly).
Batch-inserts through a small Node bridge that calls src/store.mjs upsertMany.
"""
import csv
import gzip
import json
import os
import subprocess
import sys


def upsert_batch(jobs):
    """Send a batch to the Node bridge (one process per 500 rows)."""
    payload = json.dumps(jobs)
    r = subprocess.run(
        [NODE, os.path.join(SCRIPT_DIR, 'upsert-bridge.mjs')],
        input=payload, capture_output=True, text=True, cwd=os.path.dirname(SCRIPT_DIR))
    if r.returncode != 0:
        print('  bridge error:', r.stderr[-200:], file=sys.stderr)
        return {'added': 0, 'seen': 0}
    return json.loads(r.stdout)


def main():
    d = sys.argv[1]
    limit = float('inf')
    if '--limit' in sys.argv:
        limit = int(sys.argv[sys.argv.index('--limit') + 1])
    files = sorted(f for f in os.listdir(d) if f.endswith('.csv.gz'))
    if not files:
        print('no csv.gz in', d); sys.exit(1)

    total = {'added': 0, 'seen': 0}
    for f in files:
        ats = f[:-7]
        with gzip.open(os.path.join(d, f), 'rt', encoding='utf-8', errors='replace') as fh:
            reader = csv.DictReader(fh)
            batch = []
            n = 0
            for row in reader:
                if not (row.get('title') or row.get('url')):
                    continue
                desc = (row.get('description') or '')[:40000]
                batch.append({
                    'title': row.get('title') or '',
                    'company': row.get('company') or '',
                    'location': row.get('location') or row.get('locations') or '',
                    'job_url': row.get('url') or row.get('apply_url') or '',
                    'description': desc,
                    'source': f'stapply:{ats}',
                })
                n += 1
                if len(batch) >= 500:
                    c = upsert_batch(batch)
                    total['added'] += c['added']; total['seen'] += c['seen']
                    batch = []
                if n >= limit:
                    break
            if batch:
                c = upsert_batch(batch)
                total['added'] += c['added']; total['seen'] += c['seen']
        print(f'[dataset] {ats}: {n} rows processed -> pool ({total["added"]} added / {total["seen"]} seen so far)', flush=True)
        if n >= limit:
            break
    print(f'[dataset] TOTAL: +{total["added"]} added, {total["seen"]} seen', flush=True)


NODE = os.environ.get('NODE', 'node')
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))

if __name__ == '__main__':
    main()