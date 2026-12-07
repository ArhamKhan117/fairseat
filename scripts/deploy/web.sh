#!/usr/bin/env bash
# Builds the web app against the hosted services and deploys the static files to the Vercel project "fairseat-app".
# Usage: scripts/deploy/web.sh <host>   (for example 34-88-206-175.sslip.io)
set -euo pipefail
HOST=$1
cd "$(dirname "$0")/../.."
VITE_ATTESTOR_URL=https://attestor.$HOST VITE_BOX_OFFICE_URL=https://box.$HOST VITE_DRAW_URL=https://draw.$HOST VITE_LAST_CALL_URL=https://lastcall.$HOST \
  VITE_DROPS_CONTRACT=$(node -e "console.log(require('./deployments/testnet.json').drops.index)") \
  VITE_WEB_ORIGIN=https://fairseat-app.vercel.app pnpm --filter @fairseat/web build
WORK=$(mktemp -d)/fairseat-app
mkdir -p "$WORK" && cp -R apps/web/dist/. "$WORK/"
cat >"$WORK/vercel.json" <<'JSON'
{
  "rewrites": [{ "source": "/(.*)", "destination": "/index.html" }],
  "headers": [{ "source": "/assets/(.*)", "headers": [{ "key": "Cache-Control", "value": "public, max-age=31536000, immutable" }] }]
}
JSON
(cd "$WORK" && vercel deploy --prod --yes >/dev/null && rm -f .env.local)
rm -rf "$(dirname "$WORK")"
echo "deployed https://fairseat-app.vercel.app"
