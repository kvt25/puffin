# Changelog

## Unreleased

- Verify: `verify.md` is the standing end-to-end checklist (install, typecheck, tests, VSIX, Extension Host live request and LM tools, CLI send). `yarn test:vscode` launches `@vscode/test-electron`. CI keeps the `test` job and adds typecheck, VSIX package, Extension Host, README-on-feature-PR, and PR Verify-proof checks
- Agent send: every language-model tool is visible to Copilot (`canBeReferencedInPrompt`, an icon, and descriptions) and the extension activates on startup and on `onLanguageModelTool` so the tools register without opening a `.http` file. `puffin_runRequest` sends a saved request or a staged draft with env, variable, path-param, and header overrides that are not saved. Localhost, 127.0.0.1, and ::1 skip the Allow prompt when `puffin.agent.autoAllowLocalhost` is true (the default). Any other host asks first. The result includes status, timing, selected headers, a JSON body capped at 32KB, extracts, and assertions. Secrets are `<SECRET>`. `puffin_getCapabilities` describes that workflow. `puffin send <request> [--env X] [--var k=v ...] [--json]` is free when the resolved host is localhost, 127.0.0.1, or ::1. Any other host, and `puffin run`, still require Pro. Both `puffin_runRequest` and `puffin send` apply inherited auth: OAuth 2 client credentials (token fetch, cache, refresh) and AWS SigV4. Authorization and those auth secrets are `<SECRET>`. Authorization code with PKCE stays in the editor
- Auth tab: OAuth 2 client credentials (token URL, client id and secret, scope, audience, cached token, refresh before expiry, Bearer header), authorization code with PKCE (browser via VS Code, loopback or URI handler, refresh token in Secret Storage), and AWS SigV4. Request auth inherits from the nearest folder, then the collection, then the environment. Secrets stay in environment variables or Secret Storage, not in `puffin-data.json`. Copy as code and `puffin run --html-report` redact them, including Authorization headers, as `<SECRET>`. `puffin run`, `puffin send`, and `puffin_runRequest` support client credentials and SigV4; authorization code is editor-only
- `puffin run --html-report` writes one self-contained HTML file: pass/fail/skip counts, duration, per-request results including `[iter N]`, failure excerpts with `<SECRET>` redaction (auth secrets and Authorization headers included), flaky and slow rows when run history is recorded, OpenAPI drift when `--contract` is used, and snapshot drift when `--snapshot` is used. JUnit output is unchanged. `examples/github-actions.yml` uploads the file with `actions/upload-artifact`
- Response snapshots: **Pin snapshot** stores a known-good response on the request. The response **Diff** view lists added, removed, and changed JSON paths, plus status and selected headers. Ignore volatile fields per request (`$.timestamp`, `$.data[*].id`). `puffin run --snapshot` exits 1 on drift and writes the findings into the JUnit report. `--update-snapshots` re-pins from that run. With `--data`, every row is compared with the one snapshot on the request, and update keeps the last row
- Copy a request as code: cURL, Java 11 HttpClient, Java OkHttp, Python requests, JavaScript fetch, Node axios, and Go net/http. The Code control stays on the Query/Headers row. SecretStorage values, Authorization tokens, and OAuth2 access tokens are replaced with `<SECRET>` unless you include them. `puffin_getRequestCode` returns the same snippet and never includes real secrets
- Run history keeps the last 50 results per request (setting `puffin.runHistoryLimit`) outside `puffin-data.json`: time, status, duration, pass/fail, failed assertion names, and the OpenAPI contract-drift count. Each data-file row and each plain iteration is one history entry. The request History tab shows a duration sparkline and pass/fail dots. Flaky means at least two pass/fail flips in the last 10 runs. Slow means the latest duration is above twice the recent median and above 200ms. Badges show in the collection tree and the runner report, including the data-driven iteration table. `Puffin: Clear Run History` deletes the file. `puffin run` records history with `--run-history`, `PUFFIN_RUN_HISTORY`, or `run-history.json` under `--data-dir` (git-ignored). `--report-flaky` prints those requests and does not change the exit code. It works with `--data`
- Data-driven runs: `puffin run --data rows.csv` (or a JSON array) runs a request, folder, or collection once per row. Columns override environment and collection variables for that iteration only and are not saved. The CLI summary lists pass/fail per iteration, and JUnit emits one testcase per request per iteration. The runner report is an iteration table; click a row for that iteration's request and response
- Draft requests from changes: the command `Puffin: Draft requests from changes` and the `puffin_draftFromChanges` tool read a git diff, detect added or changed Spring, Express, and FastAPI routes, and stage matching request drafts in the agent review panel. Nothing is written to a collection until you Apply
- Contract drift: link an OpenAPI spec to a collection (Pro) and, after send, the response panel lists fields added, removed, type changes, missing required fields, unexpected status codes, and content-type mismatches. A matching response shows a green "matches spec" badge. Folder and collection runs use the linked spec. `puffin run --contract [file]` fails the run on drift and writes the findings into the JUnit report. Run history stores only the finding count
- Response chaining: in the Pretty JSON view or response headers, click a value to copy it ("Copied" toast). Hover **{x}** or right-click and choose Save as variable to store the JSON path or header name on the request. The current value is written immediately and shows in the Variables editor under the scope you picked. With no active environment, the first environment is activated, or one named Environment is created. Secret-looking names go to Secret Storage and show as secret rows. The value is refreshed on every send, folder run, and `puffin run`. New environment keys are added to every environment
- OAuth 2 sends `Authorization: Bearer` from a token cached in Secret Storage for that request, and refreshes it with `refreshTokenUrl` when the access token expires
- `pm.environment.set` writes are saved on the active or linked environment. Secret keys stay in Secret Storage. `pm.environment.unset` removes the key
- Agent context and `puffin_listRequests` list request ids, names, methods, folder paths, unresolved URL templates, header names, and environment variable names with a secret flag. Values, bodies, and history stay out
- The request editor previews resolved URLs and headers and shows how many `{{variables}}` are still undefined. The environment label tracks the active environment
- TLS: `puffin.strictSSL`, `puffin.insecureHosts`, an optional CA file, and optional client certificate plus key. The key passphrase is stored in Secret Storage. cURL `-k` / `--insecure` is imported
- Run a folder from the sidebar, re-run only the failed requests from the report, and pass `--folder` to `puffin run`
- Agent checks are saved as no-code `assertions` and run on send, in the collection runner, and in `puffin run`. The review panel edits those checks
- Multipart form bodies, including file fields, through the editor, sender, cURL, code generation, and Postman export
- Collections and folders can define auth, headers, and variables. A request set to Inherit from parent uses the nearest ancestor
- Pin a response as a named example and diff it with the latest response. OpenAPI export includes those examples
- Export and import `.http` / `.rest` files with `{{vars}}` preserved. A Send in Puffin CodeLens opens the result in the request panel

## 1.0.0

First Marketplace release of Puffin, a local-first REST client for VS Code.

### Free

- Unlimited collections, folders, requests, environments, and history
- HTTP methods, auth (Basic, Bearer, OAuth 2, Hawk, Digest, NTLM), pre-request scripts, tests, and the collection runner
- cURL import, copy as cURL, client code generation, and Postman v2.1 export
- Single-file storage. The default file is `puffin-data.json` (workspace storage, or a path you set)
- Shared environment variable names. Each environment keeps its own values; secrets stay in VS Code SecretStorage
- Agent language-model tools that stage a draft bundle and open a review panel. You apply and run the draft yourself

### Pro

- WebSocket, SSE, and gRPC in the same editor
- Git-native multi-file storage
- CLI and CI runs with JUnit and JSON reports
- Data-driven collection runs from CSV or JSON
- OpenAPI 3 import and export
- BYOK AI to explain a response or generate tests

### Also in 1.0.0

- Separate request and response panes, an actions strip, and a raw request log
- cURL action on the request tab row
- Thunder Client import and Postman import removed from the product
