import { TLRequest } from './models';
import { shellQuote } from './curl';

export type CodeLang =
  | 'curl' | 'node:axios' | 'node:fetch' | 'python:requests'
  | 'go:net-http' | 'java11:httpclient' | 'csharp:httpclient' | 'php:curl';

export interface GeneratedCode {
  lang: CodeLang;
  label: string;
  code: string;
}

/** Substitute already-resolved values into the template before calling this. */
export function generateCode(req: TLRequest, url: string, headers: Record<string, string>, bodyText: string | undefined): GeneratedCode[] {
  if (req.body?.mode === 'multipart') return multipartCode(req, url, headers);
  const q = (s: string) => JSON.stringify(s);
  const out: GeneratedCode[] = [];

  const headerLines = Object.entries(headers);

  // ---- curl ----
  {
    const parts = [`curl -X ${shellQuote(req.method)} ${shellQuote(url)}`];
    for (const [k, v] of headerLines) parts.push(`  -H ${shellQuote(`${k}: ${v}`)}`);
    if (bodyText !== undefined) parts.push(`  --data-raw ${shellQuote(bodyText)}`);
    out.push({ lang: 'curl', label: 'cURL', code: parts.join(' \\\n') });
  }

  // ---- node axios ----
  {
    const lines = [
      "const axios = require('axios');",
      `let config = {`,
      `  method: '${req.method.toLowerCase()}',`,
      `  url: ${q(url)},`,
      ...(headerLines.length ? [`  headers: { ${headerLines.map(([k, v]) => `${JSON.stringify(k)}: ${q(v)}`).join(', ')} },`] : []),
      ...(bodyText !== undefined ? [`  data: ${bodyText.trimStart().startsWith('{') || bodyText.trimStart().startsWith('[') ? bodyText : q(bodyText)}`] : []),
      `};`,
      ``,
      `axios(config)`,
      `  .then(response => console.log(response.status, response.data))`,
      `  .catch(error => console.error(error.response ? error.response.data : error.message));`
    ];
    out.push({ lang: 'node:axios', label: 'Node Axios', code: lines.join('\n') });
  }

  // ---- node fetch ----
  {
    const lines = [
      `const resp = await fetch(${q(url)}, {`,
      `  method: ${q(req.method)},`,
      ...(headerLines.length ? [`  headers: {\n${headerLines.map(([k, v]) => `    ${JSON.stringify(k)}: ${q(v)}`).join(',\n')}\n  },`] : []),
      ...(bodyText !== undefined ? [`  body: ${q(bodyText)}`] : []),
      `});`,
      `console.log(resp.status, await resp.text());`
    ];
    out.push({ lang: 'node:fetch', label: 'Node Fetch', code: lines.join('\n') });
  }

  // ---- python requests ----
  {
    const pyHeaders = headerLines.map(([k, v]) => `    ${JSON.stringify(k)}: ${q(v)},`).join('\n');
    const pyPayload = bodyText !== undefined
      ? bodyText.trim().startsWith('{')
        ? `json=parsed_body  # see below`
        : `data=${q(bodyText)}`
      : '';
    const lines = [
      'import requests',
      `url = ${q(url)}`,
      ...(headerLines.length ? ['headers = {', pyHeaders, '}'] : []),
      ...(bodyText !== undefined && bodyText.trim().startsWith('{')
        ? [`parsed_body = ${formatPythonDict(bodyText)}`, `resp = requests.request(${q(req.method)}, url, headers=headers, json=parsed_body)`]
        : [`resp = requests.request(${q(req.method)}, url${pyPayload ? ', ' + pyPayload : ''}${headerLines.length ? ', headers=headers' : ''})`]
      ),
      'print(resp.status_code)',
      'print(resp.text)'
    ];
    out.push({ lang: 'python:requests', label: 'Python Requests', code: lines.join('\n') });
  }

  // ---- go net/http ----
  {
    const payload = bodyText !== undefined ? q(bodyText) : 'nil';
    const lines = [
      'package main',
      '',
      'import (',
      '  "fmt"',
      '  "io"',
      '  "net/http"',
      '  "strings"',
      ')',
      '',
      'func main() {',
      `  body := strings.NewReader(${payload})`,
      `  req, _ := http.NewRequest(${q(req.method)}, ${q(url)}, body)`,
      ...headerLines.map(([k, v]) => `  req.Header.Set(${q(k)}, ${q(v)})`),
      '  resp, err := http.DefaultClient.Do(req)',
      '  if err != nil { panic(err) }',
      '  defer resp.Body.Close()',
      '  b, _ := io.ReadAll(resp.Body)',
      '  fmt.Println(resp.Status)',
      '  fmt.Println(string(b))',
      '}'
    ];
    out.push({ lang: 'go:net-http', label: 'Go Net/http', code: lines.join('\n') });
  }

  // ---- Java 11 HttpClient ----
  {
    const lines = [
      'import java.net.URI;',
      'import java.net.http.*;',
      '',
      'public class Main {',
      '  public static void main(String[] args) throws Exception {',
      `    HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(${q(url)}));`,
      ...headerLines.map(([k, v]) => `    b.header(${q(k)}, ${q(v)});`),
      ...(bodyText !== undefined ? [
        `    HttpRequest.BodyPublisher pub = HttpRequest.BodyPublishers.ofString(${q(bodyText)});`,
        `    b.method("${req.method}", pub);`
      ] : [
        `    b.GET();`
      ]),
      '    HttpClient client = HttpClient.newHttpClient();',
      '    HttpResponse<String> resp = client.send(b.build(), HttpResponse.BodyHandlers.ofString());',
      '    System.out.println(resp.statusCode());',
      '    System.out.println(resp.body());',
      '  }',
      '}'
    ];
    out.push({ lang: 'java11:httpclient', label: 'Java HttpClient', code: lines.join('\n') });
  }

  // ---- C# HttpClient ----
  {
    const lines = [
      'using System;',
      'using System.Text;',
      'using System.Net.Http;',
      'using System.Threading.Tasks;',
      '',
      'class Program {',
      '  static async Task Main() {',
      '    using var client = new HttpClient();',
      '    var req = new HttpRequestMessage(HttpMethod.',
      `      ${csMethod(req.method)}, new Uri(${q(url)}));`,
      ...headerLines.map(([k, v]) => `    req.Headers.TryAddWithoutValidation(${q(k)}, ${q(v)});`),
      ...(bodyText !== undefined ? [
        `    req.Content = new StringContent(${q(bodyText)}, Encoding.UTF8, "application/json");`
      ] : []),
      '    var resp = await client.SendAsync(req);',
      '    Console.WriteLine((int)resp.StatusCode);',
      '    var body = await resp.Content.ReadAsStringAsync();',
      '    Console.WriteLine(body);',
      '  }',
      '',
      `  static HttpMethod csMethod(string m) => m switch {`,
      '    "GET" => HttpMethod.Get,',
      '    "POST" => HttpMethod.Post,',
      '    "PUT" => HttpMethod.Put,',
      '    "PATCH" => HttpMethod.Patch,',
      '    "DELETE" => HttpMethod.Delete,',
      '    "HEAD" => HttpMethod.Head,',
      '    _ => new HttpMethod(m)',
      '  };',
      '}'
    ];
    out.push({ lang: 'cs:httpclient' as CodeLang, label: 'C# HttpClient', code: lines.join('\n') });
  }

  // ---- PHP curl ----
  {
    const lines = [
      '<?php',
      `$ch = curl_init(${q(url)});`,
      `curl_setopt($ch, CURLOPT_CUSTOMREQUEST, ${q(req.method)});`,
      ...(headerLines.length ? [
        'curl_setopt($ch, CURLOPT_HTTPHEADER, [',
        ...headerLines.map(([k, v]) => `  ${q(`${k}: ${v}`)},`),
        ']);'
      ] : []),
      ...(bodyText !== undefined ? [`curl_setopt($ch, CURLOPT_POSTFIELDS, ${q(bodyText)});`] : []),
      'curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);',
      '$response = curl_exec($ch);',
      'echo curl_getinfo($ch, CURLINFO_HTTP_CODE) . "\\n";',
      'echo $response;'
    ];
    out.push({ lang: 'php:curl', label: 'PHP curl', code: lines.join('\n') });
  }

  return out;
}

