# Agent guide — Puffin

VS Code REST-client extension (`kienvo.puffin`) plus Pro CLI. TypeScript in `src/`, compiled to `out/`. Package manager is **yarn only**.

## Build and verify

```bash
yarn install
yarn compile          # tsc → out/
yarn test             # compile + functional tests + agent invariants
yarn check:agents     # invariants only (same checks as CI)
yarn prove:agents     # prove each check fails on a past-mistake fixture
yarn reinstall        # package puffin-dev.vsix and force-install into VS Code
yarn cli --help
```

Editing `src/` does **not** update a normal VS Code window until `yarn reinstall`. **Reload Window is not enough.** See `.cursor/rules/reinstall-vscode.mdc`.

Automated proof is `yarn test` (Node against `out/`). There is no Playwright/CDP webview harness — do not invent one. Prefer disposable `--data-file` / test tmp dirs; never mutate the user's live `puffin-data.json`.

## Rule table

When the operator corrects a repeated mistake, fix it at the highest level that works and add a row here. Drop a row once the mistake cannot happen. If a row already exists and nothing enforces it, that correction is a repeat — fix enforcement in the same change.

| Rule | Enforced by | Level | Why not higher |
| --- | --- | --- | --- |
| Do not leave `thunder-pro`, `Thunder Pro`, or `kienvo/thunder` product paths after rebrand. Allowed to name the ban: `CHANGELOG.md`, `AGENTS.md`, `scripts/agent-invariants/thunder.js`, `scripts/prove-agent-invariants.sh`. | `yarn check:agents` (`scripts/agent-invariants/thunder.js`) | Lint/CI | Brand strings are scattered docs/URLs; no single owner module to hide |
| Do not restore Thunder Client or Postman **import** commands/menus/`src/thunder-client-import.ts` | same (`thunder.js`); Postman **export** `exportToPostmanV21` stays | Lint/CI | Import code was deleted (#5); preventing re-add is a contribute-list check |
| Keep `#curlBtn` inside `.req-tools` next to `.tabs` (Query/Headers row) | `yarn check:agents` (`curl-tab-row.js`) | Lint/CI | Layout is HTML-in-TS; extracting a layout component would be larger than the bug |
| Use **yarn** only. Do not keep a `package-lock.json` next to `yarn.lock`. | `yarn check:agents` (`yarn-lockfile.js`). `.gitignore` ignores `package-lock.json` except `scripts/fixtures/**/package-lock.json`. | Lint/CI | Cannot stop `npm install` locally; fail the PR instead |
| In webview scripts embedded in TS templates, write `.split('\\n')` / `.join('\\n')` not `'\n'` | `yarn check:agents` (`webview-escapes.js`) | Lint/CI | Ideal fix is extracting client JS out of templates (architecture); not done yet to keep the change small |
| After code changes that should show in VS Code, run `yarn reinstall` — do not tell the user to Reload Window | `.cursor/rules/reinstall-vscode.mdc` (alwaysApply) + `reinstall.js` keeps script/rule present | Docs + script presence | Cannot lint agent speech; switching to Extension Development Host would change how the operator runs the extension |

## Git

Prefer small commits on a branch. Do **not** force-push or push unless the user asks. Do not commit `*.vsix` or `package-lock.json`.

## Verify skill

For feature proof, use `.cursor/skills/verify-puffin/` (`yarn test`, disposable CLI, doctor).
