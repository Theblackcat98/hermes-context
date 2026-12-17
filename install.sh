#!/usr/bin/env bash
# Install the hermes-context plugin into a Hermes home.
#   ./install.sh [HERMES_HOME]
# Defaults to $HERMES_HOME or ~/.hermes.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HERMES_HOME="${1:-${HERMES_HOME:-$HOME/.hermes}}"
ID="hermes-context"

echo "Installing $ID into $HERMES_HOME"

mkdir -p "$HERMES_HOME/desktop-plugins/$ID"
cp "$REPO_DIR/desktop/plugin.js" "$HERMES_HOME/desktop-plugins/$ID/plugin.js"
echo "  desktop half -> $HERMES_HOME/desktop-plugins/$ID/plugin.js"

mkdir -p "$HERMES_HOME/plugins/$ID/dashboard"
cp "$REPO_DIR/backend/plugin.yaml" "$HERMES_HOME/plugins/$ID/plugin.yaml"
cp "$REPO_DIR/backend/dashboard/manifest.json" "$HERMES_HOME/plugins/$ID/dashboard/manifest.json"
cp "$REPO_DIR/backend/dashboard/plugin_api.py" "$HERMES_HOME/plugins/$ID/dashboard/plugin_api.py"
cp "$REPO_DIR/README.md" "$HERMES_HOME/plugins/$ID/README.md"
echo "  backend half -> $HERMES_HOME/plugins/$ID/"

if command -v hermes >/dev/null 2>&1; then
  hermes plugins enable "$ID" || echo "  (enable it manually: hermes plugins enable $ID)"
else
  echo "  hermes CLI not on PATH — add \"$ID\" to plugins.enabled in config.yaml and restart Hermes."
fi

echo "Done. Open the Webapp or Desktop app, then pick Context in the sidebar (or Cmd/Ctrl+K -> Open Context)."
