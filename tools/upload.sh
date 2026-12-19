#!/bin/sh
# Puts the files of one build into the bucket of a deployment, and checks them through the host of the bucket.
#
#   sh tools/upload.sh infra/<brand>.env <folder with <app>-<hash>.erofs, <app>.json and <app>.packages, and/or
#                                         <app>-<hash>-<unkernel version>.snapshot with its .snapshot.json>
#
# A file of the bucket never changes: the name of an image has the start of its SHA-256. An image that is there
# with the same bytes is left as it is. An image that is there with other bytes fails the run.
#
# The sign-in:
# - The workflow gives CLOUDFLARE_API_TOKEN (an R2 token for this one bucket) and CLOUDFLARE_ACCOUNT_ID. The script
#   then writes through R2's S3 interface with the `aws` program of the runner. Cloudflare's own API refuses such a
#   token for objects ("Authentication error", measured on 15 December 2026), and wrangler uses that API.
# - A person with no token signs in with the wrangler of infra/ (npm ci --ignore-scripts --prefix infra).
set -eu

names=${1:?give the names file, for example infra/folio.env}
out=${2:?give the folder of the build}
# shellcheck disable=SC1090
. "$(cd "$(dirname "$names")" && pwd)/$(basename "$names")"
: "${BUCKET:?BUCKET is not in the names file}" "${HOST:?HOST is not in the names file}"

sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@" | cut -d' ' -f1; else shasum -a 256 "$@" | cut -d' ' -f1; fi; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# put_object <file> <name in the bucket> <content type> <cache control>
if [ -n "${CLOUDFLARE_API_TOKEN:-}" ]; then
  : "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is not set}"
  command -v aws >/dev/null 2>&1 || { echo "FAIL the program aws is not here" >&2; exit 1; }
  # The S3 key of a Cloudflare token is the id of the token, and the S3 secret is the SHA-256 of its value
  # (Cloudflare's rule). The token goes to curl on standard input, not on the command line.
  verify() { printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" | curl -sS -m 30 -K - "https://api.cloudflare.com/client/v4/$1/tokens/verify" | sed -n 's/.*"id": *"\([0-9a-f]\{32\}\)".*/\1/p'; }
  id=$(verify "accounts/$CLOUDFLARE_ACCOUNT_ID")
  [ -n "$id" ] || id=$(verify user)
  [ -n "$id" ] || { echo "FAIL Cloudflare does not know the token. Is the secret the token value, and is the account id correct?" >&2; exit 1; }
  AWS_ACCESS_KEY_ID=$id
  AWS_SECRET_ACCESS_KEY=$(printf %s "$CLOUDFLARE_API_TOKEN" | sha)
  export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION=auto AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
  put_object() { aws s3api put-object --endpoint-url "https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com" --bucket "$BUCKET" --key "$2" --body "$1" --content-type "$3" --cache-control "$4" >/dev/null; }
else
  export WRANGLER_HIDE_BANNER=true WRANGLER_SEND_METRICS=false
  # wrangler at the exact version of infra/package-lock.json. This script downloads no program.
  wrangler=$(cd "$(dirname "$0")/../infra" && pwd)/node_modules/.bin/wrangler
  [ -x "$wrangler" ] || { echo "FAIL wrangler is not installed. Run: npm ci --ignore-scripts --prefix infra" >&2; exit 1; }
  put_object() { "$wrangler" r2 object put "$BUCKET/$2" --file "$1" --content-type "$3" --cache-control "$4" --remote >/dev/null; }
fi

# The status of a file at the host; its bytes go to $tmp/got.
fetch() { curl -sS -m 600 -o "$tmp/got" -w '%{http_code}' "https://$HOST/$1"; }
put() { put_object "$1" "$2" "$3" "public, max-age=31536000, immutable"; }

# The sign-in can write: put the 3 bytes of the check file again (infra/setup.sh made it with the same bytes). A
# run with an image that is there writes nothing else, so this is its only proof of the sign-in.
printf 'ok\n' > "$tmp/check"
put_object "$tmp/check" check.txt text/plain no-cache || { echo "FAIL the sign-in cannot write to the bucket $BUCKET" >&2; exit 1; }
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

# A snapshot (tools/snapshot.mjs): the file, then its record. The runner of Folio reads the record first, so a record at
# the host has its file. The record names the SHA-256 of the file.
for snap in "$out"/*.snapshot; do
  [ -f "$snap" ] || continue
  found=1
  name=$(basename "$snap")
  record="$snap.json"
  [ -f "$record" ] || { echo "FAIL $name has no record $name.json" >&2; exit 1; }
  want=$(sha "$snap")
  grep -q "\"sha256\": \"$want\"" "$record" || { echo "FAIL $name.json does not name the SHA-256 $want of $name" >&2; exit 1; }
  image=$(tr -d ' \n' < "$record" | sed -n 's/.*"image":{"sha256":"\([0-9a-f]\{16\}\).*/\1/p')
  case "$name" in *-"$image"-*) ;; *) echo "FAIL $name: the name does not have the start of the SHA-256 of its image" >&2; exit 1 ;; esac

  status=$(fetch "$name")
  if [ "$status" = 200 ]; then
    if [ "$(sha "$tmp/got")" = "$want" ]; then echo "PASS $name is there with the same bytes"; continue; fi
    echo "FAIL $name is there with other bytes" >&2; exit 1
  fi
  [ "$status" = 404 ] || { echo "FAIL $name: the host answers $status" >&2; exit 1; }
  put "$snap" "$name" application/octet-stream
  put "$record" "$name.json" application/json
  status=$(fetch "$name")
  [ "$status" = 200 ] && [ "$(sha "$tmp/got")" = "$want" ] || { echo "FAIL $name: the host does not give the bytes of the build (status $status)" >&2; exit 1; }
  echo "PASS $name put; https://$HOST/$name gives the SHA-256 $want"
done
[ "$found" = 1 ] || { echo "FAIL no image and no snapshot in $out" >&2; exit 1; }
