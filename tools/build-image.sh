#!/bin/sh
# Build the image of one app: a read-only erofs file system that unkernel starts.
#
#   sudo tools/build-image.sh <app> <work folder> [<output name>]
#
# It needs Linux on arm64 (the programs of the image are arm64, and the install steps run them), root, Docker with
# buildx, python3, and curl or wget.
# It writes <work folder>/<output name>.erofs and <work folder>/<output name>.packages.
# The same commit gives the same bytes, also on another day: the app's Dockerfile fixes its base by digest and each
# package by its version, the lock file fixes each npm package, the account `user` gets one fixed day in /etc/shadow,
# and the file system gets one fixed time and one fixed UUID.
set -eu

APP=${1:?usage: build-image.sh <app> <work folder> [<output name>]}
WORK=$(mkdir -p "${2:?work folder}" && cd "$2" && pwd)
NAME=${3:-$APP}
HERE=$(cd "$(dirname "$0")/.." && pwd)
SPEC="$HERE/apps/$APP/app.json"
[ -f "$SPEC" ] || { echo "no app: $APP" >&2; exit 2; }
[ "$(uname -m)" = aarch64 ] || { echo "this build needs Linux on arm64 (found $(uname -m))" >&2; exit 2; }

# One value of app.json by its path, for example: field base.sha256
field() { python3 -c 'import json,sys; v=json.load(open(sys.argv[1]))
for k in sys.argv[2].split("."): v=v[k]
print(v)' "$SPEC" "$1"; }
ALPINE=$(field base.alpine); ARCH=$(field base.arch); BASE_SHA=$(field base.sha256)
UUID=$(field image.uuid); TIME=$(field image.time)
[ -n "$ALPINE" ] && [ -n "$BASE_SHA" ] && [ -n "$UUID" ] && [ -n "$TIME" ] || { echo "app.json: base and image are incomplete" >&2; exit 2; }

get() { if command -v curl >/dev/null; then curl -fsSL -o "$2" "$1"; else wget -q -O "$2" "$1"; fi; }
# enter <root> <command>: run a command in a root, with /dev and /proc for the time of the command.
enter() {
  r=$1; shift
  mount --bind /dev "$r/dev"; mount -t proc proc "$r/proc"
  set +e; chroot "$r" /bin/sh -c "$*"; code=$?; set -e
  umount "$r/proc"; umount "$r/dev"
  return $code
}

# 1. The base of the tools root (step 2): Alpine's own root for arm64, checked. The root of the app comes from its
#    Dockerfile (step 3).
BASE="alpine-minirootfs-$ALPINE-$ARCH.tar.gz"
BRANCH="v$(echo "$ALPINE" | cut -d. -f1,2)"
[ -f "$WORK/$BASE" ] || get "https://dl-cdn.alpinelinux.org/alpine/$BRANCH/releases/$ARCH/$BASE" "$WORK/$BASE"
echo "$BASE_SHA  $WORK/$BASE" | sha256sum -c - >/dev/null || { echo "the base does not have the SHA-256 of app.json" >&2; exit 1; }

# 2. The tool: mkfs.erofs with zstd (tools/build-mkfs.sh makes it one time for a work folder).
[ -x "$WORK/tools/out/mkfs.erofs" ] || sh "$HERE/tools/build-mkfs.sh" "$WORK" "$WORK/$BASE"

# 3. The root: the app's Dockerfile, built for arm64 with no cache (each build runs each step again), as files.
[ -f "$HERE/apps/$APP/Dockerfile" ] || { echo "no Dockerfile: apps/$APP/Dockerfile" >&2; exit 2; }
ROOT="$WORK/root-$NAME"
rm -rf "$ROOT" "$WORK/$NAME.root.tar"; mkdir "$ROOT"
docker buildx build --platform linux/arm64 --no-cache --progress plain --output "type=tar,dest=$WORK/$NAME.root.tar" "$HERE/apps/$APP" > "$WORK/$NAME.install.log" 2>&1 || { tail -30 "$WORK/$NAME.install.log" >&2; echo "the build of the Dockerfile failed" >&2; exit 1; }
tar -xf "$WORK/$NAME.root.tar" -C "$ROOT" --numeric-owner
rm -f "$WORK/$NAME.root.tar"
tail -3 "$WORK/$NAME.install.log"

# 4. What unkernel needs in an image: its start table, a name, and the account `user`.
cp "$HERE/tools/guest/inittab" "$ROOT/etc/inittab"
echo "$APP" | tr -cd 'a-z0-9' > "$ROOT/usr/lib/kw-distro"; echo >> "$ROOT/usr/lib/kw-distro"
enter "$ROOT" 'adduser -D -u 1000 user'
# adduser writes the day of the build as the last change of the password; the image gets the day of its fixed time.
DAY=$((TIME / 86400))
sed -i "s/^user:\([^:]*\):[0-9]*:/user:\1:$DAY:/" "$ROOT/etc/shadow"
grep -q "^user:[^:]*:$DAY:" "$ROOT/etc/shadow" || { echo "/etc/shadow: the day of the account user is not fixed" >&2; exit 1; }
mkdir -p "$ROOT/workspace"

# 5. Nothing of the build stays: no log with a time in it, no resolver file, no cache.
enter "$ROOT" 'apk info -v 2>/dev/null | sort' > "$WORK/$NAME.packages"
rm -rf "$ROOT/etc/resolv.conf" "$ROOT/var/log/apk.log" "$ROOT/var/cache/apk"/* "$ROOT/tmp"/* "$ROOT/root/.ash_history"

# 6. The file system: zstd, one fixed time for each file, one fixed UUID, the label that unkernel looks for.
mkdir -p "$WORK/tools/mnt/src"
mount --bind "$ROOT" "$WORK/tools/mnt/src"; mount --bind /dev "$WORK/tools/dev"
set +e
chroot "$WORK/tools" /out/mkfs.erofs -zzstd,level=12 -C131072 -Efragments -L kwroot -T "$TIME" --all-time -U "$UUID" "/$NAME.erofs" /mnt/src > "$WORK/$NAME.mkfs.log" 2>&1
code=$?
set -e
umount "$WORK/tools/dev"; umount "$WORK/tools/mnt/src"
[ $code = 0 ] || { tail -20 "$WORK/$NAME.mkfs.log" >&2; exit $code; }
mv "$WORK/tools/$NAME.erofs" "$WORK/$NAME.erofs"; chmod 644 "$WORK/$NAME.erofs"
echo "$(sha256sum "$WORK/$NAME.erofs" | cut -d' ' -f1)  $(stat -c %s "$WORK/$NAME.erofs") bytes  $WORK/$NAME.erofs"
