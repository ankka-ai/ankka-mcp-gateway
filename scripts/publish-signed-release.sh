#!/usr/bin/env bash
# Publishes one signed release directory to the release bucket, once, through
# the generated create-only Worker, and writes its receipt. Used by the Release
# workflow; see docs/RELEASE_WORKFLOW.md.
set -euo pipefail

signed="$1"
receipt="$2"
port=5732
work="$(mktemp -d)"
publisher="$work/publisher"

node apps/installer/scripts/generate-r2-publication-worker.mjs --publish-dir "$signed" \
  --account-id "$CLOUDFLARE_ACCOUNT_ID" --bucket "$RELEASE_BUCKET" \
  --public-key "$RELEASE_PUBLIC_KEY" --out "$publisher" > "$work/generate.log"
plan="$(sed -nE 's/^Object-plan SHA-256: ([a-f0-9]{64})$/\1/p' "$work/generate.log")"
wrangler="$PWD/node_modules/.bin/wrangler"

(cd "$publisher" && exec "$wrangler" dev --config wrangler.toml --ip 127.0.0.1 --port "$port") > "$work/wrangler.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true; rm -rf "$work"' EXIT

# Any other path answers 404 without touching the bucket or using up the one attempt.
for attempt in $(seq 60); do
  status="$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/ready" || true)"
  if [ "$status" = 404 ]; then break; fi
  if [ "$attempt" = 60 ] || ! kill -0 "$server" 2>/dev/null; then
    echo "The publisher did not start. Nothing was published."
    exit 1
  fi
  sleep 1
done

status="$(curl -s -m 600 -X POST -o "$receipt" -w '%{http_code}' "http://127.0.0.1:$port/__ankka/publish/$plan" || true)"
if [ "$status" != 200 ] || [ "$(jq -r .status "$receipt")" != published ]; then
  # The publisher answers failures with a fixed code and nothing else.
  echo "Publication did not complete: $(jq -r '.error // "no_answer"' "$receipt" 2>/dev/null || echo no_answer)"
  exit 1
fi
echo "Published object plan $plan"
