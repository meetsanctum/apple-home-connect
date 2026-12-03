#!/usr/bin/env bash
# Pack the built library into the given folder and inspect the archive. Run after `pnpm build`.
set -euo pipefail

mkdir -p "$1"
destination="$(cd "$1" && pwd)"
version="$(node -p 'require("./package.json").version')"

pnpm pack --pack-destination "$destination"
tarball="$destination/package.tgz"
mv "$destination/meetsanctum-apple-home-connect-$version.tgz" "$tarball"

files="$(tar -tzf "$tarball" | LC_ALL=C sort)"
for required in package/package.json package/LICENSE package/README.md package/CHANGELOG.md \
  package/dist/index.js package/dist/index.d.ts; do
  if ! grep -qx "$required" <<<"$files"; then
    echo "::error::The package lacks $required"
    exit 1
  fi
done
unexpected="$(grep -vE '^package/(package\.json|LICENSE|README\.md|CHANGELOG\.md|dist/.+\.(js|d\.ts))$' <<<"$files" || true)"
if [ -n "$unexpected" ]; then
  echo "::error::The package holds files it shouldn't: $unexpected"
  exit 1
fi
if grep -q '__tests__' <<<"$files"; then
  echo "::error::The package holds tests"
  exit 1
fi
echo "The archive checks out: $(wc -l <<<"$files" | tr -d ' ') files"