function csMethod(m: string): string {
  switch (m) {
    case 'GET': return 'Get';
    case 'POST': return 'Post';
    case 'PUT': return 'Put';
    case 'PATCH': return 'Patch';
    case 'DELETE': return 'Delete';
    case 'HEAD': return 'Head';
    default: return m;
  }
}

function multipartCode(req: TLRequest, url: string, headers: Record<string, string>): GeneratedCode[] {
  const q = (s: string) => JSON.stringify(s);
  const parts = (req.body?.multipart || []).filter(part => part.enabled !== false && part.key);
  const headerLines = Object.entries(headers).filter(([key]) => key.toLowerCase() !== 'content-type');
  const curlParts = [`curl -X ${shellQuote(req.method)} ${shellQuote(url)}`];
  for (const [key, value] of headerLines) curlParts.push(`  -H ${shellQuote(`${key}: ${value}`)}`);
  for (const part of parts) {
    const field = part.filePath ? `${part.key}=@${part.filePath}` : `${part.key}=${part.value || ''}`;
    curlParts.push(`  -F ${shellQuote(field)}`);
  }
  const fetchLines = [
    'const form = new FormData();',
    ...parts.map(part => part.filePath
      ? `form.append(${q(part.key)}, new Blob([/* file: ${part.filePath} */]), ${q(part.filePath.split(/[\\/]/).pop() || 'file')});`
      : `form.append(${q(part.key)}, ${q(part.value || '')});`),
    `const resp = await fetch(${q(url)}, {`,
    `  method: ${q(req.method)},`,
    ...(headerLines.length ? [`  headers: { ${headerLines.map(([k, v]) => `${JSON.stringify(k)}: ${q(v)}`).join(', ')} },`] : []),
    '  body: form',
    '});',
    'console.log(resp.status, await resp.text());'
  ];
  const pyFiles = parts.filter(part => part.filePath).map(part => `${q(part.key)}: open(${q(part.filePath || '')}, 'rb')`).join(', ');
  const pyData = parts.filter(part => !part.filePath).map(part => `${q(part.key)}: ${q(part.value || '')}`).join(', ');
  const py = [
    'import requests',
    `resp = requests.request(${q(req.method)}, ${q(url)},`,
    ...(headerLines.length ? [`    headers={${headerLines.map(([k, v]) => `${q(k)}: ${q(v)}`).join(', ')}},`] : []),
    ...(pyData ? [`    data={${pyData}},`] : []),
    ...(pyFiles ? [`    files={${pyFiles}},`] : []),
    ')',
    'print(resp.status_code)',
    'print(resp.text)'
  ];
  const note = parts.map(part => part.filePath ? `${part.key}=@${part.filePath}` : `${part.key}=${part.value || ''}`).join(', ') || '(no fields)';
  const comment = (lang: string) => `// multipart/form-data for ${lang}\n// fields: ${note}\n` + curlParts.join(' \\\n');
  return [
    { lang: 'curl', label: 'cURL', code: curlParts.join(' \\\n') },
    { lang: 'node:axios', label: 'Node Axios', code: `const axios = require('axios');\nconst FormData = require('form-data');\nconst fs = require('fs');\nconst form = new FormData();\n${parts.map(part => part.filePath ? `form.append(${q(part.key)}, fs.createReadStream(${q(part.filePath)}));` : `form.append(${q(part.key)}, ${q(part.value || '')});`).join('\n')}\naxios({ method: ${q(req.method.toLowerCase())}, url: ${q(url)}, data: form, headers: form.getHeaders() }).then(r => console.log(r.status, r.data));` },
    { lang: 'node:fetch', label: 'Node Fetch', code: fetchLines.join('\n') },
    { lang: 'python:requests', label: 'Python Requests', code: py.join('\n') },
    { lang: 'go:net-http', label: 'Go Net/http', code: comment('Go') },
    { lang: 'java11:httpclient', label: 'Java HttpClient', code: comment('Java') },
    { lang: 'csharp:httpclient', label: 'C# HttpClient', code: comment('C#') },
    { lang: 'php:curl', label: 'PHP curl', code: comment('PHP') }
  ];
}

function formatPythonDict(jsonText: string): string {
  try {
    const obj = JSON.parse(jsonText);
    const py = (o: any): string => {
      if (Array.isArray(o)) return '[' + o.map(py).join(', ') + ']';
      if (o && typeof o === 'object') {
        return '{ ' + Object.entries(o).map(([k, v]) => `${JSON.stringify(k)}: ${py(v)}`).join(', ') + ' }';
      }
      if (typeof o === 'string') return JSON.stringify(o);
      return String(o);
    };
    return py(obj);
  } catch {
    return jsonText;
  }
}
