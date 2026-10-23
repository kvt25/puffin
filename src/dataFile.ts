// Puffin — data-driven runner input (vscode-free). Pro.
// Parses CSV or JSON files into variable rows: one row = one iteration.

import * as fs from 'fs';

export async function loadDataRows(filePath: string): Promise<Record<string, string>[]> {
  const raw = await fs.promises.readFile(filePath, 'utf8');
  if (/\.json$/i.test(filePath)) return parseJsonRows(raw);
  return parseCsvRows(raw);
}

export function parseJsonRows(raw: string): Record<string, string>[] {
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  return arr.map((row: any, i: number) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`Data row ${i} must be an object of key/value pairs.`);
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(row)) out[String(k)] = jsonCell(v);
    return out;
  });
}

function jsonCell(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch { return String(value); }
}

/** Minimal RFC4180-ish CSV: header row + comma separated, double-quote escaping. */
export function parseCsvRows(raw: string): Record<string, string>[] {
  const text = raw.replace(/^\uFEFF/, '');
  if (!text.trim()) return [];
  const rows = splitCsv(text);
  if (!rows.length) return [];
  const headers = rows[0].map(h => h.trim());
  if (headers.some(h => !h)) throw new Error('CSV header row must not contain empty column names.');
  const out: Record<string, string>[] = [];
  for (let i = 1; i < rows.length; i++) {
    const cells = rows[i];
    // Skip fully empty lines
    if (cells.length === 1 && cells[0].trim() === '') continue;
    const row: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) row[headers[c]] = (cells[c] ?? '').trim();
    out.push(row);
  }
  return out;
}

function splitCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } // escaped quote
        else inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') { inQuotes = true; continue; }
    if (ch === ',') { row.push(cell); cell = ''; continue; }
    if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    if (ch === '\r') continue;
    cell += ch;
  }
  row.push(cell);
  rows.push(row);
  // Drop trailing empty row from final newline
  while (rows.length && rows[rows.length - 1].length === 1 && rows[rows.length - 1][0] === '') rows.pop();
  return rows;
}
