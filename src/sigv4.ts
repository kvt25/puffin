// AWS Signature Version 4 (header auth).
// https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html
// Vectors: aws-sig-v4-test-suite (get-vanilla, get-vanilla-query, post-vanilla) and the S3 GET example.

import * as crypto from 'crypto';

export interface AwsSigV4Input {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: Buffer | string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  service: string;
  /** Used when the request has no x-amz-date. */
  now?: Date;
}

export interface AwsSigV4Result {
  authorization: string;
  /** Lowercase header names to merge onto the outgoing request. */
  headers: Record<string, string>;
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  payloadHash: string;
  /** URL whose path and query match the canonical request. */
  url: string;
}

const SKIP_HEADERS = new Set([
  'authorization', 'connection', 'content-length', 'expect', 'transfer-encoding', 'user-agent', 'accept-encoding'
]);

export function awsUriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function deriveAwsSigningKey(secret: string, dateStamp: string, region: string, service: string): Buffer {
  const kDate = hmac(`AWS4${secret}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

export function signAwsSigV4(input: AwsSigV4Input): AwsSigV4Result {
  const url = new URL(input.url);
  const service = input.service.trim();
  const region = input.region.trim();
  const s3 = isS3Family(service);
  const body = Buffer.isBuffer(input.body) ? input.body : Buffer.from(input.body ?? '', 'utf8');
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers || {})) {
    const key = name.toLowerCase();
    if (!key || SKIP_HEADERS.has(key) || value === undefined || value === null) continue;
    headers[key] = String(value);
  }

  const amzDate = /^\d{8}T\d{6}Z$/.test(headers['x-amz-date'] || '')
    ? headers['x-amz-date']
    : formatAmzDate(input.now || new Date());
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = (headers['x-amz-content-sha256'] || '').toUpperCase() === 'UNSIGNED-PAYLOAD'
    ? 'UNSIGNED-PAYLOAD'
    : sha256Hex(body);

  headers.host = url.host;
  headers['x-amz-date'] = amzDate;
  if (input.sessionToken) headers['x-amz-security-token'] = input.sessionToken;
  if (s3 || headers['x-amz-content-sha256']) headers['x-amz-content-sha256'] = payloadHash;

  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map(name => `${name}:${trimHeaderValue(headers[name])}`).join('\n') + '\n';
  const signedHeaders = names.join(';');
  const path = canonicalUri(url.pathname, s3);
  const query = canonicalQuery(url.search);
  const canonicalRequest = [
    (input.method || 'GET').toUpperCase(),
    path,
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const scope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = hmac(deriveAwsSigningKey(input.secretAccessKey, dateStamp, region, service), stringToSign).toString('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outHeaders: Record<string, string> = {
    authorization,
    'x-amz-date': amzDate
  };
  if (input.sessionToken) outHeaders['x-amz-security-token'] = input.sessionToken;
  if (headers['x-amz-content-sha256']) outHeaders['x-amz-content-sha256'] = payloadHash;

  const requestUrl = `${url.origin}${path}${query ? `?${query}` : ''}${url.hash}`;
  return { authorization, headers: outHeaders, canonicalRequest, stringToSign, signature, payloadHash, url: requestUrl };
}

function isS3Family(service: string): boolean {
  const name = service.toLowerCase();
  return name === 's3' || name === 's3express' || name.startsWith('s3-');
}

function canonicalUri(pathname: string, s3: boolean): string {
  const raw = pathname || '/';
  if (s3) return raw.startsWith('/') ? raw : `/${raw}`;
  const parts = (raw.startsWith('/') ? raw : `/${raw}`).split('/');
  const stack: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = safeDecode(parts[i]);
    if (i === 0 && seg === '') { stack.push(''); continue; }
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (stack.length > 1) stack.pop(); continue; }
    stack.push(awsUriEncode(seg));
  }
  const joined = stack.join('/');
  return joined.startsWith('/') ? (joined || '/') : `/${joined}`;
}

function canonicalQuery(search: string): string {
  const raw = search.startsWith('?') ? search.slice(1) : search;
  if (!raw) return '';
  const pairs: { name: string; value: string }[] = [];
  for (const part of raw.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const name = eq === -1 ? part : part.slice(0, eq);
    const value = eq === -1 ? '' : part.slice(eq + 1);
    pairs.push({
      name: awsUriEncode(safeDecode(name.replace(/\+/g, ' '))),
      value: awsUriEncode(safeDecode(value.replace(/\+/g, ' ')))
    });
  }
  pairs.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.value < b.value ? -1 : a.value > b.value ? 1 : 0);
  return pairs.map(pair => `${pair.name}=${pair.value}`).join('&');
}

function trimHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function formatAmzDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}
