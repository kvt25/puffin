import * as vm from 'vm';
import { ResolvedVars } from './vars';

export interface ScriptContextResult {
  console: string[];
  setVars: Record<string, string>;      // environment variable writes
  unsetVars: string[];                   // environment keys removed by pm.environment.unset
  setGlobals: Record<string, string>;   // collection-scoped writes folded into env map for the session
  tests: { name: string; pass: boolean; error?: string }[];
  clearedVars: boolean;
}

export interface RunScriptsInput {
  preRequestCode?: string[];   // joined sources to run before send
  testCode?: string[];         // run after response
  vars: ResolvedVars;
  requestDraft: {
    url: string; method: string; headers: Record<string, string>;
    bodyText?: string; bodyMode: string;
  };
  response?: {
    status: number; statusText: string; headers: Record<string, string>;
    bodyText: string; timeMs: number; sizeBytes: number;
  };
}

/**
 * Runs user scripts in an isolated Node vm context with a Postman-flavored `pm` API.
 * No require/process access — only the API surface we expose.
 */
export async function runScripts(input: RunScriptsInput): Promise<ScriptContextResult> {
  const result: ScriptContextResult = { console: [], setVars: {}, unsetVars: [], setGlobals: {}, tests: [], clearedVars: false };

  const makePm = (phase: 'pre' | 'test') => {
    const envObj = Object.fromEntries(input.vars.vars);
    const pm: any = {
      environment: {
        get: (k: string) => (k in result.setVars ? result.setVars[k] : envObj[k]) ?? '',
        set: (k: string, v: any) => {
          result.setVars[k] = String(v);
          result.unsetVars = result.unsetVars.filter(name => name !== k);
        },
        unset: (k: string) => {
          delete result.setVars[k];
          if (!result.unsetVars.includes(k)) result.unsetVars.push(k);
        }
      },
      globals: {
        get: (k: string) => (k in result.setGlobals ? result.setGlobals[k] : envObj[k]),
        set: (k: string, v: any) => { result.setGlobals[k] = String(v); }
      },
      variables: {
        get: (k: string) => (k in result.setVars ? result.setVars[k] : envObj[k]),
        set: (k: string, v: any) => { result.setVars[k] = String(v); },
        replaceIn: (s: string) => String(s).replace(/\{\{\s*([\w.$-]+)\s*\}\}/g, (_m, k) =>
          k in result.setVars ? result.setVars[k] : (envObj[k] ?? `{{${k}}}`))
      },
      collectionVariables: { get: (k: string) => envObj[k], set: (k: string, v: any) => { result.setVars[k] = String(v); } },
      request: {
        url: input.requestDraft.url,
        method: input.requestDraft.method,
        headers: input.requestDraft.headers,
        body: input.requestDraft.bodyText
      },
      execution: { location: phase },
      expect(expr: any) {
        return makeChain(expr);
      },
      test(name: string, fn: () => void) {
        try { fn(); if (!result.tests.some(t => t.name === name)) result.tests.push({ name, pass: true }); }
        catch (e: any) { result.tests.push({ name, pass: false, error: String(e && e.message || e) }); }
      },
      // response available in test scripts
      response: input.response ? makeResponseApi(input.response) : undefined,
      info: { eventName: phase === 'pre' ? 'prerequest' : 'test' }
    };
    if (pm.response) pm.response.to = makeChain(pm.response);
    return pm;
  }

  /**
   * Chai-fluent assertion chain. Assertions THROW AssertionError on failure;
   * pm.test catches and records them. Bare chains outside pm.test are recorded
   * by the runner as '(assertion)' entries.
   */
  function makeChain(subject: any): any {
    let negate = false;
    const fail = (msg: string): never => {
      throw new Error(negate ? `NOT: ${msg}` : msg);
    };
    const assert = (pass: boolean, msg: string) => {
      if (!pass) fail(msg);
    };
    const isResponse = subject && typeof subject === 'object' && 'code' in subject && 'json' in subject;

    const p: any = () => chainProxy(); // callable to tolerate `.to.be.a('function')()` misuse
    function chainProxy(): any {
      const q: any = () => chainProxy();
      // language chains — LAZY getters so building a proxy stays O(1)
      for (const k of ['to', 'be', 'been', 'is', 'that', 'which', 'and', 'has', 'have', 'with', 'at', 'of', 'same']) {
        Object.defineProperty(q, k, { get: () => chainProxy(), configurable: true });
      }
      Object.defineProperty(q, 'not', { get() { negate = !negate; return chainProxy(); }, configurable: true });

      const wrap = (kind: string) => (expected?: any) => cmp(kind, expected);
      q.eql = wrap('eql'); q.equal = wrap('equal'); q.equals = wrap('equal');
      q.above = wrap('above'); q.greaterThan = wrap('above');
      q.below = wrap('below'); q.lessThan = wrap('below');
      q.atLeast = wrap('atLeast'); q.atMost = wrap('atMost');
      q.include = wrap('include'); q.includes = wrap('include'); q.contain = wrap('include'); q.contains = wrap('include');
      q.match = wrap('match'); q.matches = wrap('match');
      q.member = wrap('member'); q.oneOf = wrap('oneOf');
      q.ok = wrap('ok');
      q.a = wrap('type'); q.an = wrap('type');
      q.property = wrap('property');
      q.keys = wrap('keys');
      q.lengthOf = wrap('length');

      // boolean-style members: .to.be.true / .to.be.null / .to.exist ...
      const boolWrap = (kind: string) => () => cmp(kind, true);
      for (const [prop, kind] of [
        ['true', 'true'], ['false', 'false'], ['null', 'null'], ['undefined', 'undefined'],
        ['exist', 'exist'], ['exists', 'exist'], ['empty', 'empty'], ['ok2', 'ok']
      ] as const) {
        Object.defineProperty(q, prop, { get: () => boolWrap(kind) });
      }
      // .to.exist works both as property-getter (above) — also allow call form q.exist()

      // response-specific assertions
      q.status = (code: number) => {
        if (!isResponse) fail('.status() requires pm.response');
        assert(subject.code === Number(code), `expected response status ${JSON.stringify(code)} but got ${subject.code}`);
        return chainProxy();
      };
      q.statusCode = q.status;
      q.header = (name: string, value?: string) => {
        if (!isResponse) fail('.header() requires pm.response');
        const actual = subject.headers[name.toLowerCase()];
        if (value === undefined) assert(actual !== undefined, `expected header "${name}" to exist`);
        else assert(actual === value, `expected header "${name}" to equal ${JSON.stringify(value)} but got ${JSON.stringify(actual)}`);
        return chainProxy();
      };
      q.body = (matcher?: any) => {
        if (!isResponse) fail('.body() requires pm.response');
        const text = typeof subject.text === 'function' ? subject.text() : String(subject.body ?? '');
        if (typeof matcher === 'string') assert(text.includes(matcher), `expected body to include ${JSON.stringify(matcher)}`);
        else if (matcher instanceof RegExp) assert(matcher.test(text), `expected body to match ${matcher}`);
        return chainProxy();
      };
      return q;
    }

    function cmp(kind: string, expected: any): any {
      switch (kind) {
        case 'eql': assert(JSON.stringify(subject) === JSON.stringify(expected), `expected ${JSON.stringify(subject)} to deeply equal ${JSON.stringify(expected)}`); break;
        case 'equal': assert(subject == expected, `expected ${JSON.stringify(subject)} to equal ${JSON.stringify(expected)}`); break; // eslint-disable-line eqeqeq
        case 'above': assert(Number(subject) > Number(expected), `expected ${subject} to be above ${expected}`); break;
        case 'below': assert(Number(subject) < Number(expected), `expected ${subject} to be below ${expected}`); break;
        case 'atLeast': assert(Number(subject) >= Number(expected), `expected ${subject} to be at least ${expected}`); break;
        case 'atMost': assert(Number(subject) <= Number(expected), `expected ${subject} to be at most ${expected}`); break;
        case 'include': assert(subject != null && String(typeof subject === 'object' ? JSON.stringify(subject) : subject).includes(String(expected)), `expected ${JSON.stringify(subject)} to include ${JSON.stringify(expected)}`); break;
        case 'match': assert(new RegExp(expected).test(String(subject)), `expected ${JSON.stringify(subject)} to match ${expected}`); break;
        case 'member': case 'oneOf': assert(Array.isArray(expected) && expected.some(m => m === subject), `expected ${JSON.stringify(subject)} to be one of ${JSON.stringify(expected)}`); break;
        case 'ok': assert(Boolean(subject), `expected ${JSON.stringify(subject)} to be truthy`); break;
        case 'true': assert(subject === true, `expected ${JSON.stringify(subject)} to be true`); break;
        case 'false': assert(subject === false, `expected ${JSON.stringify(subject)} to be false`); break;
        case 'null': assert(subject === null, `expected ${JSON.stringify(subject)} to be null`); break;
        case 'undefined': assert(subject === undefined, `expected ${JSON.stringify(subject)} to be undefined`); break;
        case 'exist': assert(subject !== null && subject !== undefined, `expected value to exist`); break;
        case 'empty': assert(subject === '' || subject == null || (Array.isArray(subject) && subject.length === 0) || (typeof subject === 'object' && subject !== null && Object.keys(subject).length === 0), `expected ${JSON.stringify(subject)} to be empty`); break;
        case 'type': assert(typeof subject === expected || (expected === 'array' && Array.isArray(subject)), `expected ${JSON.stringify(subject)} to be a ${expected}`); break;
        case 'property': assert(subject != null && typeof subject === 'object' && expected in subject, `expected object to have property "${expected}"`); break;
        case 'keys': {
          const want: string[] = Array.isArray(expected) ? expected : Array.prototype.slice.call(arguments).slice(1);
          const got = Object.keys(subject || {});
          assert(want.every(k => got.includes(k)) && got.length === want.length, `expected keys [${got}] to equal [${want}]`);
          break;
        }
        case 'length': assert(subject != null && subject.length === Number(expected), `expected length ${subject?.length} to equal ${expected}`); break;
        default: fail(`unsupported assertion: ${kind}`);
      }
      return chainProxy();
    }

    return chainProxy();
  }

  function makeResponseApi(resp: NonNullable<RunScriptsInput['response']>) {
    let parsedBody: any;
    const api: any = {
      code: resp.status,
      status: resp.statusText,
      responseTime: resp.timeMs,
      size: resp.sizeBytes,
      headers: Object.entries(resp.headers).map(([k, v]) => ({ key: k, value: v })),
      text() { return resp.bodyText; },
      json() {
        if (parsedBody === undefined) {
          try { parsedBody = JSON.parse(resp.bodyText); }
          catch { throw new Error('Response body is not valid JSON'); }
        }
        return parsedBody;
      }
    };
    // convenience header lookup: pm.response.headers.get('Content-Type')
    api.headers.get = (k: string) => resp.headers[k.toLowerCase()];
    return api;
  }

  const runOne = async (code: string, phase: 'pre' | 'test') => {
    const sandbox: any = {
      pm: makePm(phase),
      console: {
        log: (...a: any[]) => result.console.push(a.map(x => fmt(x)).join(' ')),
        warn: (...a: any[]) => result.console.push('[warn] ' + a.map(x => fmt(x)).join(' ')),
        error: (...a: any[]) => result.console.push('[error] ' + a.map(x => fmt(x)).join(' '))
      },
      setTimeout,
      clearTimeout,
      Buffer: undefined
    };
    const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    await vm.runInContext(code, context, { timeout: 3000, filename: `puffin-${phase}-script.js` });
  };

  for (const c of input.preRequestCode || []) await runOne(c, 'pre');
  for (const c of input.testCode || []) await runOne(c, 'test');
  return result;
}

function fmt(x: any): string {
  if (typeof x === 'string') return x;
  try { return JSON.stringify(x); } catch { return String(x); }
}
