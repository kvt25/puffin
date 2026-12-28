#!/usr/bin/env bash
# End-to-end verification for Puffin. Commands match verify.md.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

echo "== yarn install --frozen-lockfile =="
yarn install --frozen-lockfile

echo "== yarn typecheck =="
yarn typecheck

echo "== yarn test =="
yarn test

echo "== yarn vsce package =="
yarn vsce package --out puffin-verify.vsix --allow-missing-repository --no-rewrite-relative-links
ls -l puffin-verify.vsix
rm -f puffin-verify.vsix

echo "== Extension Host live request (yarn test:vscode) =="
if [[ -z "${DISPLAY:-}" ]] && command -v xvfb-run >/dev/null 2>&1; then
  xvfb-run -a yarn test:vscode
else
  yarn test:vscode
fi

echo "== CLI live send =="
node scripts/verify-cli-send.js

echo "== yarn prove:agents =="
yarn prove:agents

if command -v code >/dev/null 2>&1; then
  echo "== yarn reinstall (code CLI present) =="
  yarn reinstall
else
  echo "== yarn reinstall skipped: VS Code CLI (code) is not on PATH =="
  echo "Closest substitute already ran: yarn test:vscode against a real Extension Host."
fi

echo "verify.sh: ok"
