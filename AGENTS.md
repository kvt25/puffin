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
| Language-model tools stay visible to editor agents. Every `languageModelTools` entry has `canBeReferencedInPrompt: true`, a `userDescription`, an `icon`, and a `modelDescription`. `puffin_runRequest` is contributed and registered, and `prepareInvocation` returns `confirmationMessages`. `activationEvents` includes `onStartupFinished` and `onLanguageModelTool:<name>` so tools register without opening a `.http` file | `yarn check:agents` (`lm-tools.js`) | Lint/CI | Visibility is package.json metadata plus a registration string; a generated contribution schema would be a larger change than the lint |
| Cloud-agent run workflow: do not watch CI, apply user skills only when the prompt names them, update `README.md` on feature PRs, put proof in the PR body, yarn plus tests before push, merge `origin/main`, draft PRs and do not merge | `.cursor/rules/agent-workflow.mdc` (`alwaysApply: true`) + `workflow.js` keeps that rule and the AGENTS.md pointer | Docs + script presence | Cannot lint whether an agent watches CI or merges a PR; the check only keeps the always-applied rule from being deleted |

## Agent catalog

Editor agents (GitHub Copilot agent mode and other VS Code language-model tools) call these `puffin_*` tools. They register on startup and when a tool is invoked, without opening a `.http` file.

1. `puffin_draftFromChanges` or `puffin_listRequests` finds the request for a changed route.
2. `puffin_runRequest` sends a saved request id or a staged draft id. `env`, `variables`, `pathParams`, and `headers` apply to that send only and are not saved. The send applies the request's auth, including auth inherited from a folder, the collection, or the environment: OAuth 2 client credentials (token fetch, cache, and refresh) and AWS SigV4. Authorization code with PKCE stays in the editor. Localhost can skip the Allow prompt (`puffin.agent.autoAllowLocalhost`, default true). Any other host asks first.
3. The result and `puffin_getRunResult` return status, timing, selected headers, a JSON body capped at 32KB, extracts, and assertions. Secrets are `<SECRET>`, including Authorization and auth secrets (client secret, AWS secret key, session token, and the access token or signature that was sent).
4. The agent queries its own database tool with ids from extracts or the body. Puffin does not query databases.

`puffin_getCapabilities` returns that workflow. `puffin send` on the CLI is free for localhost, 127.0.0.1, and ::1 and applies the same client-credentials and SigV4 auth. `puffin run` stays Pro.

## Git

Prefer small commits on a branch. Do **not** force-push or push unless the user asks. Do not commit `*.vsix` or `package-lock.json`.

## Cloud agent workflow

Standing run rules are `.cursor/rules/agent-workflow.mdc` (`alwaysApply: true`): do not subscribe to or watch CI, apply user skills only when the task prompt names them, update `README.md` on feature PRs, include proof in the PR body, use yarn and merge `origin/main`, and open draft PRs without merging.

## Verify skill

For feature proof, use `.cursor/skills/verify-puffin/` (`yarn test`, disposable CLI, doctor).
