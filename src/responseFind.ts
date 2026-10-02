// Literal text search shared by the response webview and node tests.

export interface FindMatch {
  start: number;
  end: number;
}

export interface FindMatchResult {
  matches: FindMatch[];
  capped: boolean;
}

export const RESPONSE_FIND_MATCH_CAP = 20000;
export const RESPONSE_FIND_ALL_MAX = 1200;
export const RESPONSE_FIND_WINDOW = 500;

export function findLiteralMatches(text: string, query: string, caseSensitive: boolean, cap = 20000): FindMatchResult {
  function pushMatch(matches: FindMatch[], start: number, end: number, limit: number): boolean {
    matches.push({ start, end });
    return matches.length >= limit;
  }
  function scanLiteral(haystack: string, needle: string, limit: number): FindMatchResult {
    const matches: FindMatch[] = [];
    if (!needle || limit <= 0) return { matches, capped: false };
    let from = 0;
    while (from <= haystack.length) {
      const at = haystack.indexOf(needle, from);
      if (at < 0) break;
      const end = at + needle.length;
      if (pushMatch(matches, at, end, limit)) return { matches, capped: true };
      from = end > from ? end : from + 1;
    }
    return { matches, capped: false };
  }
  function escapeRegExp(source: string): string {
    return source.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  function scanRegExp(haystack: string, needle: string, limit: number): FindMatchResult {
    const matches: FindMatch[] = [];
    let re: RegExp;
    try {
      re = new RegExp(escapeRegExp(needle), 'giu');
    } catch {
      return { matches, capped: false };
    }
    let found = re.exec(haystack);
    while (found) {
      const len = found[0].length;
      if (pushMatch(matches, found.index, found.index + len, limit)) return { matches, capped: true };
      if (len === 0) re.lastIndex = found.index + 1;
      found = re.exec(haystack);
    }
    return { matches, capped: false };
  }

  if (!query || cap <= 0) return { matches: [], capped: false };
  if (caseSensitive || query.toLowerCase() === query.toUpperCase()) return scanLiteral(text, query, cap);
  const foldedQuery = query.toLowerCase();
  if (foldedQuery.length !== query.length) return scanRegExp(text, query, cap);
  const foldedText = text.toLowerCase();
  if (foldedText.length !== text.length) return scanRegExp(text, query, cap);
  return scanLiteral(foldedText, foldedQuery, cap);
}

export function nearestMatchIndex(matches: FindMatch[], offset: number): number {
  if (!matches.length) return 0;
  let lo = 0;
  let hi = matches.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (matches[mid].start < offset) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0) {
    const prev = matches[lo - 1].start;
    const next = matches[lo].start;
    if (offset - prev <= next - offset) return lo - 1;
  }
  return lo;
}

export function highlightWindow(
  matches: FindMatch[],
  current: number,
  anchorOffset: number,
  allMax = 1200,
  windowSize = 500
): FindMatch[] {
  if (!matches.length) return [];
  if (matches.length <= allMax) return matches.slice();
  const size = windowSize > 0 ? windowSize : 1;
  const center = nearestMatchIndex(matches, anchorOffset);
  let from = Math.max(0, center - Math.floor(size / 5));
  let to = Math.min(matches.length, from + size);
  from = Math.max(0, to - size);
  const slice = matches.slice(from, to);
  if (current >= 0 && current < matches.length) {
    const cur = matches[current];
    let seen = false;
    for (let i = 0; i < slice.length; i++) {
      if (slice[i] === cur) {
        seen = true;
        break;
      }
    }
    if (!seen) slice.push(cur);
  }
  return slice;
}
