#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

THRESHOLD="${PSNR_THRESHOLD:-30}"
FAIL=0

for t in 0 0.5 1.0; do
  echo "== t${t} =="
  if ! node "$SCRIPT_DIR/compare.mjs" \
    "$SCRIPT_DIR/build/frames-1080p/stat-counter-t${t}.png" \
    "$SCRIPT_DIR/reference/stat-counter-t${t}.png" \
    --threshold "$THRESHOLD"; then
    FAIL=1
  fi
done

if [ "$FAIL" -ne 0 ]; then
  echo "FAIL: one or more frames below ${THRESHOLD} dB"
  exit 1
fi
echo "PASS: all frames >= ${THRESHOLD} dB"
