#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

yarn compile
yarn vsce package --out puffin-dev.vsix --allow-missing-repository --no-rewrite-relative-links

find_code() {
  if [[ -n "${CODE_CLI:-}" ]]; then
    printf '%s\n' "$CODE_CLI"
    return
  fi
  if command -v code >/dev/null 2>&1; then
    command -v code
    return
  fi
  local app="/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
  if [[ -x "$app" ]]; then
    printf '%s\n' "$app"
    return
  fi
  echo "VS Code CLI not found. In VS Code run 'Shell Command: Install '\''code'\'' command in PATH', or set CODE_CLI." >&2
  exit 1
}

bin="$(find_code)"
"$bin" --install-extension "$root/puffin-dev.vsix" --force
echo "Reinstalled Puffin into VS Code ($bin)"
