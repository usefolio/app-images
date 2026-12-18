#!/bin/sh
# Make the erofs file system of a root, and write unkernel's distro header into its first bytes.
#
#   sudo sh tools/make-erofs.sh <app> <work folder> <output name>
#
# The root is <work folder>/root-<output name> (tools/build-image.sh makes it), and the tool is the mkfs.erofs of
# <work folder>/tools. It writes <work folder>/<output name>.erofs and prints its SHA-256.
#
# The file system: zstd, one fixed time for each file, one fixed UUID, the label that unkernel looks for.
# The header (136 bytes at offset 0; erofs starts at 1 KiB, so these bytes are free) tells unkernel to fetch the whole
# image in one streaming request at the open, so that a read of the guest waits for its own bytes and not for a range
# request of its own (Step 11 of the unkernel app engine: 82 such requests took 12 to 15 s on a hosted image store).
set -eu

APP=${1:?usage: make-erofs.sh <app> <work folder> <output name>}
WORK=$(cd "${2:?work folder}" && pwd)
NAME=${3:?output name}
HERE=$(cd "$(dirname "$0")/.." && pwd)
SPEC="$HERE/apps/$APP/app.json"
ROOT="$WORK/root-$NAME"
[ -d "$ROOT" ] || { echo "no root: $ROOT" >&2; exit 2; }
field() { python3 -c 'import json,sys; v=json.load(open(sys.argv[1]))
for k in sys.argv[2].split("."): v=v[k]
print(v)' "$SPEC" "$1"; }
UUID=$(field image.uuid); TIME=$(field image.time)

mkdir -p "$WORK/tools/mnt/src"
mount --bind "$ROOT" "$WORK/tools/mnt/src"; mount --bind /dev "$WORK/tools/dev"
set +e
chroot "$WORK/tools" /out/mkfs.erofs -zzstd,level=12 -C131072 -Efragments -L kwroot -T "$TIME" --all-time -U "$UUID" "/$NAME.erofs" /mnt/src > "$WORK/$NAME.mkfs.log" 2>&1
code=$?
set -e
umount "$WORK/tools/dev"; umount "$WORK/tools/mnt/src"
[ $code = 0 ] || { tail -20 "$WORK/$NAME.mkfs.log" >&2; exit $code; }
mv "$WORK/tools/$NAME.erofs" "$WORK/$NAME.erofs"; chmod 644 "$WORK/$NAME.erofs"

# unkernel's distro header (readDistroHeader of unkernel): "KWDISTRO", version 1, its length, the image's size, the
# bytes to prefetch (all of them), the distro's name, the image's id, and no background part.
python3 - "$WORK/$NAME.erofs" "$(cat "$ROOT/usr/lib/kw-distro")" "$UUID" <<'EOF'
import os, struct, sys
path, distro, image = sys.argv[1], sys.argv[2].strip(), sys.argv[3]
size = os.path.getsize(path)
with open(path, 'r+b') as f:
    if any(f.read(136)):
        sys.exit('the first 136 bytes of the image are not free')
    head = b'KWDISTRO' + struct.pack('<IIQQ', 1, 136, size, size)
    head += distro.encode()[:31].ljust(32, b'\0') + image.encode()[:63].ljust(64, b'\0') + struct.pack('<Q', 0)
    assert len(head) == 136
    f.seek(0)
    f.write(head)
EOF
echo "$(sha256sum "$WORK/$NAME.erofs" | cut -d' ' -f1)  $(stat -c %s "$WORK/$NAME.erofs") bytes  $WORK/$NAME.erofs"
