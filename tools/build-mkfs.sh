#!/bin/sh
# Make mkfs.erofs with zstd, in a tools root of its own: <work folder>/tools/out/mkfs.erofs.
#
#   sudo tools/build-mkfs.sh <work folder> <alpine base tar.gz>
#
# unkernel reads erofs images with zstd or LZMA. The mkfs.erofs of Alpine has neither, so this script compiles
# erofs-utils from its source, checked by SHA-256. The compiler stays in the tools root and never gets into an image.
set -eu

WORK=${1:?work folder}; BASE=${2:?alpine base}
VERSION=1.9.4
SHA=7d135aa2550326a5acf20f53c518aea5a8900015ce50700044e40f818c31dd80
T="$WORK/tools"

get() { if command -v curl >/dev/null; then curl -fsSL -o "$2" "$1"; else wget -q -O "$2" "$1"; fi; }
enter() {
  r=$1; shift
  mount --bind /dev "$r/dev"; mount -t proc proc "$r/proc"
  set +e; chroot "$r" /bin/sh -c "$*"; code=$?; set -e
  umount "$r/proc"; umount "$r/dev"
  return $code
}

rm -rf "$T"; mkdir -p "$T"; tar -xzf "$BASE" -C "$T"
cp /etc/resolv.conf "$T/etc/resolv.conf"
mkdir -p "$T/src" "$T/out"
get "https://github.com/erofs/erofs-utils/archive/refs/tags/v$VERSION.tar.gz" "$T/src/erofs-utils.tar.gz"
echo "$SHA  $T/src/erofs-utils.tar.gz" | sha256sum -c - >/dev/null || { echo "the source of erofs-utils does not have the expected SHA-256" >&2; exit 1; }
enter "$T" 'apk add --no-cache build-base autoconf automake libtool pkgconf zstd-dev lz4-dev zlib-dev xz-dev util-linux-dev > /src/apk.log 2>&1' || { tail -20 "$T/src/apk.log" >&2; exit 1; }
enter "$T" "cd /src && tar -xzf erofs-utils.tar.gz && cd erofs-utils-$VERSION && ./autogen.sh > /src/build.log 2>&1 && ./configure --with-libzstd --enable-multithreading --disable-fuse >> /src/build.log 2>&1 && make -j\$(nproc) >> /src/build.log 2>&1 && cp mkfs/mkfs.erofs /out/" || { tail -30 "$T/src/build.log" >&2; exit 1; }
enter "$T" '/out/mkfs.erofs --version 2>&1 | head -2'
enter "$T" '/out/mkfs.erofs --version 2>&1' | grep -q zstd || { echo "mkfs.erofs has no zstd" >&2; exit 1; }
