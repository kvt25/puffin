// Saved no-code assertions. Status rows and JSON Pointer checks share one list.

import { DraftCheck } from './agent/schema';
import { AssertionResult, evaluateAssertions } from './agent/safety';
import { RequestAssertion } from './models';

export function assertionsFromAgent(expectedStatus: number[] | undefined, checks: DraftCheck[] | undefined): RequestAssertion[] {
  const rows: RequestAssertion[] = [];
  for (const status of expectedStatus || []) rows.push({ status, enabled: true });
  for (const check of checks || []) {
    rows.push({
      enabled: true,
      pointer: check.pointer,
      op: check.op,
      type: check.type,
      value: check.value
    });
  }
  return rows;
}

export function evaluateSavedAssertions(
  status: number | undefined,
  bodyText: string | undefined,
  assertions: RequestAssertion[] | undefined
): AssertionResult[] {
  const enabled = (assertions || []).filter(row => row.enabled !== false);
  if (!enabled.length) return [];
  if (status === undefined) {
    return [{ name: 'assertions', pass: false, error: 'no response' }];
  }
  const expectedStatus = enabled.map(row => row.status).filter((code): code is number => typeof code === 'number');
  const checks: DraftCheck[] = [];
  for (const row of enabled) {
    if (typeof row.status === 'number') continue;
    if (!row.op || !row.pointer) continue;
    checks.push({ pointer: row.pointer, op: row.op, type: row.type, value: row.value });
  }
  return evaluateAssertions(status, bodyText, expectedStatus.length ? expectedStatus : undefined, checks);
}

export function formatChecks(checks: DraftCheck[] | undefined): string {
  return (checks || []).map(check => {
    if (check.op === 'type') return `type ${check.pointer} ${check.type || 'string'}`;
    if (check.op === 'equals') return `equals ${check.pointer} ${formatEquals(check.value)}`;
    return `exists ${check.pointer}`;
  }).join('\n');
}

export function parseChecks(text: string): DraftCheck[] {
  const checks: DraftCheck[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(exists|type|equals)\s+(\/\S*)(?:\s+([\s\S]+))?$/.exec(line);
    if (!match) continue;
    const op = match[1] as DraftCheck['op'];
    const pointer = match[2];
    const rest = (match[3] || '').trim();
    if (op === 'exists') checks.push({ pointer, op });
    else if (op === 'type') {
      const type = (['string', 'number', 'boolean', 'object', 'array', 'null'].includes(rest) ? rest : 'string') as DraftCheck['type'];
      checks.push({ pointer, op, type });
    } else {
      checks.push({ pointer, op, value: parseEquals(rest) });
    }
  }
  return checks;
}

function formatEquals(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  try { return JSON.stringify(value); } catch { return String(value); }
}

function parseEquals(rest: string): unknown {
  if (!rest) return '';
  try { return JSON.parse(rest); } catch { return rest; }
}
