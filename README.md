# Thunder Pro

A fast, local-first REST client for VS Code — a Thunder Client alternative. Free for commercial use, unlimited requests, no account. Pro adds protocols, CLI/CI, Git-native sync, OpenAPI, and BYOK AI.

![Thunder Pro](media/icon.png)

## Install

```bash
cd ~/personal/thunder-pro
yarn install
yarn compile
npx vsce package          # produces thunder-pro-1.0.0.vsix
code --install-extension thunder-pro-1.0.0.vsix
```

Reload VS Code and look for the ⚡ icon in the Activity Bar.

## Free vs Pro

**Free forever** (commercial use OK): everything below except the Pro list — unlimited collections, folders, requests, environments, secrets, all HTTP auth, scripts, runner, Postman/cURL import/export, history.

**Solo Pro** ($59 lifetime launch, or $6/mo): 30-day trial included, then activate with a license key (`Thunder Pro: Activate Pro License`).

- **WebSocket / SSE / gRPC** request types in the same editor (Protocol tab)
- **Git-native storage**: per-collection JSON files with clean diffs (`Thunder Pro: Migrate to Git-Native Multi-File Storage`)
- **CLI + CI**: `thunder-pro run` with JUnit/JSON reports and exit codes
- **Data-driven runs**: CSV/JSON rows in the runner and CLI
- **OpenAPI**: import 3.x documents, export collections as OpenAPI 3.0
- **BYOK AI**: explain responses, generate `pm.test` assertions with your own key (OpenAI-compatible or Anthropic)

Your data never leaves the machine except license validation and your own AI provider calls. No account, no telemetry.

## Features

### Collections & organization
- Unlimited **collections**, nested **folders**, and requests
- Drag collections in the sidebar to reorder them
- Inline send (▶) on any request, open-in-editor, rename, duplicate, move between collections/folders
- Free: single human-readable `thunder-pro-data.json` (workspace storage by default; point `thunderPro.dataFilePath` at a `.json` file to version it)
- Pro: point `thunderPro.dataFilePath` at a **folder** for Git-native layout (`manifest.json`, `environments.json`, `collections/{id}.json`; `history.json` is git-ignored)

### Request builder
- Protocols: HTTP (Free) · **WebSocket / SSE / gRPC (Pro)** — switcher next to the method dropdown
- Methods: GET / POST / PUT / PATCH / DELETE / HEAD / OPTIONS / TRACE
- **Query params** and **headers** as toggleable key-value rows (auto-extracted from the URL)
- **Body**: JSON · XML · Text · Form URL-encoded · GraphQL · Binary file
- Auto `Content-Type` per body mode; pretty-printed JSON responses; raw/headers/timeline views
- Response pane **below or to the right** of the request editor (`thunderPro.responseLayout`, or Bottom / Right in the request chrome)

### Environments
- Multiple environments with toggleable variables, `{{variable}}` substitution everywhere (URL, headers, body, params)
- **Secret variables** stored in VS Code encrypted SecretStorage — never written to the data file
- Active environment switcher in the status bar; per-collection linked environments take precedence
- Dynamic variables: `{{$guid}}`, `{{$timestamp}}`, `{{$isoTimestamp}}`, `{{$randomInt}}`

### Auth (all built in)
- Basic · Bearer token
- **OAuth 2**: authorization code (opens browser, local loopback callback), client credentials, password grants — "Get New Access Token" button in the Auth tab
- **Hawk** (sha256/sha1)
- **Digest** (MD5 / SHA, qop=auth)
- **NTLM** (NTLMv2 handshake)

### Scripts (Postman-compatible flavor)
- **Pre-request** and **Tests** tabs per request, sandboxed in a Node `vm` isolate (no `require`, no `process`, 3s timeout)
- `pm.environment.get/set/unset`, `pm.globals`, `pm.variables.replaceIn`
- `pm.test('name', () => { ... })` + chai-style `pm.expect(...)`: `.to.have.status(200)`, `.to.eql`, `.to.have.property`, `.not`, etc.
- Variables set in pre-request scripts flow into the request; test assertions show per-request pass/fail
- Pro: **✨ Gen tests** button generates assertions from the last response with your AI key

### Collection Runner
- Run a whole collection with N iterations and inter-request delay
- Progress with cancellation; variables set by scripts persist across requests in a run
- HTML report: per-request status/time/size, assertion results, script logs, response bodies
- Pro: **data-driven runs** — pick a CSV/JSON file, one iteration per row

### CLI / CI (Pro)

```bash
# Local
yarn cli run --collection "My API" --env staging --junit report.xml \
  --license-key "$THUNDER_PRO_LICENSE"

# Data-driven + multi-file storage
thunder-pro run --collection "My API" --data rows.csv --data-dir ./tl-data \
  --junit junit.xml --json report.json
```

GitHub Action example:

```yaml
- run: yarn add -D thunder-pro # or: npm i -g your published CLI package
- run: thunder-pro run --collection "My API" --env staging --junit junit.xml
  env:
    THUNDER_PRO_LICENSE: ${{ secrets.THUNDER_PRO_LICENSE }}
    THUNDER_PRO_WORKER_URL: ${{ secrets.THUNDER_PRO_WORKER_URL }}
```

Exit code is 1 when any assertion fails or any request errors. Secrets for CLI come from `THUNDER_PRO_SECRETS_FILE` (JSON map of SecretStorage ref id → value).

### Import / export
- **Import cURL**: paste any cURL command (clipboard prefill, or right-click selection in any editor)
- **Import Postman** collections v2.0/2.1 + environment files: folders, headers, bodies, scripts, collection-level auth and variables all mapped
- **Import OpenAPI 3 (Pro)**: JSON or YAML documents → folders by tag, example bodies from schemas
- **Export** collections as Postman v2.1 JSON or **OpenAPI 3.0 (Pro)**
- **Copy as cURL** and **Generate client code** (cURL, Node axios/fetch, Python requests, Go, Java 11, C#, PHP)

### History
- Every send recorded (last 500): method, URL, status, time — click to reopen, ▶ to send again

### Extras
- Cookie jar persisted per host (toggle with `thunderPro.rememberCookies`)
- HTTP/SOCKS proxy support via `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`
- Configurable timeout, redirects on/off
- Request window layout: response below or to the right (`thunderPro.responseLayout`)
- Keybindings: `⌘⌥R` send request, `⌘⌥T` focus sidebar

## Selling Pro (license server setup)

Pro keys are validated through a small Cloudflare Worker that proxies LemonSqueezy, so the API key never ships in the client. See [worker/README.md](worker/README.md):

```bash
cd worker && npx wrangler login
npx wrangler secret put LS_API_KEY
npx wrangler deploy
```

Then set `thunderPro.licenseWorkerUrl` to the worker URL. Local dev without LemonSqueezy: leave it empty and activate with a `TL-TEST-*` key (offline, 7-day grace on cached Pro).

## Development

```bash
yarn compile          # type-check + emit out/
node src/test/runTests.js   # functional tests incl. live HTTP/WS/SSE smoke tests
yarn watch
```

## Notes

- NTLM requires MD4; on Node ≥ 17 the legacy OpenSSL provider must be available (`NODE_OPTIONS=--openssl-legacy-provider`) if your build doesn't expose it.
