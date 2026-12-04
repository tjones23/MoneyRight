#!/bin/bash
#
# MoneyRight — publish to the production server
#
# Double-click this file in Finder, or run it from a terminal:
#
#   ./publish.command            # push main, pull it on the server, rebuild (both)
#   ./publish.command pull       # push main and pull it on the server; no rebuild
#   ./publish.command rebuild    # rebuild what the server already has; no pull
#
# Pushes main to GitHub, then connects to the server with a key that can do
# exactly three things: pull main, run `./run-prod.command rebuild`, or both.
# That command is fixed on the server, in ~/.ssh/authorized_keys (one line):
#
#   command="export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH; cd /Library/MoneyRight/MoneyRight || exit 1; case \"$SSH_ORIGINAL_COMMAND\" in pull) git pull --ff-only ;; rebuild) ./run-prod.command rebuild ;; ''|both) git pull --ff-only && ./run-prod.command rebuild ;; *) echo \"Unknown publish action.\" >&2; exit 2 ;; esac",restrict ssh-ed25519 AAAA... moneyright-publish
#
# The only thing sent from here is the word pull, rebuild or both. The server
# matches it against that list and runs nothing else. The server deploys
# whatever is on GitHub's main, which is why this pushes first, and refuses to
# run with uncommitted work or when GitHub's main has commits this checkout
# doesn't. A rebuild alone needs none of that, since it sends no code.
#
# Where to publish lives outside git, in .publish.local beside this file:
#
#   PUBLISH_SERVER="user@server-host"            # required
#   PUBLISH_KEY="$HOME/.ssh/moneyright_publish"  # optional; this is the default
#
# Either can also come from the environment, which wins over .publish.local,
# so `PUBLISH_SERVER=other@host ./publish.command` publishes there just once.

set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")" || exit 1

env_server="${PUBLISH_SERVER:-}"
env_key="${PUBLISH_KEY:-}"

# shellcheck source=/dev/null
[ -f .publish.local ] && source .publish.local

SERVER="${env_server:-${PUBLISH_SERVER:-}}"
KEY="${env_key:-${PUBLISH_KEY:-$HOME/.ssh/moneyright_publish}}"

finish() {
  echo
  # Keep a double-clicked Terminal window open long enough to read.
  [ -t 0 ] && read -n1 -rsp "Press any key to close."
  echo
  exit "$1"
}

fail() { echo "✗ $*" >&2; finish 1; }

ACTION="$(printf '%s' "${1:-both}" | tr '[:upper:]' '[:lower:]')"
case "$ACTION" in
  both|pull|rebuild) ;;
  *) fail "Unknown action '$1'. Use: both (the default), pull or rebuild." ;;
esac

[ -n "$SERVER" ] ||
  fail "No server set. Create .publish.local here with PUBLISH_SERVER=\"user@server-host\"."
[ -f "$KEY" ] || fail "No key at $KEY."

if [ "$ACTION" != "rebuild" ]; then
  branch="$(git rev-parse --abbrev-ref HEAD)" || fail "Not a git checkout."
  [ "$branch" = "main" ] || fail "On '$branch', not main. Switch to main to publish."

  [ -z "$(git status --porcelain)" ] ||
    fail "Uncommitted changes. Commit or set them aside first — the server only gets what's pushed."

  echo "→ Checking GitHub…"
  git fetch --quiet origin main || fail "Couldn't reach GitHub."
  if ! git merge-base --is-ancestor origin/main HEAD; then
    fail "GitHub's main has commits this checkout doesn't. Pull first."
  fi

  if [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ]; then
    echo "  Already pushed."
  else
    echo "→ Pushing main…"
    git push origin main || fail "Push failed."
  fi
fi

case "$ACTION" in
  both)    echo "→ Publishing $(git rev-parse --short HEAD) on $SERVER and rebuilding…" ;;
  pull)    echo "→ Pulling $(git rev-parse --short HEAD) on $SERVER (no rebuild)…" ;;
  rebuild) echo "→ Rebuilding what $SERVER already has…" ;;
esac
echo
# The server checks the action against its own list and runs only that;
# output streams back.
ssh -T -i "$KEY" \
    -o IdentitiesOnly=yes \
    -o AddKeysToAgent=yes \
    -o UseKeychain=yes \
    -o ConnectTimeout=10 \
    -o ServerAliveInterval=30 \
    "$SERVER" "$ACTION"
status=$?

echo
if [ "$status" -eq 0 ]; then
  case "$ACTION" in
    both)    echo "✓ Published and rebuilt." ;;
    pull)    echo "✓ Pulled. The server keeps serving the old build until it's rebuilt." ;;
    rebuild) echo "✓ Rebuilt." ;;
  esac
else
  echo "✗ The server reported a problem (exit $status). See the output above."
fi
finish "$status"
