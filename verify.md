# Verify Puffin

Run these commands from the repo root. Each step uses the real toolchain. Do not substitute mocks, fixtures that skip HTTP, or canned transcripts.

Disposable data files and temp dirs only. Never write the user's live `puffin-data.json`.

## 1. Install

```bash
yarn install --frozen-lockfile
```

Yarn classic only. `yarn.lock` is lockfile v1. Do not run `npm install`.

## 2. Typecheck

```bash
yarn typecheck
```

This is `tsc -p ./ --noEmit`. There is no separate ESLint config; TypeScript strict compile is the typecheck.

## 3. Unit and functional tests

```bash
yarn test
```

Compiles `src/` to `out/`, runs `node src/test/runTests.js` (live local HTTP/WS/SSE against compiled senders, agent bridge, CLI send), then `yarn check:agents`.

## 4. Package the VSIX

```bash
yarn vsce package --out puffin-verify.vsix --allow-missing-repository --no-rewrite-relative-links
ls -l puffin-verify.vsix
rm -f puffin-verify.vsix
```

Do not commit `*.vsix`.

## 5. Real request in a VS Code Extension Host

`@vscode/test-electron` downloads VS Code, opens an Extension Development Host with this repo, starts a local HTTP server on `127.0.0.1`, loads a disposable `puffin-data.json`, and invokes the registered language-model tools:

```bash
yarn test:vscode
```

On a machine with no display:

```bash
xvfb-run -a yarn test:vscode
```

The suite must:

1. Activate `kienvo.puffin`.
2. See `puffin_getCapabilities`, `puffin_listRequests`, `puffin_getContext`, `puffin_runRequest`, and `puffin_getRunResult` on `vscode.lm.tools`.
3. Call `puffin_listRequests` and confirm the saved URL still has `{{base}}` / `{{userId}}` and that variable **values** are not returned.
4. Call `puffin_runRequest` with `env`, `variables`, and `headers` overrides so the live server receives `/users/42` with `X-Trace: verify-1` and `X-Tenant: acme`.
5. Assert HTTP 200, body `id` `user-42`, extract `extractedId=user-42`, then `puffin_getRunResult` for the same `runId`.
6. Confirm the data file still has the stored `userId` value and the unresolved URL (overrides are not saved).

A passing run prints `vscode suite: puffin_runRequest 200 user-42 extracts=user-42` and `vscode host: live server hits=1 url=/users/42`.

### Manual Extension Development Host

When a desktop VS Code is available:

1. `yarn compile`
2. Open this folder in VS Code and launch **Run Extension** (F5), or:
   `code --extensionDevelopmentPath="$PWD" /tmp/puffin-edh-workspace`
3. Point `puffin.dataFilePath` at a disposable JSON file whose request URL uses `{{base}}` for `http://127.0.0.1:<port>`.
4. Start a local server (`python3 -m http.server` is not enough if you need JSON echo; use a tiny Node `http.createServer` that echoes path and headers).
5. Send from the Puffin UI or from Copilot via `puffin_runRequest`. Check status, body, substituted URL, and that `{{variables}}` in the saved request did not change.

## 6. CLI live send

After `yarn compile`:

```bash
node scripts/verify-cli-send.js
```

That starts a local HTTP server, writes a disposable data file, and runs `node out/cli.js send Ping --data-file … --env local --var id=9 --var tenant=acme --json`. The server must see `/ping/9` and `X-Tenant: acme`. `--var` must not rewrite the stored environment values.

## 7. Agent invariant proofs

```bash
yarn prove:agents
```

Each past-mistake fixture must fail its check; the live repo must pass.

## One-shot

```bash
yarn verify
```

That runs install, typecheck, unit tests, VSIX package, Extension Host live request, CLI live send, and invariant proofs.

## What a headless cloud VM cannot do

| Step | Why it fails | Closest real substitute |
| --- | --- | --- |
| `yarn reinstall` / `code --install-extension puffin-dev.vsix --force` | The `code` CLI and a normal VS Code install are usually missing | `yarn test:vscode` (or `xvfb-run -a yarn test:vscode`) loads this tree in a downloaded VS Code Extension Host and sends a real request |
| Manual F5 UI, clicking Send, reading the response pane | No desktop VS Code window for the operator | Same `yarn test:vscode` path: real activation, real `vscode.lm.invokeTool`, real localhost HTTP |
| Marketplace install of `kienvo.puffin` | Not this checkout | Extension Development Host via `@vscode/test-electron` |

If `code` **is** on `PATH`, run `yarn reinstall` after changes that should show in a normal VS Code window. Reload Window is not enough: the operator build is the installed VSIX.

`yarn test` alone is not end-to-end for the editor: it never activates the extension. Pair it with `yarn test:vscode`.

## PR proof

Every PR runs this file and pastes the command transcript (and screenshots for UI work) into the PR description under `## Verify`. CI checks that the section exists; it does not replace running the commands.
