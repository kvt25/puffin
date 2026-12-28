# Puffin

A fast, local-first REST client for VS Code. Free for commercial use, unlimited requests, no account. Pro adds protocols, CLI/CI, Git-native sync, OpenAPI, and BYOK AI.

![Puffin](media/icon.png)

## Install

Install from the Extensions view: open Extensions (`Ctrl+Shift+X`, or `Cmd+Shift+X` on macOS), search for **Puffin**, and choose Install.

Once the extension is published, you can also install it from Quick Open (`Ctrl+P` / `Cmd+P`):

```
ext install kienvo.puffin
```

The extension id is `kienvo.puffin`. Look for the puffin icon in the Activity Bar.

## Screenshots

Product screenshots are not in this release yet. Capture the real VS Code UI and add PNGs under [`media/screenshots/`](media/screenshots/README.md), then link them here:

<!--
![Collections sidebar](media/screenshots/sidebar.png)
![Request editor](media/screenshots/request.png)
![Agent draft review](media/screenshots/agent-review.png)
-->

## Free vs Pro

**Free forever** (commercial use OK): everything below except the Pro list — unlimited collections, folders, requests, environments, secrets, all HTTP auth, scripts, runner, cURL import, Postman export, history, the agent draft tools, and `puffin send` when the resolved host is localhost, 127.0.0.1, or ::1.

**Solo Pro** ($59 lifetime launch, or $6/mo): 30-day trial included, then activate with a license key (`Puffin: Activate Pro License`).

- **WebSocket / SSE / gRPC** request types in the same editor (Protocol tab)
- **Git-native storage**: per-collection JSON files with clean diffs (`Puffin: Migrate to Git-Native Multi-File Storage`)
- **CLI + CI**: `puffin run` with JUnit, JSON, and HTML reports and exit codes. `puffin send` to any host other than localhost, 127.0.0.1, or ::1
- **Data-driven runs**: CSV/JSON rows in the runner and CLI
- **OpenAPI**: import 3.x documents, export collections as OpenAPI 3.0, and check live responses for contract drift
- **BYOK AI**: explain responses, generate `pm.test` assertions with your own key (OpenAI-compatible or Anthropic)

## Security

HTTP sends use axios with `maxRedirects: 10` when redirects are enabled. `src/sender.ts` does not remove `Authorization`, `Proxy-Authorization`, or `Cookie` before a redirect. Those headers are dropped by `follow-redirects` 1.16.1 or newer when the next hop is a less secure protocol or a different domain that is not a subdomain. Yarn `resolutions` keep that package, plus dev-only packages whose parents cannot reach a patched release (`@azure/msal-node`, `serialize-javascript`). Other advisory fixes are locked to the newest version the parent already allows. CI pins `actions/checkout` and `actions/setup-node` to full commit SHAs.

## Privacy

Collections, environments, history, and secrets stay on your machine. Secret variables use VS Code SecretStorage and are not written to the data file. Puffin does not send telemetry and does not require an account.

The only calls Puffin makes off the machine are license validation, when you activate Pro, AI requests you start with your own key, and HTTP requests you send (including `puffin_runRequest` after you allow a non-local host). Agent tools return capabilities, collection revisions, and redacted run results: status, timing, selected headers, a JSON body capped at 32KB, extracts, and assertions. Secret values are `<SECRET>`. They do not return environment secret values or history.

## Features

### Collections & organization
- Unlimited **collections**, nested **folders**, and requests
- Drag collections in the sidebar to reorder them
- Inline send (▶) on any request, open-in-editor, rename, duplicate, move between collections/folders
- Free: single human-readable `puffin-data.json` (workspace storage by default; point `puffin.dataFilePath` at a `.json` file to version it)
- Pro: point `puffin.dataFilePath` at a **folder** for Git-native layout (`manifest.json`, `environments.json`, `collections/{id}.json`; `history.json` and `run-history.json` are git-ignored)

### Request builder
- Protocols: HTTP (Free) · **WebSocket / SSE / gRPC (Pro)** — switcher next to the method dropdown
- Methods: GET / POST / PUT / PATCH / DELETE / HEAD / OPTIONS / TRACE
- **Query params** and **headers** as toggleable key-value rows (auto-extracted from the URL)
- **Body**: JSON · XML · Text · Form URL-encoded · Multipart form (text or file) · GraphQL · Binary file
- Resolved URL and header preview, with a count of undefined `{{variables}}` next to Send
- Auto `Content-Type` per body mode; pretty-printed JSON responses; raw/headers/timeline views
- **Pin snapshot** stores one known-good response on the request (status, selected headers, body) in `puffin-data.json`. The response **Diff** view lists added, removed, and changed JSON paths. Ignore volatile fields with one path per line (`$.timestamp`, `$.data[*].id`). `content-type` is compared unless you list other headers
- Response pane **below or to the right** of the request editor (`puffin.responseLayout`, or Bottom / Right in the request chrome)

