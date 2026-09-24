#!/usr/bin/env bash
set -euo pipefail
LOG_DIR="${CURSOR_PROJECT_DIR:-.}/.cursor/hook-logs"
mkdir -p "$LOG_DIR"
# one JSON object per line
cat >> "$LOG_DIR/agent-flow.jsonl"
printf '\n' >> "$LOG_DIR/agent-flow.jsonl"
exit 0
