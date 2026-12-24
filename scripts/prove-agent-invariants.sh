#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
checker=(node scripts/check-agent-invariants.js)
fail=0

run_fail() {
  local only="$1" fixture="$2" label="$3"
  echo ""
  echo "== proof (expect FAIL): $label =="
  if CHECK_ROOT="$fixture" CHECK_ONLY="$only" "${checker[@]}"; then
    echo "EXPECTED FAILURE but check passed: $label" >&2
    fail=1
  else
    echo "(failed as expected)"
  fi
}

run_fail thunder scripts/fixtures/agent-mistakes/thunder-pro-brand \
  "thunder-pro leftovers (d79a49d^ / operator prompt Sep 26)"
run_fail thunder scripts/fixtures/agent-mistakes/thunder-import-ux \
  "Thunder/Postman import UX (0b42e04^ / PR #5)"
run_fail curl scripts/fixtures/agent-mistakes/curl-above-tabs \
  "cURL above tab row (ffea627, fixed in c9ae173)"
run_fail lockfile scripts/fixtures/agent-mistakes/npm-lockfile \
  "package-lock.json with yarn (removed in PR #5/#6)"
run_fail lockfile scripts/fixtures/agent-mistakes/yarn-lockfile-v2 \
  "yarn.lock is not classic lockfile v1"
run_fail escapes scripts/fixtures/agent-mistakes/webview-nested-escapes \
  "nested template newline escapes in webview JS (c27436f^)"
run_fail reinstall scripts/fixtures/agent-mistakes/missing-reinstall \
  "yarn reinstall script and rule removed"
run_fail lm-tools scripts/fixtures/agent-mistakes/lm-tools-hidden \
  "LM tools hidden from Copilot (no puffin_runRequest, no canBeReferencedInPrompt)"
run_fail workflow scripts/fixtures/agent-mistakes/missing-agent-workflow \
  "cloud-agent workflow rule removed"

echo ""
echo "== proof (expect PASS): live repo =="
"${checker[@]}"

if [[ "$fail" -ne 0 ]]; then
  echo "One or more proofs did not fail as expected." >&2
  exit 1
fi
echo ""
echo "All proofs behaved as expected."
