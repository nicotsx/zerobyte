#!/usr/bin/env bash
set -euo pipefail

case "$1" in
  x64) arch=amd64 ;;
  arm64) arch=arm64 ;;
  *) echo "Unsupported Linux Restic architecture: $1" >&2; exit 1 ;;
esac

repo=$(cd "$(dirname "$0")/../../.." && pwd)
version=$(sed -nE 's/^ARG RESTIC_VERSION="([0-9.]+)"$/\1/p' "$repo/Dockerfile.agent")
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]

asset=restic_"$version"_linux_"$arch".bz2
release=https://github.com/restic/restic/releases/download/v$version
download_dir=$(mktemp -d)
trap 'rm -rf -- "$download_dir"' EXIT

curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
  --connect-timeout 15 --max-time 120 --output "$download_dir/$asset" "$release/$asset"
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
  --connect-timeout 15 --max-time 60 --output "$download_dir/SHA256SUMS" "$release/SHA256SUMS"

expected=$(awk -v asset="$asset" '$2 == asset { print $1 }' "$download_dir/SHA256SUMS")
[[ "$expected" =~ ^[a-f0-9]{64}$ ]]
if command -v sha256sum >/dev/null; then
  actual=$(sha256sum "$download_dir/$asset")
else
  actual=$(shasum -a 256 "$download_dir/$asset")
fi
if [[ "${actual%% *}" != "$expected" ]]; then
  echo "Restic release checksum mismatch" >&2
  exit 1
fi

bzip2 -dc "$download_dir/$asset" > "$2"
printf '%s\n' "$version"
