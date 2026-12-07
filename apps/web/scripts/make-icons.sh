#!/usr/bin/env bash
# Rasterises the Fairseat mark (public/favicon.svg, light variant) into the PNG icons the app ships.
# Needs rsvg-convert (librsvg). Usage: apps/web/scripts/make-icons.sh
set -euo pipefail
cd "$(dirname "$0")/.."
SVG=public/favicon.svg
# Full-bleed square for Apple (iOS rounds the corners itself).
sed -e 's/rx="8"/rx="0"/' -e 's/@media[^}]*}[^}]*}[^}]*}//' "$SVG" > /tmp/fairseat-apple.svg
rsvg-convert -w 180 -h 180 /tmp/fairseat-apple.svg -o public/apple-touch-icon.png
rsvg-convert -w 32 -h 32 "$SVG" -o public/favicon-32.png
rsvg-convert -w 512 -h 512 "$SVG" -o public/icon-512.png
rm -f /tmp/fairseat-apple.svg
echo "icons written to apps/web/public"
