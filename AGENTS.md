# Agent guide — Puffin

VS Code REST-client extension (`kienvo.puffin`) plus Pro CLI. TypeScript in `src/`, compiled to `out/`. Yarn classic only (`yarn.lock` v1).

## Verify

Every PR runs [`verify.md`](verify.md) and pastes the proof (command transcript and/or screenshots) into the PR description under `## Verify`. Skill stub: `.cursor/skills/verify/SKILL.md`.

```bash
yarn install --frozen-lockfile
yarn typecheck
yarn test                 # compile + Node functional tests + agent invariants
yarn test:vscode          # @vscode/test-electron: live localhost request + LM tools
yarn vsce package         # VSIX
yarn prove:agents
yarn reinstall            # needs the `code` CLI; see verify.md for the headless substitute
yarn cli --help
```

`yarn test` is Node against `out/`. It does not activate the extension. End-to-end editor proof is `yarn test:vscode`. There is no Playwright/CDP webview harness. Use disposable `--data-file` / temp dirs; never mutate the user's live `puffin-data.json`.

Editing `src/` does not update a normal VS Code window until `yarn reinstall`. Reload Window is not enough. See `.cursor/rules/reinstall-vscode.mdc`.

Machine checks (`yarn check:agents`, CI job `test`) cover yarn lockfiles, brand leftovers, LM tool metadata, webview escapes, cURL tab layout, reinstall script presence, and the always-applied workflow rule.

## Agent catalog

Editor agents (GitHub Copilot agent mode and other VS Code language-model tools) call these `puffin_*` tools. They register on startup and when a tool is invoked, without opening a `.http` file.

1. `puffin_draftFromChanges` or `puffin_listRequests` finds the request for a changed route.
2. `puffin_runRequest` sends a saved request id or a staged draft id. `env`, `variables`, `pathParams`, and `headers` apply to that send only and are not saved. The send applies the request's auth, including auth inherited from a folder, the collection, or the environment: OAuth 2 client credentials (token fetch, cache, and refresh) and AWS SigV4. Authorization code with PKCE stays in the editor. Localhost can skip the Allow prompt (`puffin.agent.autoAllowLocalhost`, default true). Any other host asks first.
3. The result and `puffin_getRunResult` return status, timing, selected headers, a JSON body capped at 32KB, extracts, and assertions. Secrets are `<SECRET>`, including Authorization and auth secrets (client secret, AWS secret key, session token, and the access token or signature that was sent).
4. The agent queries its own database tool with ids from extracts or the body. Puffin does not query databases.

`puffin_getCapabilities` returns that workflow. `puffin send` on the CLI is free for localhost, 127.0.0.1, and ::1 and applies the same client-credentials and SigV4 auth. `puffin run` stays Pro.

## Cloud agent workflow

Standing run rules are `.cursor/rules/agent-workflow.mdc` (`alwaysApply: true`): run `verify.md` and paste proof, do not watch CI, apply user skills only when the prompt names them, merge `origin/main` (never rebase or force-push), open draft PRs, do not merge.
