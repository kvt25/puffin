// Thunder Pro — BYOK AI helper (vscode-free fetch wrapper). Pro.
// No credits, no backend: the user brings their own OpenAI-compatible or Anthropic key.

export type AiProvider = 'openai' | 'anthropic' | 'custom';

export interface AiOptions {
  provider: AiProvider;
  model: string;
  baseUrl?: string;
  apiKey: string;
  timeoutMs?: number;
}

export interface AiChatMessage { role: 'system' | 'user'; content: string }

function endpointFor(opts: AiOptions): { url: string; headers: Record<string, string>; body: (m: AiChatMessage[]) => any } {
  if (opts.provider === 'anthropic') {
    const base = (opts.baseUrl || 'https://api.anthropic.com').replace(/\/$/, '');
    return {
      url: `${base}/v1/messages`,
      headers: {
        'content-type': 'application/json',
        'x-api-key': opts.apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: (messages) => ({
        model: opts.model,
        max_tokens: 2000,
        system: messages.filter(m => m.role === 'system').map(m => m.content).join('\n'),
        messages: messages.filter(m => m.role === 'user').map(m => ({ role: 'user', content: m.content }))
      })
    };
  }
  const base = (opts.baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '');
  return {
    url: `${base}/chat/completions`,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
    body: (messages) => ({ model: opts.model, messages, temperature: 0.2, max_tokens: 2000 })
  };
}

export async function chat(opts: AiOptions, messages: AiChatMessage[]): Promise<string> {
  if (!opts.apiKey) throw new Error('No AI key configured. Run "Thunder Pro: Set AI Key" first.');
  const { url, headers, body } = endpointFor(opts);
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), opts.timeoutMs || 45000);
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body(messages)), signal: ctrl.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`AI request failed (${res.status}): ${text.slice(0, 300)}`);
    const json: any = JSON.parse(text);
    if (opts.provider === 'anthropic') {
      const out = (json?.content || []).map((b: any) => b?.text || '').join('');
      if (!out) throw new Error('Empty AI response.');
      return out;
    }
    const out = json?.choices?.[0]?.message?.content;
    if (!out) throw new Error('Empty AI response.');
    return String(out);
  } catch (e: any) {
    if (e?.name === 'AbortError') throw new Error('AI request timed out.');
    throw e;
  } finally {
    clearTimeout(t);
  }
}

export interface ExplainInput {
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  bodyText?: string;
  error?: string;
  tests?: { name: string; pass: boolean; error?: string }[];
}

export function buildExplainPrompt(input: ExplainInput): AiChatMessage[] {
  const body = (input.bodyText || '').slice(0, 6000);
  const failed = (input.tests || []).filter(t => !t.pass);
  return [
    {
      role: 'system',
      content: 'You are an API debugging assistant inside a REST client. Be concise and practical. Use markdown with short sections.'
    },
    {
      role: 'user',
      content: [
        `Explain this API response and suggest what to check next.`,
        ``,
        `Request: ${input.method} ${input.url}`,
        input.status ? `Status: ${input.status} ${input.statusText || ''}` : `Error: ${input.error || 'unknown'}`,
        failed.length ? `Failed tests: ${failed.map(t => `${t.name}${t.error ? ` (${t.error})` : ''}`).join('; ')}` : ``,
        ``,
        `Response body (truncated):`,
        '```',
        body || '(empty)',
        '```'
      ].join('\n')
    }
  ];
}

export function buildTestsPrompt(input: ExplainInput): AiChatMessage[] {
  const body = (input.bodyText || '').slice(0, 6000);
  return [
    {
      role: 'system',
      content: [
        'You write Postman-style API tests for a REST client with a `pm` API.',
        'Available: pm.test(name, fn), pm.expect(x), pm.response.to.have.status(n), pm.response.json(), pm.response.text(), pm.response.headers.get(name), pm.environment.get/set.',
        'Chai-style: pm.expect(x).to.eql(y), .to.have.property(k), .to.be.an("array"), .to.include(s).',
        'Output ONLY raw JavaScript test code, no markdown fences, no explanations. 3-8 focused assertions.'
      ].join(' ')
    },
    {
      role: 'user',
      content: [
        `Write tests for this response.`,
        ``,
        `Request: ${input.method} ${input.url}`,
        input.status ? `Status: ${input.status} ${input.statusText || ''}` : `Error: ${input.error || 'unknown'}`,
        ``,
        `Response body (truncated):`,
        body || '(empty)'
      ].join('\n')
    }
  ];
}
