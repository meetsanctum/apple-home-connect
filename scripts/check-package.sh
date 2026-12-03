#!/usr/bin/env bash
# Packs the library as npm would publish it, into the folder given, and checks the archive: only
# the built library and its notes, no tests, and it installs and imports on its own. Run after
# `pnpm build`.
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

# Install outside the repository, so a missing dependency can't resolve from its node_modules.
install_dir="$(mktemp -d "${TMPDIR:-/tmp}/apple-home-connect-install.XXXXXX")"
trap 'rm -rf "$install_dir"' EXIT
cd "$install_dir"
npm init --yes >/dev/null
npm install --ignore-scripts --no-audit --no-fund "$tarball"
node --input-type=module -e '
  const library = await import("@meetsanctum/apple-home-connect");
  const names = ["pairAirPlay", "pairCompanion", "connectCompanion", "connectPlayer", "createRecording", "scrub", "AppleHomeError", "PairingLost"];
  const missing = names.filter(name => typeof library[name] !== "function");
  if (missing.length > 0) {
    console.error(`::error::The installed package doesn'"'"'t export ${missing.join(", ")}`);
    process.exit(1);
  }
'
echo "The package checks out: $(wc -l <<<"$files" | tr -d ' ') files"
