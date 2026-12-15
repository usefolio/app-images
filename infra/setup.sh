#!/bin/sh
# Makes the infrastructure of one deployment from its names file, or brings it to the state that this folder
# describes. A second run changes nothing.
#
#   CLOUDFLARE_ZONE_ID=<the id of ZONE_NAME> sh infra/setup.sh infra/<brand>.env
#
# It uses the wrangler of this folder (npm ci --ignore-scripts --prefix infra) with the sign-in of the person who
# runs it (infra/node_modules/.bin/wrangler login), or with CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID. It reads
# and writes no secret.
set -eu

names=${1:?give the names file, for example infra/folio.env}
here=$(cd "$(dirname "$0")" && pwd)
# shellcheck disable=SC1090
. "$(cd "$(dirname "$names")" && pwd)/$(basename "$names")"
: "${BUCKET:?BUCKET is not in the names file}" "${HOST:?HOST is not in the names file}" "${ZONE_NAME:?ZONE_NAME is not in the names file}"
: "${CLOUDFLARE_ZONE_ID:?set CLOUDFLARE_ZONE_ID to the id of the zone (the Overview page of the zone shows it)}"
case "$HOST" in *."$ZONE_NAME") ;; *) echo "HOST $HOST is not a name of the zone $ZONE_NAME" >&2; exit 2 ;; esac

export WRANGLER_HIDE_BANNER=true WRANGLER_SEND_METRICS=false
# wrangler at the exact version of package-lock.json. This script downloads no program.
[ -x "$here/node_modules/.bin/wrangler" ] || { echo "wrangler is not installed. Run: npm ci --ignore-scripts --prefix infra" >&2; exit 2; }
w() { "$here/node_modules/.bin/wrangler" "$@"; }

echo "1. The bucket $BUCKET"
if w r2 bucket info "$BUCKET" >/dev/null 2>&1; then echo "   is there"; else w r2 bucket create "$BUCKET" >/dev/null; echo "   made"; fi

echo "2. The CORS rule of the bucket (infra/cors.json)"
w r2 bucket cors set "$BUCKET" --file "$here/cors.json" --force >/dev/null
echo "   set"

echo "3. The host $HOST"
if w r2 bucket domain list "$BUCKET" 2>/dev/null | grep -q "$HOST"; then
  echo "   is there"
else
  w r2 bucket domain add "$BUCKET" --domain "$HOST" --zone-id "$CLOUDFLARE_ZONE_ID" --min-tls 1.2 --force >/dev/null
  echo "   made"
fi

echo "4. The file of the check (check.txt)"
tmp=$(mktemp)
printf 'ok\n' > "$tmp"
w r2 object put "$BUCKET/check.txt" --file "$tmp" --content-type text/plain --remote >/dev/null
rm -f "$tmp"
echo "   put"

echo "Done. Run: sh infra/check.sh $names"
