#!/bin/sh
# Checks, from the outside and with no sign-in, that a browser page of another site can read a part of a file of
# the bucket through its host.
#
#   sh infra/check.sh infra/<brand>.env
set -eu

names=${1:?give the names file, for example infra/folio.env}
# shellcheck disable=SC1090
. "$(cd "$(dirname "$names")" && pwd)/$(basename "$names")"
url="https://$HOST/check.txt"
fail=0
say() { if [ "$1" = 0 ]; then echo "PASS $2"; else echo "FAIL $2"; fail=1; fi; }

head=$(curl -sS -m 20 -D - -o /dev/null -H 'Origin: https://check.example' -H 'Range: bytes=0-1' "$url" | tr -d '\r') || head=""
body=$(curl -sS -m 20 -H 'Origin: https://check.example' -H 'Range: bytes=0-1' "$url") || body=""
status=$(echo "$head" | head -1)

r=0; echo "$status" | grep -q ' 206' || r=1; say $r "a range request answers 206 ($status)"
r=0; [ "$body" = "ok" ] || r=1; say $r "the two bytes of the range are the bytes of the file"
r=0; echo "$head" | grep -qi '^access-control-allow-origin: \*' || r=1; say $r "the answer permits a page of each site"
r=0; echo "$head" | grep -i '^access-control-expose-headers:' | grep -qi 'content-range' || r=1; say $r "the page can read Content-Range"
r=0; echo "$head" | grep -qi '^content-range: bytes 0-1/3' || r=1; say $r "Content-Range names the part and the size"

list=$(curl -sS -m 20 -o /dev/null -w '%{http_code}' "https://$HOST/") || list=000
r=0; [ "$list" != 200 ] || r=1; say $r "the host gives no list of the bucket (status $list)"
exit $fail
