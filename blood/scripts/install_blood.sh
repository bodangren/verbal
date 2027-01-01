#!/bin/sh
# Install the most recent Blood compiler release, no sudo.
# Usage: install_blood.sh <dest-dir>
# Prints the installed version and appends it to <dest-dir>/../blood-version.txt
# so a later failure can be traced to a Blood update.
set -eu

dest="${1:?usage: install_blood.sh <dest-dir>}"

platform=$(uname -sm)
case "$platform" in
    "Linux x86_64") host=linux-x86_64 ;;
    "Linux aarch64") host=linux-arm64 ;;
    "Darwin arm64") host=macos-arm64 ;;
    *) echo "no prebuilt Blood for $platform" >&2; exit 1 ;;
esac

loc=$(curl -fsSI https://github.com/anomalyco/blood/releases/latest | sed -n 's/^[Ll]ocation: .*\/tag\/v//p' | tr -d '\r')
tag=$loc
if [ -z "$tag" ]; then
    echo "could not resolve the latest Blood release" >&2
    exit 1
fi

tmp=$(mktemp -d "${TMPDIR:-/tmp}/blood-dl.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

archive="blood-$tag-$host.tar.gz"
base="https://github.com/anomalyco/blood/releases/download/v$tag"
curl -fsSL "$base/$archive" -o "$tmp/$archive"
curl -fsSL "$base/SHA256SUMS.txt" -o "$tmp/SHA256SUMS.txt"

cd "$tmp"
grep "  $archive\$" SHA256SUMS.txt > archive.sha256
if command -v sha256sum >/dev/null; then sha256sum -c archive.sha256;
else shasum -a 256 -c archive.sha256; fi

rm -rf "$dest"
mkdir -p "$dest"
tar -xzf "$tmp/$archive" -C "$dest"

test -x "$dest/blood"
test -s "$dest/std-store/sysroot.k2"

version=$("$dest/blood" --version 2>/dev/null | head -1)
echo "installed Blood $version ($archive)"
{
    echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $version archive_sha256=$(cut -d' ' -f1 archive.sha256)"
} >> "$(dirname "$dest")/blood-version.txt"
