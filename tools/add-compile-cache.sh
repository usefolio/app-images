#!/bin/sh
# Put a Node.js compile cache into the root of a build, and make the image again.
#
#   sudo sh tools/add-compile-cache.sh <app> <work folder> <output name> <cache.tar>
#
# The cache comes from `tools/boot-check.mjs <app> <image> --compile-cache <cache.tar>`: one start of the app's server
# in unkernel, on the image of the same build. It goes to the folder of app.json `start.compileCache`, read-only in the
# image; the server's environment (app.json `server.env`) names that folder in NODE_COMPILE_CACHE. Node.js reads it
# and does not fail when it cannot write it (Step 11 of the unkernel app engine: −3.5 s of the HyperFrames Studio's
# start).
set -eu

APP=${1:?usage: add-compile-cache.sh <app> <work folder> <output name> <cache.tar>}
WORK=$(cd "${2:?work folder}" && pwd)
NAME=${3:?output name}
CACHE=${4:?cache.tar}
HERE=$(cd "$(dirname "$0")/.." && pwd)
SPEC="$HERE/apps/$APP/app.json"
ROOT="$WORK/root-$NAME"
[ -d "$ROOT" ] || { echo "no root: $ROOT" >&2; exit 2; }
FOLDER=$(python3 -c 'import json,sys; s=json.load(open(sys.argv[1])); f=s["start"]["compileCache"]; assert s["server"]["env"]["NODE_COMPILE_CACHE"] == f, "server.env.NODE_COMPILE_CACHE is not start.compileCache"; print(f)' "$SPEC")
case "$FOLDER" in /opt/app/*) ;; *) echo "start.compileCache must be a folder below /opt/app" >&2; exit 2 ;; esac

rm -rf "$ROOT$FOLDER"; mkdir -p "$ROOT$FOLDER"
tar -xf "$CACHE" -C "$ROOT$FOLDER" --no-same-owner
chown -R 0:0 "$ROOT$FOLDER"; find "$ROOT$FOLDER" -type d -exec chmod 755 {} +; find "$ROOT$FOLDER" -type f -exec chmod 644 {} +
echo "the compile cache: $(find "$ROOT$FOLDER" -type f | wc -l) files, $(du -sk "$ROOT$FOLDER" | cut -f1) KiB in $FOLDER"
sh "$HERE/tools/make-erofs.sh" "$APP" "$WORK" "$NAME"
