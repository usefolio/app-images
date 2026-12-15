#!/bin/sh
# Puts the files of one build into the bucket of a deployment, and checks them through the host of the bucket.
#
#   sh tools/upload.sh infra/<brand>.env <folder with <app>-<hash>.erofs, <app>.json and <app>.packages>
#
# A file of the bucket never changes: the name of an image has the start of its SHA-256. An image that is there
# with the same bytes is left as it is. An image that is there with other bytes fails the run.
# It uses the wrangler of infra/ (npm ci --ignore-scripts --prefix infra): with the sign-in of the person who runs
# it, or with CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID (the workflow).
set -eu

names=${1:?give the names file, for example infra/folio.env}
out=${2:?give the folder of the build}
# shellcheck disable=SC1090
. "$(cd "$(dirname "$names")" && pwd)/$(basename "$names")"
: "${BUCKET:?BUCKET is not in the names file}" "${HOST:?HOST is not in the names file}"

export WRANGLER_HIDE_BANNER=true WRANGLER_SEND_METRICS=false
# wrangler at the exact version of infra/package-lock.json. This script downloads no program.
wrangler=$(cd "$(dirname "$0")/../infra" && pwd)/node_modules/.bin/wrangler
[ -x "$wrangler" ] || { echo "FAIL wrangler is not installed. Run: npm ci --ignore-scripts --prefix infra" >&2; exit 1; }
w() { "$wrangler" "$@"; }
sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# The status of a file at the host; its bytes go to $tmp/got.
fetch() { curl -sS -m 600 -o "$tmp/got" -w '%{http_code}' "https://$HOST/$1"; }
put() { w r2 object put "$BUCKET/$2" --file "$1" --content-type "$3" --cache-control "public, max-age=31536000, immutable" --remote >/dev/null; }

# The sign-in can write: put the 3 bytes of the check file again (infra/setup.sh made it with the same bytes). A
# run with an image that is there writes nothing else, so this is its only proof of the token.
printf 'ok\n' > "$tmp/check"
w r2 object put "$BUCKET/check.txt" --file "$tmp/check" --content-type text/plain --remote >/dev/null || { echo "FAIL the sign-in cannot write to the bucket $BUCKET" >&2; exit 1; }
echo "PASS the sign-in can write to the bucket"

found=0
for image in "$out"/*.erofs; do
  [ -f "$image" ] || continue
  found=1
  name=$(basename "$image" .erofs)
  app=${name%-*}
  want=$(sha "$image")
  case "$want" in "${name##*-}"*) ;; *) echo "FAIL $name.erofs: the name does not have the start of the SHA-256 $want" >&2; exit 1 ;; esac

  status=$(fetch "$name.erofs")
  if [ "$status" = 200 ]; then
    if [ "$(sha "$tmp/got")" = "$want" ]; then echo "PASS $name.erofs is there with the same bytes"; continue; fi
    echo "FAIL $name.erofs is there with other bytes" >&2; exit 1
  fi
  [ "$status" = 404 ] || { echo "FAIL $name.erofs: the host answers $status" >&2; exit 1; }

  # The image goes last: an image at the host has its two record files.
  put "$out/$app.json" "$name.json" application/json
  put "$out/$app.packages" "$name.packages" "text/plain; charset=utf-8"
  put "$image" "$name.erofs" application/octet-stream

  status=$(fetch "$name.erofs")
  [ "$status" = 200 ] && [ "$(sha "$tmp/got")" = "$want" ] || { echo "FAIL $name.erofs: the host does not give the bytes of the build (status $status)" >&2; exit 1; }
  echo "PASS $name.erofs put; https://$HOST/$name.erofs gives the SHA-256 $want"
done
[ "$found" = 1 ] || { echo "FAIL no image in $out" >&2; exit 1; }