### Environments
- Multiple environments with toggleable variables, `{{variable}}` substitution everywhere (URL, headers, body, params)
- Variable names are shared across environments; each environment stores its own values
- **Secret variables** stored in VS Code encrypted SecretStorage — never written to the data file
- Active environment switcher in the status bar; per-collection linked environments take precedence
- Dynamic variables: `{{$guid}}`, `{{$timestamp}}`, `{{$isoTimestamp}}`, `{{$randomInt}}`

### Auth (all built in)

The request **Auth** tab sets auth for that request. **Inherit from parent or environment** uses the nearest folder, then the collection, then the environment for the send (the collection's linked environment, otherwise the active one). Set that fallback on the environment's Inherited auth section.

- Basic · Bearer token
- **OAuth 2 client credentials** — token URL, client id, client secret, scope, and an optional audience. Send fetches a token, caches it, refreshes it about a minute before `expires_in`, and sets `Authorization: Bearer`. **Get New Access Token** fetches on demand
- **OAuth 2 authorization code (PKCE)** — auth URL, token URL, client id, optional client secret and scope. **Get New Access Token** opens the browser from VS Code and uses S256 PKCE. The redirect is loopback `http://127.0.0.1` (`puffin.oauth2CallbackPort`, default 53990) or the VS Code URI handler `vscode://kienvo.puffin/oauth2`. The refresh token stays in VS Code Secret Storage and is refreshed automatically. This grant is editor-only
- **OAuth 2 password** grant is on the same form
- **AWS SigV4** — access key id, secret access key, optional session token, region, and service. Each request is signed (`Authorization: AWS4-HMAC-SHA256`)
- **Hawk** (sha256/sha1) · **Digest** (MD5 / SHA, qop=auth) · **NTLM** (NTLMv2)

Client secrets, passwords, bearer tokens, refresh tokens, and AWS secret keys are `{{variables}}` from the environment (including existing secret variables) or VS Code Secret Storage. A value you type is moved to Secret Storage on save. `puffin-data.json` keeps `secret:<id>`, not the secret. Copy as code still replaces those values with `<SECRET>`.

`puffin run`, `puffin send`, and `puffin_runRequest` perform client credentials (including cache and refresh) and SigV4, including auth inherited from a folder, the collection, or the environment. They do not open a browser for authorization code. CLI secrets come from `{{variables}}` or `PUFFIN_SECRETS_FILE`. Agent and `puffin send --json` results replace Authorization and those auth secrets with `<SECRET>`.

### Scripts (Postman-compatible flavor)
- **Pre-request** and **Tests** tabs per request, sandboxed in a Node `vm` isolate (no `require`, no `process`, 3s timeout)
- `pm.environment.get/set/unset`, `pm.globals`, `pm.variables.replaceIn`
- `pm.test('name', () => { ... })` + chai-style `pm.expect(...)`: `.to.have.status(200)`, `.to.eql`, `.to.have.property`, `.not`, etc.
- Variables set in pre-request scripts flow into the request and are saved on the active or linked environment. `pm.environment.unset` removes the key. Secret-looking keys and existing secret keys are written to Secret Storage
- No-code **assertions** (expected status, JSON Pointer `exists` / `type` / `equals`) live next to test scripts and run on send, in the runner, and in `puffin run`
- No-code **extracts**: in Pretty JSON or response headers, click a value to copy it. A short "Copied" toast confirms it. Hover the value and use **{x}**, or right-click and choose Save as variable, to name it and pick Active environment or Collection. That writes the current value immediately. Active environment shows up in that environment's Variables editor (Puffin opens it). If none is active, Puffin activates the first environment, or creates one named Environment. A secret-looking name such as `token` is stored in Secret Storage and shows as a secret row. Collection writes the collection's variables. The JSON path or header name stays on the request and is refreshed on every send, folder run, and `puffin run`
- Test assertions show per-request pass/fail
- Pro: **✨ Gen tests** button generates assertions from the last response with your AI key

### Collection Runner
- Run a request, folder, or collection, with N iterations and inter-request delay
- Progress with cancellation; variables set by scripts, and values copied by extracts, persist across requests in a run and are saved to the environment or the collection
- HTML report: per-request status/time/size, assertion results, script logs, response bodies, **Flaky** / **Slow** badges, and **Re-run failed**. A data-driven run is an iteration table; click a row for that iteration's request and response. Re-run failed sends the failed rows again
- **Run history** (sends, folder runs, collection runs, and `puffin run`) keeps the last 50 results per request outside `puffin-data.json`. Each data-file row is one entry. The History tab draws a duration sparkline and pass/fail dots. A request is **Flaky** after two or more pass/fail flips in the last 10 runs, and **Slow** when the latest duration is above twice its recent median and above 200ms. Those badges show on the request in the collection tree, in the runner report, and on the History tab. `Puffin: Clear Run History` deletes that file. `puffin.runHistoryLimit` changes the cap (1–500)
- Pro: **data-driven runs** — a run asks for an iteration count and a delay, then a fixed count or a CSV (header row) or JSON file. Each row is one iteration. Its columns win over environment and collection variables for that iteration only and are not saved. Extracts and scripts still chain to later requests in the same iteration

### Agent drafts
Language-model tools in the editor can read Puffin capabilities and local context, list requests and variable names (never values, bodies, or history), stage a `puffin.draftBundle.v1` bundle, and open the draft review panel (`Puffin: Show Agent Draft Review`). `Puffin: Draft requests from changes` (and `puffin_draftFromChanges`) does the same from a git diff: it finds added or changed Spring, Express, and FastAPI routes, matches them to saved requests, and stages drafts. Leave the git ref empty to diff the working tree against HEAD, or pass two dots (`main..feature`). Deleted routes are reported and not staged. It does not call an AI provider. Staging does not save the collection or send the request. You edit the draft, including its checks, then choose Apply and Run. Apply saves those checks as assertions on the request. The agent can then read review status and a redacted run result.

### Copilot and other editor agents
The tools register without opening a `.http` file. `puffin_getCapabilities` tells the agent to do this:

1. Find the request with `puffin_draftFromChanges` (git diff or ref range) or `puffin_listRequests`.
2. Send it with `puffin_runRequest`. Pass the saved request id or the staged draft id, plus `env`, `variables`, `pathParams`, and `headers` for this call only. Puffin does not save those overrides. The send applies the request's auth, including inherited OAuth 2 client credentials (token fetch) and AWS SigV4. Authorization code with PKCE stays in the editor. Localhost, 127.0.0.1, and ::1 send without an extra confirmation when `puffin.agent.autoAllowLocalhost` is true (the default), and only when every host that send can contact is one of those. That includes substituted OAuth token and refresh URLs. Any other host asks you to allow the send. Draft bundles cannot attach filesystem paths.
3. Read status, timing, selected headers, the JSON body (capped at 32KB, `truncated` when the rest was cut), extracts, and assertions. Secrets are `<SECRET>`, including Authorization and auth secrets. `puffin_getRunResult` returns the same shape.
4. Query the database with the agent's own database tool, using ids from `extracts` or the JSON body. Puffin does not connect to a database.

Copy this into `.github/copilot-instructions.md`:

```markdown
## Puffin

When an API route changes, use Puffin's tools. Do not shell out to the Puffin CLI unless those tools are unavailable.

1. Find the request with #puffinDraftFromChanges (git diff or ref range) or #puffinListRequests.
2. Send it with #puffinRunRequest. Pass the saved request id or the staged draft id. Pass env, variables, pathParams, and headers for this call only. Puffin does not save them. Puffin applies request auth (OAuth 2 client credentials and AWS SigV4). Authorization code stays in the editor. Localhost may send immediately; other hosts ask the user to allow the send.
3. Read status, timing, headers, body (capped, with truncated), extracts, and assertions. Secret values, including Authorization, are <SECRET>.
4. Query the database with your own database tool, using ids from extracts or the JSON body. Do not expect Puffin to query a database.
```

### CLI

`puffin send` runs one saved request. It is free when the resolved URL host is localhost, 127.0.0.1, or ::1. It does not follow redirects. `--env` and `--var` apply to that send only and are not saved. It applies inherited auth: OAuth 2 client credentials (token fetch, cache, and refresh) and AWS SigV4. `--json` prints the masked result, with Authorization and auth secrets as `<SECRET>`. Any other host needs a Pro license. Authorization code with PKCE stays in the editor.

```bash
puffin send "Get user" --env local --var id=42 --var tenant=acme --json
```

`puffin run` and its flags (`--data`, `--junit`, `--contract`, and the rest) stay Pro.

### CLI / CI (Pro)

```bash
# Local
yarn cli run --collection "My API" --env staging --junit report.xml \
  --license-key "$PUFFIN_LICENSE"

# Data-driven run. --report-flaky prints after the iteration summary and does not change the exit code.
puffin run --collection "My API" --data rows.csv --data-file ./puffin-data.json \
  --run-history ./run-history.json --report-flaky \
  --junit junit.xml --json report.json

# Git-native multi-file storage. Run history is written to run-history.json (git-ignored).
puffin run --collection "My API" --data-dir ./puffin-data \
  --junit junit.xml --json report.json --html-report out/puffin-report.html --report-flaky

# Snapshot diff. --snapshot exits 1 on drift. --update-snapshots re-pins.
puffin run --collection "My API" --snapshot --junit junit.xml
puffin run --collection "My API" --update-snapshots
```

`--report-flaky` prints flaky and slow requests after the summary, including after a `--data` run. It does not change the exit code. Each data row is recorded as its own result. Pass `--run-history <file>` (or `PUFFIN_RUN_HISTORY`) when you are not using `--data-dir`. Single-file runs do not record history unless that path is set, so `puffin-data.json` stays free of results, bodies, and secrets. Row values are not written into run history.

`--html-report out/puffin-report.html` writes one self-contained HTML file (inline CSS and script, no external assets). The summary counts passed, failed, and skipped requests, plus duration. Each request is listed, and a `--data` iteration is named `Request [iter N]`. Failures include the assertion message and a request/response excerpt. Secret values are replaced with `<SECRET>`, the same placeholder as copy as code, including auth secrets and Authorization headers (`Bearer`, `Basic`, and `AWS4-HMAC-SHA256`). Flaky and slow requests are included when run history was recorded (the same rows as `--report-flaky`). OpenAPI drift is included when `--contract` is used. Snapshot drift is included when `--snapshot` is used: each compared request is listed as matched or drifted, with the changed status, header, or JSON path. Skipped stays 0: every request the runner executed is passed or failed. The file does not change the exit code. JUnit and JSON reports are unchanged.

GitHub Actions: [examples/github-actions.yml](examples/github-actions.yml) runs the collection and uploads that HTML file with `actions/upload-artifact`. `if: always()` keeps the artifact when the run fails.

```yaml
- run: puffin run --collection "My API" --env staging --junit junit.xml --html-report out/puffin-report.html
  env:
    PUFFIN_LICENSE: ${{ secrets.PUFFIN_LICENSE }}
    PUFFIN_WORKER_URL: ${{ secrets.PUFFIN_WORKER_URL }}
- uses: actions/upload-artifact@v4
  if: always()
  with:
    name: puffin-report
    path: out/puffin-report.html
```

Exit code is 1 when any assertion fails, any request errors, any `--data` iteration fails, `--contract` finds drift, or `--snapshot` finds drift. `--snapshot` compares each response with the snapshot pinned on that request. Drift in status, a selected header, or a JSON path is a failed test in the summary, in the JUnit report, and in the HTML report. Requests with no snapshot are skipped; if none of the requests in the run have one, the exit code is 1. `--update-snapshots` re-pins from this run and does not fail on drift. One snapshot is stored per request. With `--data`, every row is compared with that snapshot, and `--update-snapshots` keeps the last row. Ignore paths are the ones saved on the request.

`--data rows.csv` (or `.json`) runs once per row and prints a pass/fail line per iteration. JUnit has one testcase per request per iteration, named with the iteration index (`Request [iter 2]`). `--folder <name|id>` runs one folder. `--contract [openapi.yaml]` checks each response against that OpenAPI 3 document (or the spec linked on the collection, when the file is omitted) and records findings in the JUnit report and the HTML report. Row values are not written to the environment. `--insecure`, `--ca`, `--cert`, and `--key` control TLS (key passphrase: `PUFFIN_CERT_PASSPHRASE`). Secrets for CLI come from `PUFFIN_SECRETS_FILE` (JSON map of SecretStorage ref id → value) or from `{{variables}}`. Script writes update that file when a secret key changes. Client-credentials tokens are cached per data file and refreshed before they expire. AWS SigV4 signs each request. Authorization code with PKCE stays in the editor.

### Import / export
- **Import cURL**: paste any cURL command (clipboard prefill, or right-click selection in any editor). `-F` becomes multipart, including file fields. `-k` / `--insecure` skips TLS verification for that request
- **.http / .rest**: export a collection or folder, import a file into a collection, and use the **Send in Puffin** CodeLens above each request. `{{vars}}` stay unresolved in the file
- **Import OpenAPI 3 (Pro)**: JSON or YAML documents → folders by tag, example bodies from schemas
- **Contract check (Pro)**: **Link OpenAPI Spec for Contract Check** on the collection. After send, and in folder or collection runs, Puffin maps the request by method and path template and lists drift in the response panel: a field added or removed, a type change, a missing required field, an unexpected status, or a content-type mismatch. No drift shows a green "matches spec" badge
- **Export** collections as Postman v2.1 JSON or **OpenAPI 3.0 (Pro)**
- **Copy as code** (cURL, Java 11 HttpClient, Java OkHttp, Python requests, JavaScript fetch, Node axios, Go net/http) from the Code control on the Query/Headers row, or **Puffin: Copy Request as Code**. A `{{ }}` checkbox leaves `{{variables}}` unreplaced. SecretStorage values, Authorization tokens, OAuth2 access tokens, and AWS signing material are replaced with `<SECRET>` (a named secret variable is `<SECRET:name>`) unless Secrets is checked. `puffin_getRequestCode` returns one of those snippets and never includes secret values. **Generate client code** opens the same snippet.

### History
- Every send recorded (last 500): method, URL, status, time — click to reopen, ▶ to send again
- Run history is separate from that activity list. It is the per-request ring used for Flaky and Slow, and it never stores response bodies or secret values

### Extras
- **Inherited auth, headers, and variables** on a collection or folder (Edit Inheritance). Nearest parent wins; the request and the active environment win over that
- **Saved examples**: pin a response on the request and diff it with the latest one. OpenAPI export includes those examples
- Cookie jar persisted per host (toggle with `puffin.rememberCookies`)
- TLS verification (`puffin.strictSSL`), a per-host allowlist (`puffin.insecureHosts`), an optional CA file, and an optional client certificate and key. The key passphrase is stored with **Set Client Certificate Passphrase**
- HTTP/SOCKS proxy support via `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`
- Configurable timeout, redirects on/off
- Request window layout: response below or to the right (`puffin.responseLayout`)
- Keybindings: `Ctrl+Shift+R` (`Cmd+Shift+R` on macOS) new request, `Ctrl+Alt+T` (`Cmd+Alt+T` on macOS) focus the Puffin sidebar. Send from the request editor or the sidebar play button.

## Selling Pro (license server setup)

Pro keys are validated through a small Cloudflare Worker that proxies LemonSqueezy, so the API key never ships in the client. See [worker/README.md](worker/README.md):

```bash
cd worker && npx wrangler login
npx wrangler secret put LS_API_KEY
npx wrangler deploy
```

Then set `puffin.licenseWorkerUrl` to the worker URL. Local dev without LemonSqueezy: leave it empty and activate with a `PF-TEST-*` key (offline, 7-day grace on cached Pro).

The worker is deployed on its own. It is not included in the extension package.

## Development

End-to-end verification is [`verify.md`](verify.md): frozen yarn install, typecheck, unit tests, VSIX package, a real VS Code Extension Host request against localhost (including agent LM tools), and a live `puffin send`. Every PR runs that file and pastes the transcript into the PR description.

```bash
yarn install --frozen-lockfile
yarn typecheck        # tsc --noEmit
yarn test             # functional tests, including live HTTP/WS/SSE smoke tests
yarn test:vscode      # Extension Host: live localhost request + puffin_* LM tools
yarn watch
yarn package          # produces puffin-1.0.0.vsix
code --install-extension puffin-1.0.0.vsix --force
yarn verify           # full verify.md sequence
```

`yarn reinstall` compiles, packages, and force-installs the VSIX into a local VS Code. Editing `src/` does nothing in a normal window until that install; Reload Window is not enough. On a headless machine without the `code` CLI, use `yarn test:vscode` as described in `verify.md`.

CI skips the README and Verify-proof checks when the pull request author is `dependabot[bot]`, including after a human updates that branch. Functional tests write optional transcripts to `PUFFIN_ARTIFACTS_DIR` when it is set, otherwise to `/opt/cursor/artifacts` when that directory exists and is writable, otherwise to `$TMPDIR/puffin-artifacts`. `yarn test:vscode` downloads VS Code through `@vscode/test-electron` and, on macOS, launches the app-bundle executable (`Code` on current builds).

## Notes

- NTLM requires MD4; on Node ≥ 17 the legacy OpenSSL provider must be available (`NODE_OPTIONS=--openssl-legacy-provider`) if your build doesn't expose it.
