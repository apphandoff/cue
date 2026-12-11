#!/usr/bin/env bash
# Build the resource folder the kinetic proof scenes read through CUE_RES:
#   cards/<name>.png    rounded 4:5 photo cards cut from the test clips (not committed: the
#                       clips are third-party footage)
#   doodles/*.svg       hand-drawn arrow, burst and bracket strokes (committed, CC0, ours)
# usage: make-res.sh <out-dir>     (needs ffmpeg and python3 with Pillow)
set -euo pipefail
out=${1:?usage: make-res.sh <out-dir>}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
mkdir -p "$out/cards" "$out/doodles"
cp "$here"/doodles/*.svg "$out/doodles/"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
i=0
grab() { # clip seconds name
    ffmpeg -v error -y -ss "$2" -i "$root/ref/test-onto/$1" -frames:v 1 "$tmp/$3.png"
}
grab "clip (1).mp4" 21 c1
grab "clip (1).mp4" 47 c2
grab "clip (1).mp4" 66 c3
grab "clip (2).mp4" 19 c4
grab "clip (2).mp4" 27 c5
grab "Man_working_in_coffee_shop_c2b7a449.mp4" 3 c6
grab "IBl0wFSfAHpIyb7P.mp4" 12 c7
python3 - "$tmp" "$out/cards" <<'EOF'
import sys, os
from PIL import Image, ImageDraw
src, dst = sys.argv[1], sys.argv[2]
W, H, R = 600, 750, 44
for f in sorted(os.listdir(src)):
    im = Image.open(os.path.join(src, f)).convert("RGB")
    # cover-crop to 4:5, never stretched
    s = max(W / im.width, H / im.height)
    im = im.resize((round(im.width * s), round(im.height * s)), Image.LANCZOS)
    x, y = (im.width - W) // 2, (im.height - H) // 2
    im = im.crop((x, y, x + W, y + H)).convert("RGBA")
    m = Image.new("L", (W, H), 0)
    ImageDraw.Draw(m).rounded_rectangle((0, 0, W - 1, H - 1), R, fill=255)
    im.putalpha(m)
    im.save(os.path.join(dst, os.path.splitext(f)[0] + ".png"))
EOF
echo "resources in $out"
