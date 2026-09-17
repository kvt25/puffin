# Thunder Pro license worker

Cloudflare Worker that validates Thunder Pro Pro keys against LemonSqueezy.
The extension and CLI talk only to this worker; the LemonSqueezy API key never ships in the client.

Endpoints (all `POST JSON { licenseKey, instanceId }`):

- `/validate` -> `{ valid, tier: 'pro', email? }`
- `/activate` -> same (registers `instance_name = instanceId` in LemonSqueezy)
- `/deactivate` -> releases the instance

## Setup

1. Create a LemonSqueezy store + product for Thunder Pro Pro (license, 3 activations).
2. `cd worker && npx wrangler login`
3. Edit `wrangler.toml` vars: `LS_STORE_ID`, `LS_PRODUCT_ID`.
4. `npx wrangler secret put LS_API_KEY` (paste LemonSqueezy API key).
5. `npx wrangler deploy` and copy the `https://...workers.dev` URL.
6. In VS Code settings: `"thunderPro.licenseWorkerUrl": "https://<worker>.workers.dev"`.

Local dev without LemonSqueezy: leave `licenseWorkerUrl` empty and activate with a `TL-TEST-*` key.
