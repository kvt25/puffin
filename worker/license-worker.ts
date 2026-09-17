// Thunder Pro license worker (Cloudflare Workers, free tier).
// Proxies extension/CLI validation to LemonSqueezy so the API key never ships in the client.
//
// Deploy:
//   cd worker && npx wrangler login && npx wrangler secret put LS_API_KEY
//   ... set LS_STORE_ID / LS_PRODUCT_ID in wrangler.toml vars ...
//   npx wrangler deploy
// Then set thunderPro.licenseWorkerUrl to https://<worker>.<subdomain>.workers.dev

export interface Env {
  LS_API_KEY: string;
  LS_STORE_ID: string;
  LS_PRODUCT_ID: string;
  LS_VARIANT_ID?: string;
}

const LS_BASE = 'https://api.lemonsqueezy.com/v1/licenses';

async function ls(path: string, env: Env, body: Record<string, unknown>): Promise<Response> {
  const res = await fetch(`${LS_BASE}/${path}`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.LS_API_KEY}`
    },
    body: JSON.stringify(body)
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json?.error) {
    return Response.json(
      { valid: false, error: json?.error || `LemonSqueezy ${path} failed (${res.status})` },
      { status: 200 }
    );
  }
  // Verify store/product match to prevent cross-product key reuse
  const meta: any = json?.meta || {};
  const storeId = String(meta?.store_id ?? meta?.store?.id ?? '');
  const productId = String(meta?.product_id ?? meta?.product?.id ?? '');
  const variantId = String(meta?.variant_id ?? meta?.variant?.id ?? '');
  if (env.LS_STORE_ID && storeId && storeId !== env.LS_STORE_ID) {
    return Response.json({ valid: false, error: 'License is for a different store.' }, { status: 200 });
  }
  if (env.LS_PRODUCT_ID && productId && productId !== env.LS_PRODUCT_ID) {
    return Response.json({ valid: false, error: 'License is for a different product.' }, { status: 200 });
  }
  if (env.LS_VARIANT_ID && variantId && variantId !== env.LS_VARIANT_ID) {
    return Response.json({ valid: false, error: 'License is for a different plan.' }, { status: 200 });
  }
  const status: string = String(json?.license_key?.status || meta?.status || 'active').toLowerCase();
  if (['expired', 'disabled', 'unpaid'].includes(status)) {
    return Response.json({ valid: false, error: `License is ${status}.` }, { status: 200 });
  }
  return Response.json(
    {
      valid: json?.valid === true || status === 'active',
      tier: 'pro',
      email: meta?.customer_email || meta?.customer?.email || undefined
    },
    { status: 200 }
  );
}

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type'
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders() });
    }
    if (request.method !== 'POST') {
      return Response.json({ valid: false, error: 'POST only' }, { status: 405, headers: corsHeaders() });
    }
    const url = new URL(request.url);
    const action = url.pathname.replace(/^\//, '');
    if (!['validate', 'activate', 'deactivate'].includes(action)) {
      return Response.json({ valid: false, error: 'Unknown action' }, { status: 404, headers: corsHeaders() });
    }
    let body: any = {};
    try {
      body = await request.json();
    } catch {
      return Response.json({ valid: false, error: 'Invalid JSON' }, { status: 400, headers: corsHeaders() });
    }
    const licenseKey = String(body?.licenseKey || '').trim();
    const instanceId = String(body?.instanceId || 'unknown').slice(0, 64);
    if (!licenseKey) {
      return Response.json({ valid: false, error: 'Missing licenseKey' }, { status: 400, headers: corsHeaders() });
    }
    if (!env.LS_API_KEY) {
      return Response.json({ valid: false, error: 'Server misconfigured (LS_API_KEY)' }, { status: 500, headers: corsHeaders() });
    }
    const lsBody =
      action === 'deactivate'
        ? { license_key: licenseKey, instance_name: instanceId }
        : { license_key: licenseKey, instance_name: instanceId };
    const res = await ls(action, env, lsBody);
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(corsHeaders())) headers.set(k, v);
    return new Response(await res.text(), { status: res.status, headers });
  }
};
