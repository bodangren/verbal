#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
cd "$SCRIPT_DIR"

BEBAS_FONT="${BEBAS_FONT:-$REPO_ROOT/tools/remotion/public/fonts/bebas-neue/BebasNeue-Regular.ttf}"
if [ ! -f "$BEBAS_FONT" ]; then
  echo "missing font: $BEBAS_FONT" >&2
  exit 2
fi

mkdir -p build/frames build/frames-1080p

# Remove only our named generated PNGs (stale-output guard).
for name in stat-counter-t0.png stat-counter-t0.5.png stat-counter-t1.0.png; do
  rm -f "build/frames/$name" "build/frames-1080p/$name"
done

# Build
blood build slides.main -o build/slides_render

# Render the three reference times (actual reference args)
for spec in "0:0" "15:0.5" "30:1.0"; do
  frame="${spec%%:*}"
  label="${spec##*:}"
  ./build/slides_render --headless-render "build/frames/stat-counter-t${label}.png" \
    --frame "$frame" --fps 30 --duration-frames 90 \
    --value 1000 --label CASES --sublabel "and counting" \
    --font-bebas "$BEBAS_FONT"
done

# Downscale 2x host output to 1080p for comparison.
for f in stat-counter-t0.png stat-counter-t0.5.png stat-counter-t1.0.png; do
  ffmpeg -y -v error -i "build/frames/$f" -vf scale=1920:1080 -frames:v 1 "build/frames-1080p/$f"
done

# Verify fresh expected dimensions.
python3 - <<'PY2'
import struct, os, sys
expected = ["stat-counter-t0.png", "stat-counter-t0.5.png", "stat-counter-t1.0.png"]
ok = True
for name in expected:
    p = os.path.join("build/frames-1080p", name)
    if not os.path.exists(p):
        print("missing", p); ok = False; continue
    b = open(p,'rb').read(24)
    w,h = struct.unpack('>II', b[16:24])
    print(name, w, h, os.path.getsize(p))
    if (w,h) != (1920,1080):
        print("unexpected dimensions", p, w, h); ok = False
sys.exit(0 if ok else 1)
PY2
