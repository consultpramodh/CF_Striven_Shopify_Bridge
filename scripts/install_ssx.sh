#!/usr/bin/env bash
# Installs the Sync Engine (SSX) into the live "Shopify/Striven SYNC" Apps Script project.
#
# What it changes: adds the six sync_engine/*.gs files and inserts one guarded
# submenu line into the LIVE "02. Menu" file (live edits there are preserved).
# Every other live file is pushed back byte-for-byte unchanged.
#
# Safety:
#  1. Pulls the full live project and saves a private backup outside the repo.
#  2. Aborts (pushes nothing) if the live menu doesn't have the expected
#     single top-level bridge menu to attach the submenu to.
#  3. Reports any SSX file that already exists live with different content.
#  4. After push, pulls again and verifies every file hash (installed + untouched).
#
# Usage (from the repository root, after `clasp login`):
#   bash scripts/install_ssx.sh            # dry run: shows what would change, pushes nothing
#   bash scripts/install_ssx.sh --apply    # performs the install
set -euo pipefail

SCRIPT_ID="${SSX_SCRIPT_ID:-1MyiyvDaje6zAQgZcnPXLoDiGZoxSbs9Uq6eZC5VUIwnjIDsULgOuCAXa}"
APPLY=0; [ "${1:-}" = "--apply" ] && APPLY=1
REPO="$(cd "$(dirname "$0")/.." && pwd)"
CLASP="${CLASP:-clasp}"

sha() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
die() { echo "ABORT: $*" >&2; exit 1; }

command -v "$CLASP" >/dev/null || die "clasp not found. Install with: npm install -g @google/clasp"
[ -d "$REPO/sync_engine" ] || die "run from a checkout of the claude/quirky-davinci-cecqwt branch"

STAMP="$(date +%Y%m%d-%H%M%S)"
WORK="$(mktemp -d)"
BACKUP="$HOME/ssx-backups/shopify-striven-sync-$STAMP"
trap 'rm -rf "$WORK"' EXIT

pull_into() { # $1 = directory
  mkdir -p "$1"
  # No rootDir: clasp uses the folder holding .clasp.json (avoids Git Bash vs Windows path mix-ups).
  printf '{"scriptId":"%s"}' "$SCRIPT_ID" > "$1/.clasp.json"
  (cd "$1" && "$CLASP" pull >/dev/null) || die "clasp pull failed (are you logged in with an account that can edit the script?)"
}

echo "1/5 Pulling live project $SCRIPT_ID ..."
pull_into "$WORK/live"
count=$(ls "$WORK/live" | grep -cE '\.(gs|js)$' || true)
[ "$count" -ge 5 ] || die "only $count script files pulled; refusing to continue"
# clasp may save .js instead of .gs depending on settings; normalise the extension we compare with.
EXT=gs; ls "$WORK/live"/*.js >/dev/null 2>&1 && EXT=js
echo "    $count files pulled (.$EXT)"

echo "2/5 Saving private backup to $BACKUP"
mkdir -p "$BACKUP" && cp -R "$WORK/live/." "$BACKUP/" && rm -f "$BACKUP/.clasp.json"
chmod -R go-rwx "$BACKUP" 2>/dev/null || true

echo "3/5 Checking the live menu file ..."
MENU="$WORK/live/02. Menu.$EXT"
[ -f "$MENU" ] || die "live project has no '02. Menu' file"
command -v node >/dev/null || die "node is required (it is installed with clasp)"

echo "4/5 Preparing changes ..."
cp -R "$WORK/live" "$WORK/next"
# Fresh .clasp.json so clasp pushes from this prepared copy.
printf '{"scriptId":"%s"}' "$SCRIPT_ID" > "$WORK/next/.clasp.json"
changes=0
node "$REPO/scripts/patch_menu.cjs" "$MENU" "$WORK/next/02. Menu.$EXT" || die "could not patch the live menu safely; nothing was pushed"
for f in "$REPO"/sync_engine/*.gs; do
  name="$(basename "$f" .gs).$EXT"
  if [ -f "$WORK/live/$name" ] && [ "$(sha "$WORK/live/$name")" != "$(sha "$f")" ]; then
    echo "    $name exists live with different content (will be updated to this version)"
  fi
  [ -f "$WORK/live/$name" ] && [ "$(sha "$WORK/live/$name")" = "$(sha "$f")" ] || changes=$((changes+1))
  cp "$f" "$WORK/next/$name"
done
[ "$(sha "$WORK/live/02. Menu.$EXT")" = "$(sha "$WORK/next/02. Menu.$EXT")" ] || changes=$((changes+1))
( cd "$WORK/next" && find . -type f ! -name .clasp.json | sort ) > "$WORK/next.list"
echo "    files after install: $(grep -c . "$WORK/next.list"); files changed or added: $changes"
for f in "$REPO"/sync_engine/*.gs; do echo "      + $(basename "$f" .gs)"; done
echo "      ~ 02. Menu (adds one guarded submenu line)"

if [ "$APPLY" -ne 1 ]; then
  echo "DRY RUN complete. Nothing was pushed. Re-run with --apply to install."
  exit 0
fi
[ "$changes" -gt 0 ] || { echo "Already installed; nothing to push."; exit 0; }

echo "5/5 Pushing and verifying ..."
(cd "$WORK/next" && "$CLASP" push --force >/dev/null) || die "clasp push failed. Live project unchanged or partially changed: restore with 'cd $BACKUP && clasp push' after recreating .clasp.json."
pull_into "$WORK/verify"
fail=0
while read -r rel; do
  [ -f "$WORK/verify/$rel" ] || { echo "    MISSING after push: $rel"; fail=1; continue; }
  [ "$(sha "$WORK/next/$rel")" = "$(sha "$WORK/verify/$rel")" ] || { echo "    MISMATCH: $rel"; fail=1; }
done < "$WORK/next.list"
extra=$( (cd "$WORK/verify" && find . -type f ! -name .clasp.json | sort) | comm -13 "$WORK/next.list" - )
[ -z "$extra" ] || { echo "    Unexpected files live: $extra"; fail=1; }
if [ "$fail" -ne 0 ]; then
  die "read-back verification failed. Backup: $BACKUP"
fi
echo "INSTALLED and verified ($(grep -c . "$WORK/next.list") files). Backup kept at $BACKUP (do not commit it)."
echo "Next: reload the spreadsheet, then Shopify-Striven Bridge -> Sync Engine (SSX) -> Setup / Repair SSX Sheets."
