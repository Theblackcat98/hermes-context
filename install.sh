#!/usr/bin/env bash
# Install the plugins in this repo into a Hermes home.
#   ./install.sh [HERMES_HOME] [plugin ...]
# HERMES_HOME defaults to $HERMES_HOME or ~/.hermes; no plugin args installs all.
# Each plugin dir carries desktop/ (the Webapp page) and, when the backend is
# distributed from here, backend/ (plugin.yaml + FastAPI router) — whichever
# halves exist get installed.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HERMES_HOME="${1:-${HERMES_HOME:-$HOME/.hermes}}"
shift || true
WANT="${*:-hermes-context token-lens}"

for ID in $WANT; do
  SRC="$REPO_DIR/$ID"
  if [ ! -d "$SRC" ]; then
    echo "skip: no plugin dir '$ID' in this repo"
    continue
  fi
  echo "Installing $ID into $HERMES_HOME"

  if [ -f "$SRC/desktop/plugin.js" ]; then
    mkdir -p "$HERMES_HOME/desktop-plugins/$ID"
    cp "$SRC/desktop/plugin.js" "$HERMES_HOME/desktop-plugins/$ID/plugin.js"
    echo "  desktop half -> $HERMES_HOME/desktop-plugins/$ID/plugin.js"
  fi

  if [ -d "$SRC/backend" ]; then
    mkdir -p "$HERMES_HOME/plugins/$ID"
    cp -R "$SRC/backend/." "$HERMES_HOME/plugins/$ID/"
    if [ -f "$SRC/README.md" ]; then
      cp "$SRC/README.md" "$HERMES_HOME/plugins/$ID/README.md"
    fi
    echo "  backend half -> $HERMES_HOME/plugins/$ID/"
  else
    echo "  (no backend in this repo for $ID — install the recorder/backend separately)"
  fi

  if command -v hermes >/dev/null 2>&1; then
    hermes plugins enable "$ID" || echo "  (enable it manually: hermes plugins enable $ID)"
  else
    echo "  hermes CLI not on PATH — add \"$ID\" to plugins.enabled in config.yaml and restart Hermes."
  fi
done

echo "Done. Open the Webapp or Desktop app and pick the plugin in the sidebar (or Cmd/Ctrl+K)."
