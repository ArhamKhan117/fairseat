#!/usr/bin/env bash
# Deploys the four Fairseat services to the GCP VM behind Caddy (automatic HTTPS on <name>.<ip>.sslip.io).
# Usage: scripts/deploy/gcp.sh <project> <zone> <vm> <host> <webUrl>
# Example: scripts/deploy/gcp.sh fairseat-259537 europe-north1-a fairseat-1 34-88-206-175.sslip.io https://fairseat-app.vercel.app
set -euo pipefail
PROJECT=$1 ZONE=$2 VM=$3 HOST=$4 WEB_URL=$5
GCLOUD=${GCLOUD:-$(command -v gcloud || echo "$HOME/google-cloud-sdk/bin/gcloud")}
cd "$(dirname "$0")/../.."
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

# Source: only files git would track (nothing from internal/, no keys), plus the deploy files.
git ls-files -co --exclude-standard -- package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json packages services deployments deploy \
  agents/fan-agent/package.json apps/web/package.json tools/web3id-issuer/Cargo.toml tools/web3id-issuer/Cargo.lock tools/web3id-issuer/src >"$WORK/files"
tar -czf "$WORK/src.tgz" -T "$WORK/files"

# Secrets: one env file per service, written locally with mode 600, copied, then deleted with $WORK.
npx tsx scripts/deploy/secrets.ts "$WORK/secrets" "$HOST" "$WEB_URL"
tar -czf "$WORK/secrets.tgz" -C "$WORK" secrets

"$GCLOUD" compute scp --quiet --project="$PROJECT" --zone="$ZONE" "$WORK/src.tgz" "$WORK/secrets.tgz" "$VM":/tmp/
"$GCLOUD" compute ssh "$VM" --quiet --project="$PROJECT" --zone="$ZONE" --command "
  set -e
  until command -v docker-compose >/dev/null; do echo 'waiting for docker'; sleep 5; done
  sudo mkdir -p /opt/fairseat && cd /opt/fairseat
  sudo tar -xzf /tmp/src.tgz && sudo tar -xzf /tmp/secrets.tgz -C deploy && rm -f /tmp/src.tgz /tmp/secrets.tgz
  sudo chmod 700 deploy/secrets && sudo chmod 600 deploy/secrets/*
  echo 'FAIRSEAT_HOST=$HOST' | sudo tee deploy/.env >/dev/null
  cd deploy && sudo docker-compose build
  # One-time move from the old shared volume to one volume per service: each gets only its own database files.
  if sudo docker volume inspect deploy_data >/dev/null 2>&1; then
    sudo docker-compose stop
    for svc in facilitator attestor box-office last-call draw; do
      sudo docker volume create deploy_\${svc}-data >/dev/null
      sudo docker run --rm --user 0 --entrypoint sh -v deploy_data:/from:ro -v deploy_\${svc}-data:/to fairseat-services -c \"ls /to/*.db >/dev/null 2>&1 || (cp -a /from/\${svc}*.db* /to/ && chown -R 1000:1000 /to)\"
    done
    sudo docker-compose up -d --remove-orphans
    echo 'old shared volume deploy_data kept; remove it by hand once the services read their new volumes'
  else
    sudo docker-compose up -d --remove-orphans
  fi
  # Each deploy leaves the previous image behind untagged; drop those so repeated deploys cannot fill the disk.
  sudo docker image prune -f >/dev/null
  sudo docker-compose ps
"
echo "deployed: https://box.$HOST https://attestor.$HOST https://draw.$HOST"
