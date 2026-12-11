#!/usr/bin/env bash
# Full dataset ingest: fetch latest release assets → load into JobPond.
# VPS disk-safe: streams each asset to a temp dir, loads, deletes.
set -euo pipefail

REPO="ogungbadeshalom/jobpond-data"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

REL=$(gh release list --repo "$REPO" --limit 1 --json tagName -q '.[0].tagName')
echo "[ingest] release: $REL"

# Pull assets (all csv.gz; manifest is just provenance)
gh release download "$REL" --repo "$REPO" --pattern '*.csv.gz' --dir "$TMP" 2>&1 | tail -1
echo "[ingest] downloaded:"
ls -la "$TMP" | grep csv.gz | awk '{print "  " $9 " (" int($5/1048576) " MB)"}'

# Load into pool
cd /root/jobpond
export PATH=/root/.hermes/tools/node-26.12.1-linux-x64/bin:$PATH
export NODE=$(which node)
python3 script/load-dataset.py "$TMP"

echo "[ingest] done"