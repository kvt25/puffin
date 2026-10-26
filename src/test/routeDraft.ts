// Draft-from-diff tests. Node-only; no VS Code host and no git binary.

import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentBridge } from '../agent/bridge';
import { collectionRevision } from '../agent/safety';
import { validateDraftBundle } from '../agent/schema';
import { TLCollection, TLRequest, now } from '../models';
import {
  DraftFromDiffResult, RouteDef, detectFramework, detectRouteChanges, draftRequestsFromDiff,
  gitDiffArgs, gitShowArgs, matchSavedRequests, normalizeRoutePath, parseExpressRoutes,
  parseFastApiRoutes, parseSpringRoutes, parseUnifiedDiff, toPuffinPath
} from '../routeDraft';
import { SingleFileAdapter } from '../storage';
import { Store } from '../store';
import { VarEngine } from '../vars';

type TestFn = (name: string, fn: () => Promise<void> | void) => Promise<void>;

const UNKNOWN = '(no Spring, Express, or FastAPI routes found)';
const USER_CONTROLLER = 'src/main/java/com/acme/UserController.java';

const SPRING_USERS = [
  'package com.acme;',
  '',
  '@RestController',
  '@RequestMapping("/api")',
  'public class UserController {',
  '  @GetMapping("/users/{id}")',
  '  public User getUser(@PathVariable Long id) { return null; }',
  '',
  '  @GetMapping("/users")',
  '  public List<User> search(@RequestParam String q, @RequestParam(name = "page_size", required = false) Integer pageSize) { return null; }',
  '',
  '  @PostMapping("/users")',
  '  public User create(@RequestBody CreateUser body) { return null; }',
  '',
  '  @PutMapping(value = "/users/{id}")',
  '  public User replace(@PathVariable("id") Long id, @RequestBody UpdateUser body) { return null; }',
  '',
  '  @PatchMapping(path = "/users/{id}")',
  '  public User patch(@PathVariable Long id) { return null; }',
  '',
  '  @DeleteMapping("/users/{id}")',
  '  public void remove(@PathVariable Long id) { }',
  '',
  '  static class CreateUser {',
  '    private static final long serialVersionUID = 1L;',
  '    private String name;',
  '    private int age;',
  '    private boolean active = true;',
  '    private List<String> tags;',
  '  }',
  '}'
].join('\n');

const EXPRESS_APP = [
  "const express = require('express');",
  'const app = express();',
  'const router = express.Router();',
  'const admin = express.Router();',
  '',
  "app.get('/health', (req, res) => res.send('ok'));",
  "router.get('/users/:id', (req, res) => {",
  '  res.json({ id: req.params.id });',
  '});',
  'router.post("/users", (req, res) => {',
  '  const name = req.body.name;',
  '  const { email, age } = req.body;',
  '  res.json({ name, email, age });',
  '});',
  "router.put('/users/:id', (req, res) => res.json(req.body.name));",
  "router.patch('/users/:id', handlers.patch);",
  "router.delete('/users/:id', (req, res) => res.end());",
  "router.get('/search', (req, res) => {",
  '  const term = req.query.q;',
  '  const { page, limit } = req.query;',
  '  res.json([term, page, limit]);',
  '});',
  "admin.get('/stats', (req, res) => res.json({}));",
  "app.use('/api', router);"
].join('\n');

const FASTAPI_APP = [
  'from fastapi import FastAPI, APIRouter, Query, Depends',
  'from pydantic import BaseModel',
  '',
  'app = FastAPI()',
  'router = APIRouter(prefix="/api", tags=["items"])',
  '',
  'class Item(BaseModel):',
  '    name: str',
  '    price: float',
  '    in_stock: bool = True',
  '    tags: list[str] = []',
  '    meta: Optional[dict] = None',
  '',
  '@app.get("/users/{user_id}")',
  'async def get_user(user_id: int, verbose: bool = False):',
  '    return {}',
  '',
  '@router.get("/items")',
  'def list_items(sort: str, q: str = Query(...), limit: int = 10, offset: int = Query(0), db=Depends(get_db)):',
  '    return []',
  '',
  '@router.post("/items", status_code=201)',
  'def create_item(item: Item):',
  '    return item',
  '',
  '@router.put("/items/{item_id}")',
  'def replace_item(item_id: int, item: ItemIn):',
  '    return item',
  '',
  "@router.patch('/items/{item_id}')",
  'def patch_item(item_id: int):',
  '    return {}',
  '',
  '@router.delete("/items/{item_id}")',
  'def delete_item(item_id: int):',
  '    return None',
  '',
  '@app.get("/files/{file_path:path}")',
  'def read_file(file_path: str):',
  '    return {}'
].join('\n');

export async function runRouteDraftTests(test: TestFn): Promise<void> {
  console.log('\n== draft from diff ==');

  // ---------- diff + git argv ----------

  await test('parseUnifiedDiff rebuilds old and new sides per file', () => {
    const diff = [
      'diff --git a/src/app.js b/src/app.js',
      'index 1111111..2222222 100644',
      '--- a/src/app.js',
      '+++ b/src/app.js',
      '@@ -1,3 +1,3 @@ const x = 1;',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      ' const c = 4;',
      '@@ -10,2 +10,3 @@',
      ' function f() {}',
      '+function g() {}',
      ' end();',
      '\\ No newline at end of file',
      'diff --git a/src/new.py b/src/new.py',
      'new file mode 100644',
      'index 0000000..3333333',
      '--- /dev/null',
      '+++ b/src/new.py',
      '@@ -0,0 +1,2 @@',
      '+import os',
      '+print(os)',
      'diff --git a/src/gone.java b/src/gone.java',
      'deleted file mode 100644',
      'index 4444444..0000000',
      '--- a/src/gone.java',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-class Gone {}',
      'diff --git a/src/old.js b/src/new.js',
      'similarity index 90%',
      'rename from src/old.js',
      'rename to src/new.js',
      'index 5555555..6666666 100644',
      '--- a/src/old.js',
      '+++ b/src/new.js',
      '@@ -1 +1 @@',
      '-module.exports = 1;',
      '+module.exports = 2;',
      'diff --git a/media/logo.png b/media/logo.png',
      'index 7777777..8888888 100644',
      'Binary files a/media/logo.png and b/media/logo.png differ',
      ''
    ].join('\n');
    assert.deepStrictEqual(parseUnifiedDiff(diff), [
      {
        oldPath: 'src/app.js', newPath: 'src/app.js', binary: false,
        oldText: 'const a = 1;\nconst b = 2;\nconst c = 4;\nfunction f() {}\nend();',
        newText: 'const a = 1;\nconst b = 3;\nconst c = 4;\nfunction f() {}\nfunction g() {}\nend();'
      },
      { oldPath: null, newPath: 'src/new.py', binary: false, oldText: '', newText: 'import os\nprint(os)' },
      { oldPath: 'src/gone.java', newPath: null, binary: false, oldText: 'class Gone {}', newText: '' },
      { oldPath: 'src/old.js', newPath: 'src/new.js', binary: false, oldText: 'module.exports = 1;', newText: 'module.exports = 2;' },
      { oldPath: 'media/logo.png', newPath: 'media/logo.png', binary: true, oldText: '', newText: '' }
    ]);
    assert.deepStrictEqual(parseUnifiedDiff(''), []);
  });

  await test('gitDiffArgs defaults to the working tree against HEAD', () => {
    const expected = { ok: true, args: ['diff', '--no-color', '--no-ext-diff', 'HEAD'], oldRev: 'HEAD', newRev: null };
    assert.deepStrictEqual(gitDiffArgs(), expected);
    assert.deepStrictEqual(gitDiffArgs(''), expected);
  });

  await test('gitDiffArgs turns base..head into two revs and one ref into ref vs working tree', () => {
    assert.deepStrictEqual(gitDiffArgs('main..feature/x'), {
      ok: true, args: ['diff', '--no-color', '--no-ext-diff', 'main', 'feature/x'], oldRev: 'main', newRev: 'feature/x'
    });
    assert.deepStrictEqual(gitDiffArgs('v1.2.0'), {
      ok: true, args: ['diff', '--no-color', '--no-ext-diff', 'v1.2.0'], oldRev: 'v1.2.0', newRev: null
    });
  });

  await test('gitDiffArgs rejects flags, whitespace, empty sides, and three-dot ranges', () => {
    assert.deepStrictEqual(gitDiffArgs('--output=/tmp/x'), {
      ok: false,
      error: 'Invalid ref range "--output=/tmp/x": refs must be non-empty, must not start with "-", and must not contain whitespace.'
    });
    assert.deepStrictEqual(gitDiffArgs('main...feature'), {
      ok: false, error: 'Invalid ref range "main...feature": use base..head (two dots).'
    });
    for (const bad of ['-p', 'main..-x', 'main ..x', 'ma in', '..head', 'base..', 'a\tb', 'HEAD\n']) {
      const result = gitDiffArgs(bad);
      assert.strictEqual(result.ok, false, `accepted ${JSON.stringify(bad)}`);
    }
  });

  await test('gitShowArgs reads one file at one revision', () => {
    assert.deepStrictEqual(gitShowArgs('HEAD', 'src/a/UserController.java'), ['show', 'HEAD:src/a/UserController.java']);
    assert.deepStrictEqual(gitShowArgs('main', 'app.py'), ['show', 'main:app.py']);
  });

  // ---------- path templates + matching ----------

  await test('normalizeRoutePath treats Spring, Express, FastAPI, and Puffin templates alike', () => {
    assert.strictEqual(normalizeRoutePath('/users/{id}'), '/users/{}');
    assert.strictEqual(normalizeRoutePath('/users/:id'), '/users/{}');
    assert.strictEqual(normalizeRoutePath('/users/{user_id}'), '/users/{}');
    assert.strictEqual(normalizeRoutePath('/users/{{id}}'), '/users/{}');
    assert.strictEqual(normalizeRoutePath('/users/{id:[0-9]+}'), '/users/{}');
    assert.strictEqual(normalizeRoutePath('/files/{file_path:path}'), '/files/{}');
    assert.strictEqual(normalizeRoutePath('/a/:x/b/{y}/c/{{z}}'), '/a/{}/b/{}/c/{}');
  });

  await test('normalizeRoutePath ignores scheme, host, query, and trailing slash', () => {
    assert.strictEqual(normalizeRoutePath('http://localhost:8080/api/users/{{id}}?verbose=1'), '/api/users/{}');
    assert.strictEqual(normalizeRoutePath('https://api.example.com/api/users/{{id}}#frag'), '/api/users/{}');
    assert.strictEqual(normalizeRoutePath('{{baseUrl}}/api/users/{{id}}/'), '/api/users/{}');
    assert.strictEqual(normalizeRoutePath('localhost:8080/api/users'), '/api/users');
    assert.strictEqual(normalizeRoutePath('/api//users/'), '/api/users');
    assert.strictEqual(normalizeRoutePath('/{{tenant}}/users'), '/{}/users');
    assert.strictEqual(normalizeRoutePath('/'), '/');
    assert.strictEqual(normalizeRoutePath(''), '/');
    assert.strictEqual(normalizeRoutePath('http://localhost:8080'), '/');
    assert.strictEqual(normalizeRoutePath('/Users'), '/Users');
  });

  await test('toPuffinPath mirrors OpenAPI tlPath ({id} -> {{id}}) for every framework', () => {
    assert.strictEqual(toPuffinPath('/users/{id}'), '/users/{{id}}');
    assert.strictEqual(toPuffinPath('/users/:id'), '/users/{{id}}');
    assert.strictEqual(toPuffinPath('/users/{id:[0-9]+}'), '/users/{{id}}');
    assert.strictEqual(toPuffinPath('/files/{file_path:path}'), '/files/{{file_path}}');
    assert.strictEqual(toPuffinPath('/orgs/:org/repos/:repo'), '/orgs/{{org}}/repos/{{repo}}');
    assert.strictEqual(toPuffinPath('/health'), '/health');
  });

  await test('matchSavedRequests matches on method and path template only', () => {
    const requests = [
      { id: 'full', method: 'GET', url: 'http://localhost:8080/api/users/{{id}}' },
      { id: 'post', method: 'POST', url: 'http://localhost:8080/api/users/{{id}}' },
      { id: 'pathOnly', method: 'GET', url: '/api/users/{{userId}}/?x=1' },
      { id: 'other', method: 'GET', url: '{{baseUrl}}/api/users' },
      { id: 'var', method: 'GET', url: '{{baseUrl}}/api/users/{{id}}' }
    ];
    assert.deepStrictEqual(matchSavedRequests('GET', '/api/users/{id}', requests), ['full', 'pathOnly', 'var']);
    assert.deepStrictEqual(matchSavedRequests('GET', '/api/users/:id', requests), ['full', 'pathOnly', 'var']);
    assert.deepStrictEqual(matchSavedRequests('POST', '/api/users/{user_id}', requests), ['post']);
    assert.deepStrictEqual(matchSavedRequests('DELETE', '/api/users/{id}', requests), []);
  });

  // ---------- Spring ----------

  await test('Spring: Get/Post/Put/Patch/DeleteMapping with a class-level prefix', () => {
    const routes = parseSpringRoutes(SPRING_USERS, USER_CONTROLLER);
    assert.deepStrictEqual(plain(routes.map(shape)), plain([
      { method: 'GET', path: '/api/users/{id}', handler: 'getUser', pathParams: ['id'], query: [], body: { kind: 'none' }, notes: [] },
      {
        method: 'GET', path: '/api/users', handler: 'search', pathParams: [],
        query: [{ name: 'q', required: true }, { name: 'page_size', required: false }], body: { kind: 'none' }, notes: []
      },
      {
        method: 'POST', path: '/api/users', handler: 'create', pathParams: [], query: [],
        body: {
          kind: 'fields', typeName: 'CreateUser',
          fields: [{ name: 'name', type: 'string' }, { name: 'age', type: 'number' }, { name: 'active', type: 'boolean' }, { name: 'tags', type: 'array' }]
        },
        notes: []
      },
      {
        method: 'PUT', path: '/api/users/{id}', handler: 'replace', pathParams: ['id'], query: [],
        body: { kind: 'unknown', typeName: 'UpdateUser' }, notes: ['Body type UpdateUser was not found in this file; staged {}.']
      },
      { method: 'PATCH', path: '/api/users/{id}', handler: 'patch', pathParams: ['id'], query: [], body: { kind: 'none' }, notes: [] },
      { method: 'DELETE', path: '/api/users/{id}', handler: 'remove', pathParams: ['id'], query: [], body: { kind: 'none' }, notes: [] }
    ]));
    assert.strictEqual(routes[0].framework, 'spring');
    assert.strictEqual(routes[0].file, USER_CONTROLLER);
  });

  await test('Spring: RequestMapping value/path/method forms, method arrays, no method, path arrays, bare mapping', () => {
    const text = [
      '@RestController',
      '@RequestMapping(path = "/v1")',
      'class OrderController {',
      '  @RequestMapping(value = "/orders", method = RequestMethod.GET)',
      '  List<Order> list() { return null; }',
      '',
      '  @RequestMapping(value = "/orders/{orderId}", method = {RequestMethod.PUT, RequestMethod.PATCH})',
      '  Order save(@PathVariable String orderId) { return null; }',
      '',
      '  @RequestMapping("/ping")',
      '  String ping() { return "ok"; }',
      '',
      '  @GetMapping({"/a", "/b"})',
      '  String twin() { return ""; }',
      '',
      '  @GetMapping',
      '  String root() { return ""; }',
      '}'
    ].join('\n');
    const routes = parseSpringRoutes(text, 'src/OrderController.java');
    assert.deepStrictEqual(routes.map(r => [r.method, r.path, r.handler, r.notes]), [
      ['GET', '/v1/orders', 'list', []],
      ['PUT', '/v1/orders/{orderId}', 'save', []],
      ['PATCH', '/v1/orders/{orderId}', 'save', []],
      ['GET', '/v1/ping', 'ping', ['@RequestMapping without method matches every method; staged as GET.']],
      ['GET', '/v1/a', 'twin', []],
      ['GET', '/v1/b', 'twin', []],
      ['GET', '/v1', 'root', []]
    ]);
  });

  await test('Spring: PathVariable is a path param; RequestParam is a query param with required flags', () => {
    const text = [
      '@RestController',
      'public class SearchController {',
      '  @GetMapping("/search/{scope}")',
      '  public List<Hit> search(',
      '      @PathVariable("scope") String scope,',
      '      @RequestParam String q,',
      '      @RequestParam("sort") String order,',
      '      @RequestParam(value = "page", defaultValue = "1") int page,',
      '      @RequestParam(name = "size", required = false) Integer size) {',
      '    return null;',
      '  }',
      '}'
    ].join('\n');
    assert.deepStrictEqual(plain(parseSpringRoutes(text, 'src/SearchController.java').map(shape)), plain([{
      method: 'GET', path: '/search/{scope}', handler: 'search', pathParams: ['scope'],
      query: [
        { name: 'q', required: true }, { name: 'sort', required: true },
        { name: 'page', required: false }, { name: 'size', required: false }
      ],
      body: { kind: 'none' }, notes: []
    }]));
  });

  await test('Spring: RequestBody record components become body fields', () => {
    const text = [
      '@RestController',
      '@RequestMapping("/orders")',
      'public class OrderController {',
      '  public record OrderRequest(String sku, long quantity, Boolean gift, java.util.List<String> notes) {}',
      '',
      '  @PostMapping',
      '  public Order place(@Valid @RequestBody OrderRequest request) { return null; }',
      '}'
    ].join('\n');
    assert.deepStrictEqual(plain(parseSpringRoutes(text, 'src/OrderController.java').map(shape)), plain([{
      method: 'POST', path: '/orders', handler: 'place', pathParams: [], query: [],
      body: {
        kind: 'fields', typeName: 'OrderRequest',
        fields: [{ name: 'sku', type: 'string' }, { name: 'quantity', type: 'number' }, { name: 'gift', type: 'boolean' }, { name: 'notes', type: 'array' }]
      },
      notes: []
    }]));
  });

  await test('Spring: a POST without RequestBody has no body', () => {
    const text = [
      '@RestController',
      'class ActivationController {',
      '  @PostMapping("/users/{id}/activate")',
      '  public void activate(@PathVariable Long id) { }',
      '}'
    ].join('\n');
    const routes = parseSpringRoutes(text, 'src/ActivationController.java');
    assert.deepStrictEqual(plain(routes.map(r => r.body)), [{ kind: 'none' }]);
    assert.deepStrictEqual(routes.map(r => r.path), ['/users/{id}/activate']);
  });

  // ---------- Express ----------

  await test('Express: methods, :id params, same-file router mount, and unmounted router note', () => {
    const routes = parseExpressRoutes(EXPRESS_APP, 'src/app.js');
    assert.deepStrictEqual(plain(routes.map(shape)), plain([
      { method: 'GET', path: '/health', handler: undefined, pathParams: [], query: [], body: { kind: 'none' }, notes: [] },
      { method: 'GET', path: '/api/users/:id', handler: undefined, pathParams: ['id'], query: [], body: { kind: 'none' }, notes: [] },
      {
        method: 'POST', path: '/api/users', handler: undefined, pathParams: [], query: [],
        body: { kind: 'fields', fields: [{ name: 'name', type: 'string' }, { name: 'email', type: 'string' }, { name: 'age', type: 'string' }] },
        notes: []
      },
      {
        method: 'PUT', path: '/api/users/:id', handler: undefined, pathParams: ['id'], query: [],
        body: { kind: 'fields', fields: [{ name: 'name', type: 'string' }] }, notes: []
      },
      { method: 'PATCH', path: '/api/users/:id', handler: undefined, pathParams: ['id'], query: [], body: { kind: 'unknown' }, notes: [] },
      { method: 'DELETE', path: '/api/users/:id', handler: undefined, pathParams: ['id'], query: [], body: { kind: 'none' }, notes: [] },
      {
        method: 'GET', path: '/api/search', handler: undefined, pathParams: [],
        query: [{ name: 'q', required: false }, { name: 'page', required: false }, { name: 'limit', required: false }],
        body: { kind: 'none' }, notes: []
      },
      {
        method: 'GET', path: '/stats', handler: undefined, pathParams: [], query: [], body: { kind: 'none' },
        notes: ['Router "admin" is not mounted in this file; path is relative to its mount point.']
      }
    ]));
    assert.strictEqual(routes[0].framework, 'express');
  });

  await test('Express: Router() without a same-file mount is not guessed', () => {
    const text = [
      "const { Router } = require('express');",
      'const router = Router();',
      "router.get('/users/:id', (req, res) => res.json({}));",
      'module.exports = router;'
    ].join('\n');
    assert.deepStrictEqual(plain(parseExpressRoutes(text, 'src/users.ts').map(shape)), plain([{
      method: 'GET', path: '/users/:id', handler: undefined, pathParams: ['id'], query: [], body: { kind: 'none' },
      notes: ['Router "router" is not mounted in this file; path is relative to its mount point.']
    }]));
  });

  await test('Express: client calls such as axios.get are not routes', () => {
    const text = [
      "import axios from 'axios';",
      "export const getUser = (id: string) => axios.get('/users/' + id);",
      "export const save = () => http.post('/users', {});"
    ].join('\n');
    assert.deepStrictEqual(parseExpressRoutes(text, 'src/client.ts'), []);
    assert.strictEqual(detectFramework('src/client.ts', text), undefined);
    assert.strictEqual(detectFramework('src/app.js', EXPRESS_APP), 'express');
  });

  // ---------- FastAPI ----------

  await test('FastAPI: decorators, APIRouter prefix, path params, query params, and body models', () => {
    const routes = parseFastApiRoutes(FASTAPI_APP, 'app/main.py');
    assert.deepStrictEqual(plain(routes.map(shape)), plain([
      {
        method: 'GET', path: '/users/{user_id}', handler: 'get_user', pathParams: ['user_id'],
        query: [{ name: 'verbose', required: false }], body: { kind: 'none' }, notes: []
      },
      {
        method: 'GET', path: '/api/items', handler: 'list_items', pathParams: [],
        query: [
          { name: 'sort', required: true }, { name: 'q', required: true },
          { name: 'limit', required: false }, { name: 'offset', required: false }
        ],
        body: { kind: 'none' }, notes: []
      },
      {
        method: 'POST', path: '/api/items', handler: 'create_item', pathParams: [], query: [],
        body: {
          kind: 'fields', typeName: 'Item',
          fields: [
            { name: 'name', type: 'string' }, { name: 'price', type: 'number' }, { name: 'in_stock', type: 'boolean' },
            { name: 'tags', type: 'array' }, { name: 'meta', type: 'object' }
          ]
        },
        notes: []
      },
      {
        method: 'PUT', path: '/api/items/{item_id}', handler: 'replace_item', pathParams: ['item_id'], query: [],
        body: { kind: 'unknown', typeName: 'ItemIn' }, notes: ['Body type ItemIn was not found in this file; staged {}.']
      },
      { method: 'PATCH', path: '/api/items/{item_id}', handler: 'patch_item', pathParams: ['item_id'], query: [], body: { kind: 'none' }, notes: [] },
      { method: 'DELETE', path: '/api/items/{item_id}', handler: 'delete_item', pathParams: ['item_id'], query: [], body: { kind: 'none' }, notes: [] },
      { method: 'GET', path: '/files/{file_path:path}', handler: 'read_file', pathParams: ['file_path'], query: [], body: { kind: 'none' }, notes: [] }
    ]));
    assert.strictEqual(routes[0].framework, 'fastapi');
    assert.strictEqual(detectFramework('app/main.py', FASTAPI_APP), 'fastapi');
    assert.strictEqual(detectFramework(USER_CONTROLLER, SPRING_USERS), 'spring');
  });

  // ---------- change detection ----------

  await test('changed handler is emitted as changed; unchanged route in context is not emitted', () => {
    const diff = joinDiffs(fileDiff('src/routes/users.js', 'src/routes/users.js', [hunk(1, 1, [
      " const express = require('express');",
      ' const router = express.Router();',
      ' ',
      " router.post('/users', (req, res) => {",
      '-  const name = req.body.name;',
      '-  res.json({ name });',
      '+  const name = req.body.name;',
      '+  const email = req.body.email;',
      '+  const notify = req.query.notify;',
      '+  res.json({ name, email, notify });',
      ' });',
      " router.get('/users/:id', (req, res) => res.json({}));",
      " app.use('/api', router);"
    ])]));
    const detected = detectRouteChanges(parseUnifiedDiff(diff));
    assert.strictEqual(detected.changes.length, 1);
    const change = detected.changes[0];
    assert.strictEqual(change.kind, 'changed');
    assert.strictEqual(change.route.method, 'POST');
    assert.strictEqual(change.route.path, '/api/users');
    assert.deepStrictEqual(plain(change.route.body), { kind: 'fields', fields: [{ name: 'name', type: 'string' }, { name: 'email', type: 'string' }] });
    assert.deepStrictEqual(change.route.query, [{ name: 'notify', required: false }]);
    assert.deepStrictEqual(plain(change.previous?.body), { kind: 'fields', fields: [{ name: 'name', type: 'string' }] });
    assert.deepStrictEqual(detected.deleted, []);
    assert.deepStrictEqual(detected.skipped, []);
  });

  await test('a comment-only edit next to routes yields no route changes', () => {
    const diff = joinDiffs(fileDiff(USER_CONTROLLER, USER_CONTROLLER, [hunk(1, 1, [
      ' @RestController',
      ' @RequestMapping("/api")',
      ' public class UserController {',
      '-  // old comment',
      '+  // new comment',
      '   @GetMapping("/users/{id}")',
      '   public User getUser(@PathVariable Long id) { return null; }',
      ' }'
    ])]));
    const detected = detectRouteChanges(parseUnifiedDiff(diff));
    assert.deepStrictEqual(detected, { changes: [], deleted: [], skipped: [] });
    const result = draftRequestsFromDiff({ diff, collection: collectionOf([]) });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.message, 'No route changes found.');
    assert.strictEqual(result.bundle, undefined);
  });

  await test('full sources give the class prefix that lies outside the hunk', () => {
    const before = [
      '@RestController',
      '@RequestMapping("/api")',
      'public class UserController {',
      '  // lookup',
      '  @GetMapping("/users/{id}")',
      '  public User getUser(@PathVariable Long id) { return null; }',
      '',
      '  @DeleteMapping("/users/{id}")',
      '  public void remove(@PathVariable Long id) { }',
      '}'
    ].join('\n');
    const after = before.replace('@GetMapping("/users/{id}")', '@GetMapping("/people/{id}")');
    const diff = joinDiffs(fileDiff(USER_CONTROLLER, USER_CONTROLLER, [hunk(4, 4, [
      '   // lookup',
      '-  @GetMapping("/users/{id}")',
      '+  @GetMapping("/people/{id}")',
      '   public User getUser(@PathVariable Long id) { return null; }'
    ])]));
    const bare = detectRouteChanges(parseUnifiedDiff(diff));
    assert.deepStrictEqual(bare.changes.map(c => [c.kind, c.route.path, c.previous?.path]), [['changed', '/people/{id}', '/users/{id}']]);
    const full = detectRouteChanges(parseUnifiedDiff(diff), { [USER_CONTROLLER]: { old: before, new: after } });
    assert.deepStrictEqual(full.changes.map(c => [c.kind, c.route.path, c.previous?.path]), [['changed', '/api/people/{id}', '/api/users/{id}']]);
    assert.deepStrictEqual(full.deleted, []);
  });

  // ---------- draftRequestsFromDiff ----------

  await test('empty diff stages nothing and does not call stageDraft', async () => {
    const h = await harness();
    const col = await h.store.addCollection('Local');
    const before = fs.readFileSync(h.file);
    let calls = 0;
    const result = draftRequestsFromDiff({
      diff: '',
      collection: h.store.findCollection(col.id)!,
      bridge: { stageDraft: (raw: unknown) => { calls += 1; return h.bridge.stageDraft(raw); } }
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.message, 'No route changes found.');
    assert.deepStrictEqual(result.staged, []);
    assert.deepStrictEqual(result.skipped, []);
    assert.deepStrictEqual(result.deleted, []);
    assert.strictEqual(result.truncated, 0);
    assert.strictEqual(result.bundle, undefined);
    assert.strictEqual(result.stage, undefined);
    assert.strictEqual(calls, 0);
    assert.strictEqual(h.bridge.latestDraftId(), undefined);
    assert.deepStrictEqual(fs.readFileSync(h.file), before);
  });

  await test('Spring routes become add cases with {{baseUrl}} input, or an update for the saved match', () => {
    const col = collectionOf([savedRequest({ id: 'req_get', name: 'Get user', method: 'GET', url: 'http://localhost:8080/api/users/{{id}}/' })]);
    const result = draftRequestsFromDiff({ diff: joinDiffs(addedFile(USER_CONTROLLER, SPRING_USERS)), collection: col });
    const src = `Source: ${USER_CONTROLLER} (spring, added)`;
    assert.strictEqual(result.ok, true, result.message);
    assert.ok(result.bundle, 'bundle');
    const bundle = result.bundle!;
    assert.strictEqual(bundle.schemaVersion, 'puffin.draftBundle.v1');
    assert.strictEqual(bundle.bundleId, 'puffin-route-diff');
    assert.deepStrictEqual(bundle.targetCollection, { id: col.id });
    assert.strictEqual(bundle.baseRevision, collectionRevision(col));
    assert.deepStrictEqual(bundle.inputs, [{
      key: 'baseUrl', label: 'Base URL', description: 'Origin of the changed service, e.g. http://localhost:8080.', required: true, secret: false
    }]);
    assert.deepStrictEqual(bundle.cases, [
      {
        caseKey: 'get-api-users-id', name: 'Get user', operation: 'update', existingRequestId: 'req_get',
        method: 'GET', url: 'http://localhost:8080/api/users/{{id}}', notes: src
      },
      {
        caseKey: 'get-api-users', name: 'GET /api/users', operation: 'add', method: 'GET', path: '/api/users', baseUrlInput: 'baseUrl',
        query: [{ key: 'q', value: '', enabled: true }, { key: 'page_size', value: '', enabled: false }], notes: src
      },
      {
        caseKey: 'post-api-users', name: 'POST /api/users', operation: 'add', method: 'POST', path: '/api/users', baseUrlInput: 'baseUrl',
        body: { mode: 'json', text: '{\n  "name": "",\n  "age": 0,\n  "active": true,\n  "tags": []\n}' },
        notes: `${src}\nSuggested example: {"name":"example","age":0,"active":true,"tags":[]}`
      },
      {
        caseKey: 'put-api-users-id', name: 'PUT /api/users/{{id}}', operation: 'add', method: 'PUT', path: '/api/users/{{id}}', baseUrlInput: 'baseUrl',
        body: { mode: 'json', text: '{}' }, notes: `${src}\nBody type UpdateUser was not found in this file; staged {}.`
      },
      {
        caseKey: 'patch-api-users-id', name: 'PATCH /api/users/{{id}}', operation: 'add', method: 'PATCH', path: '/api/users/{{id}}',
        baseUrlInput: 'baseUrl', notes: src
      },
      {
        caseKey: 'delete-api-users-id', name: 'DELETE /api/users/{{id}}', operation: 'add', method: 'DELETE', path: '/api/users/{{id}}',
        baseUrlInput: 'baseUrl', notes: src
      }
    ]);
    assert.deepStrictEqual(result.staged.map(s => [s.caseKey, s.operation, s.existingRequestId ?? null, s.change, s.file]), [
      ['get-api-users-id', 'update', 'req_get', 'added', USER_CONTROLLER],
      ['get-api-users', 'add', null, 'added', USER_CONTROLLER],
      ['post-api-users', 'add', null, 'added', USER_CONTROLLER],
      ['put-api-users-id', 'add', null, 'added', USER_CONTROLLER],
      ['patch-api-users-id', 'add', null, 'added', USER_CONTROLLER],
      ['delete-api-users-id', 'add', null, 'added', USER_CONTROLLER]
    ]);
  });

  await test('generated bundle passes the draft validator and never uses operation delete or approved', () => {
    const col = collectionOf([savedRequest({ id: 'req_get', name: 'Get user', method: 'GET', url: 'http://localhost:8080/api/users/{{id}}' })]);
    const diff = joinDiffs(addedFile(USER_CONTROLLER, SPRING_USERS), addedFile('src/app.js', EXPRESS_APP), addedFile('app/main.py', FASTAPI_APP));
    const result = draftRequestsFromDiff({ diff, collection: col });
    assert.ok(result.bundle, result.message);
    const validated = validateDraftBundle(result.bundle);
    assert.strictEqual(validated.ok, true, JSON.stringify(validated));
    const json = JSON.stringify(result.bundle);
    assert.strictEqual(/"approved"/i.test(json), false);
    assert.ok(result.bundle!.cases.every(c => c.operation === 'add' || c.operation === 'update'));
    assert.ok(result.bundle!.cases.some(c => c.method === 'DELETE' && c.operation === 'add'));
    assert.strictEqual(result.bundle!.cases.length, 21);
    assert.ok(result.bundle!.cases.every(c => /^[A-Za-z0-9_-]{1,80}$/.test(c.caseKey) && (c.notes || '').length <= 500));
  });

  await test('FastAPI drafts use {{param}} paths and query rows enabled by required', () => {
    const result = draftRequestsFromDiff({ diff: joinDiffs(addedFile('app/main.py', FASTAPI_APP)), collection: collectionOf([]) });
    const byKey = new Map((result.bundle?.cases || []).map(c => [c.caseKey, c]));
    assert.deepStrictEqual([...byKey.keys()], [
      'get-users-user-id', 'get-api-items', 'post-api-items', 'put-api-items-item-id',
      'patch-api-items-item-id', 'delete-api-items-item-id', 'get-files-file-path'
    ]);
    assert.deepStrictEqual(byKey.get('get-api-items')?.query, [
      { key: 'sort', value: '', enabled: true }, { key: 'q', value: '', enabled: true },
      { key: 'limit', value: '', enabled: false }, { key: 'offset', value: '', enabled: false }
    ]);
    assert.strictEqual(byKey.get('get-files-file-path')?.path, '/files/{{file_path}}');
    assert.deepStrictEqual(byKey.get('post-api-items')?.body, {
      mode: 'json', text: '{\n  "name": "",\n  "price": 0,\n  "in_stock": true,\n  "tags": [],\n  "meta": {}\n}'
    });
    assert.strictEqual(
      byKey.get('post-api-items')?.notes,
      'Source: app/main.py (fastapi, added)\nSuggested example: {"name":"example","price":0,"in_stock":true,"tags":[],"meta":{}}'
    );
    assert.strictEqual(byKey.get('patch-api-items-item-id')?.body, undefined);
  });

  await test('update keeps saved host, headers, auth, assertions, query values, and body values', () => {
    const saved = savedRequest({
      id: 'req_create', name: 'Create user', method: 'POST', url: '{{baseUrl}}/api/users?trace=1',
      headers: [{ key: 'X-Tenant', value: 'acme', enabled: true }],
      queryParams: [{ key: 'dryRun', value: 'true', enabled: true }],
      body: { mode: 'json', text: '{"name":"Ada","legacy":1}' },
      auth: { type: 'bearer', bearer: { token: '{{token}}' } },
      assertions: [{ status: 201, enabled: true }, { pointer: '/id', op: 'exists', enabled: true }, { status: 500, enabled: false }]
    });
    const source = [
      "const express = require('express');",
      'const router = express.Router();',
      "router.post('/users', (req, res) => {",
      '  const { name, email } = req.body;',
      '  if (req.query.notify) notify(name);',
      '  res.status(201).json({ name, email });',
      '});',
      "app.use('/api', router);"
    ].join('\n');
    const result = draftRequestsFromDiff({ diff: joinDiffs(addedFile('src/routes/users.js', source)), collection: collectionOf([saved]) });
    assert.deepStrictEqual(result.bundle?.cases, [{
      caseKey: 'post-api-users', name: 'Create user', operation: 'update', existingRequestId: 'req_create', method: 'POST',
      url: '{{baseUrl}}/api/users?trace=1',
      headers: [{ key: 'X-Tenant', value: 'acme', enabled: true }],
      query: [{ key: 'notify', value: '', enabled: false }, { key: 'dryRun', value: 'true', enabled: true }],
      body: { mode: 'json', text: '{\n  "name": "Ada",\n  "email": ""\n}' },
      authRef: 'request:req_create',
      expected: { status: [201], checks: [{ pointer: '/id', op: 'exists' }] },
      notes: 'Source: src/routes/users.js (express, added)\nSuggested example: {"name":"example","email":"example"}'
    }]);
    assert.strictEqual(result.bundle?.inputs, undefined);
  });

  await test('two saved requests for one endpoint each get an update with a unique case key', () => {
    const col = collectionOf([
      savedRequest({ id: 'req_a', name: 'User A', method: 'GET', url: '{{baseUrl}}/api/users/{{id}}' }),
      savedRequest({ id: 'req_b', name: 'User B', method: 'GET', url: 'http://localhost:8080/api/users/{{userId}}?verbose=1' }),
      savedRequest({ id: 'req_c', name: 'Post', method: 'POST', url: '{{baseUrl}}/api/users/{{id}}' }),
      savedRequest({ id: 'req_d', name: 'List', method: 'GET', url: '{{baseUrl}}/api/users' })
    ]);
    const source = [
      "const express = require('express');",
      'const router = express.Router();',
      "router.get('/users/:id', (req, res) => res.json({}));",
      "app.use('/api', router);"
    ].join('\n');
    const result = draftRequestsFromDiff({ diff: joinDiffs(addedFile('src/routes/users.js', source)), collection: col });
    assert.deepStrictEqual(plain(result.staged), [
      { caseKey: 'get-api-users-id-1', operation: 'update', method: 'GET', path: '/api/users/{{id}}', existingRequestId: 'req_a', file: 'src/routes/users.js', change: 'added' },
      { caseKey: 'get-api-users-id-2', operation: 'update', method: 'GET', path: '/api/users/{{id}}', existingRequestId: 'req_b', file: 'src/routes/users.js', change: 'added' }
    ]);
    assert.deepStrictEqual(result.bundle?.cases.map(c => [c.caseKey, c.name, c.url]), [
      ['get-api-users-id-1', 'User A', '{{baseUrl}}/api/users/{{id}}'],
      ['get-api-users-id-2', 'User B', 'http://localhost:8080/api/users/{{id}}?verbose=1']
    ]);
  });

  await test('case keys stay unique and within the schema limit', () => {
    const long = 'x'.repeat(100);
    const source = [
      "const express = require('express');",
      'const app = express();',
      "app.get('/a-b', (req, res) => res.end());",
      "app.get('/a/b', (req, res) => res.end());",
      `app.get('/${long}', (req, res) => res.end());`,
      "app.get('/', (req, res) => res.end());"
    ].join('\n');
    const result = draftRequestsFromDiff({ diff: joinDiffs(addedFile('src/app.js', source)), collection: collectionOf([]) });
    assert.deepStrictEqual(result.staged.map(s => s.caseKey), ['get-a-b', 'get-a-b-2', `get-${'x'.repeat(68)}`, 'get-root']);
  });

  await test('renamed Spring path or method pairs by handler and updates the request saved at the old route', () => {
    const col = collectionOf([
      savedRequest({ id: 'req_get', name: 'Get user', method: 'GET', url: '{{baseUrl}}/api/users/{{id}}' }),
      savedRequest({ id: 'req_search', name: 'Search users', method: 'GET', url: '{{baseUrl}}/api/users' })
    ]);
    const diff = joinDiffs(fileDiff(USER_CONTROLLER, USER_CONTROLLER, [hunk(1, 1, [
      ' @RestController',
      ' @RequestMapping("/api")',
      ' public class UserController {',
      '-  @GetMapping("/users/{id}")',
      '+  @GetMapping("/members/{id}")',
      '   public User getUser(@PathVariable Long id) { return null; }',
      ' ',
      '-  @GetMapping("/users")',
      '-  public List<User> search(@RequestParam String q) { return null; }',
      '+  @PostMapping("/users/search")',
      '+  public List<User> search(@RequestBody SearchQuery body) { return null; }',
      ' }'
    ])]));
    const result = draftRequestsFromDiff({ diff, collection: col });
    const src = `Source: ${USER_CONTROLLER} (spring, changed)`;
    assert.deepStrictEqual(result.bundle?.cases, [
      {
        caseKey: 'get-api-members-id', name: 'Get user', operation: 'update', existingRequestId: 'req_get',
        method: 'GET', url: '{{baseUrl}}/api/members/{{id}}', notes: src
      },
      {
        caseKey: 'post-api-users-search', name: 'Search users', operation: 'update', existingRequestId: 'req_search',
        method: 'POST', url: '{{baseUrl}}/api/users/search', body: { mode: 'json', text: '{}' },
        notes: `${src}\nBody type SearchQuery was not found in this file; staged {}.`
      }
    ]);
    assert.deepStrictEqual(result.deleted, []);
    assert.strictEqual(result.bundle?.inputs, undefined);
  });

  await test('deleted routes are reported, never staged as delete', () => {
    const file = 'src/routes/users.js';
    const mixed = joinDiffs(fileDiff(file, file, [hunk(1, 1, [
      " const express = require('express');",
      ' const router = express.Router();',
      " router.get('/users/:id', (req, res) => res.json({}));",
      "-router.delete('/users/:id', (req, res) => res.end());",
      "+router.post('/users/:id/archive', (req, res) => res.end());",
      " app.use('/api', router);"
    ])]));
    const result = draftRequestsFromDiff({ diff: mixed, collection: collectionOf([]) });
    assert.deepStrictEqual(result.deleted, [{ file, method: 'DELETE', path: '/api/users/:id' }]);
    assert.deepStrictEqual(plain(result.staged), [
      { caseKey: 'post-api-users-id-archive', operation: 'add', method: 'POST', path: '/api/users/{{id}}/archive', file, change: 'added' }
    ]);
    assert.deepStrictEqual(result.bundle?.cases.map(c => [c.method, c.operation, c.body]), [['POST', 'add', { mode: 'json', text: '{}' }]]);

    const onlyDeleted = joinDiffs(fileDiff(file, file, [hunk(1, 1, [
      " const express = require('express');",
      ' const router = express.Router();',
      "-router.delete('/users/:id', (req, res) => res.end());",
      " app.use('/api', router);"
    ])]));
    let calls = 0;
    const none = draftRequestsFromDiff({
      diff: onlyDeleted, collection: collectionOf([]), bridge: { stageDraft: () => { calls += 1; return { ok: true }; } }
    });
    assert.strictEqual(none.ok, true);
    assert.strictEqual(none.message, 'No added or changed routes. Deleted routes are reported, not staged.');
    assert.deepStrictEqual(none.deleted, [{ file, method: 'DELETE', path: '/api/users/:id' }]);
    assert.strictEqual(none.bundle, undefined);
    assert.strictEqual(calls, 0);
  });

  await test('unknown-framework files are skipped by name while known files still stage', () => {
    const diff = joinDiffs(
      fileDiff('README.md', 'README.md', [hunk(1, 1, ['-# Old', '+# New'])]),
      addedFile('src/client.ts', "import axios from 'axios';\nexport const getUser = (id: string) => axios.get('/users/' + id);"),
      [
        'diff --git a/media/logo.png b/media/logo.png',
        'index 7777777..8888888 100644',
        'Binary files a/media/logo.png and b/media/logo.png differ'
      ].join('\n'),
      addedFile('src/main/java/com/acme/UserService.java', 'public class UserService {\n  void x() {}\n}'),
      addedFile('src/routes/health.js', "const express = require('express');\nconst app = express();\napp.get('/health', (req, res) => res.send('ok'));")
    );
    const result = draftRequestsFromDiff({ diff, collection: collectionOf([]) });
    assert.strictEqual(result.ok, true, result.message);
    assert.deepStrictEqual(result.skipped, [
      { file: 'README.md', reason: 'unknown-framework', message: `README.md: unknown-framework ${UNKNOWN}` },
      { file: 'src/client.ts', reason: 'unknown-framework', message: `src/client.ts: unknown-framework ${UNKNOWN}` },
      { file: 'media/logo.png', reason: 'unknown-framework', message: `media/logo.png: unknown-framework ${UNKNOWN}` },
      {
        file: 'src/main/java/com/acme/UserService.java', reason: 'unknown-framework',
        message: `src/main/java/com/acme/UserService.java: unknown-framework ${UNKNOWN}`
      }
    ]);
    assert.deepStrictEqual(plain(result.staged), [
      { caseKey: 'get-health', operation: 'add', method: 'GET', path: '/health', file: 'src/routes/health.js', change: 'added' }
    ]);
  });

  await test('more than 25 route cases stages the first 25 and reports the rest', () => {
    const lines = ["const express = require('express');", 'const app = express();'];
    for (let i = 0; i < 26; i++) lines.push(`app.get('/r${i}', (req, res) => res.end());`);
    const result = draftRequestsFromDiff({ diff: joinDiffs(addedFile('src/app.js', lines.join('\n'))), collection: collectionOf([]) });
    assert.strictEqual(result.truncated, 1);
    assert.strictEqual(result.bundle?.cases.length, 25);
    assert.deepStrictEqual(result.staged.map(s => s.caseKey), Array.from({ length: 25 }, (_, i) => `get-r${i}`));
  });

  await test('stages through AgentBridge.stageDraft without writing storage; review state shows the draft', async () => {
    const h = await harness();
    const col = await h.store.addCollection('Local');
    await h.store.addChild(col.root.id, savedRequest({ id: 'req_get', name: 'Get user', method: 'GET', url: 'http://localhost:3000/api/users/{{id}}' }));
    const before = fs.readFileSync(h.file);
    const source = [
      "const express = require('express');",
      'const app = express();',
      'const router = express.Router();',
      "router.get('/users/:id', (req, res) => res.json({ id: req.params.id }));",
      "router.post('/users', (req, res) => {",
      '  const name = req.body.name;',
      '  res.status(201).json({ name });',
      '});',
      "app.use('/api', router);"
    ].join('\n');
    const diff = joinDiffs(addedFile('src/routes/users.js', source));
    const run = (): DraftFromDiffResult => draftRequestsFromDiff({ diff, collection: h.store.findCollection(col.id)!, bridge: h.bridge });
    const result = run();
    assert.strictEqual(result.ok, true, result.message);
    const stage = result.stage as { ok: boolean; draftId: string; revision: number; caseKeys: string[]; unresolvedInputs: unknown[] };
    assert.strictEqual(stage.ok, true, JSON.stringify(stage));
    assert.ok(stage.draftId);
    assert.strictEqual(stage.revision, 1);
    assert.deepStrictEqual(stage.caseKeys, ['get-api-users-id', 'post-api-users']);
    assert.deepStrictEqual(stage.unresolvedInputs, [{ key: 'baseUrl', reason: 'required' }]);
    assert.deepStrictEqual(fs.readFileSync(h.file), before);
    assert.strictEqual(h.store.findCollection(col.id)!.root.children.length, 1);
    assert.strictEqual(h.sends, 0);
    assert.strictEqual(h.opened, 0);

    const state = await h.bridge.panelState(stage.draftId);
    const cases = state?.cases as { caseKey: string; method: string; url: string; bodyMode: string; bodyText: string; notes: string; savedUrl: string | null }[];
    assert.deepStrictEqual(cases.map(c => [c.caseKey, c.method, c.url, c.savedUrl]), [
      ['get-api-users-id', 'GET', 'http://localhost:3000/api/users/{{id}}', 'http://localhost:3000/api/users/{{id}}'],
      ['post-api-users', 'POST', '{{input.baseUrl}}/api/users', null]
    ]);
    assert.strictEqual(cases[1].bodyMode, 'json');
    assert.strictEqual(cases[1].bodyText, '{\n  "name": ""\n}');
    assert.strictEqual(cases[1].notes, 'Source: src/routes/users.js (express, added)\nSuggested example: {"name":"example"}');

    const again = run();
    const restaged = again.stage as { ok: boolean; draftId: string; revision: number };
    assert.strictEqual(restaged.ok, true);
    assert.strictEqual(restaged.draftId, stage.draftId);
    assert.strictEqual(restaged.revision, 2);
    assert.deepStrictEqual(fs.readFileSync(h.file), before);
  });

  // ---------- agent catalog ----------

  await test('package.json declares the draft-from-changes command and LM tool like the other puffin_* tools', () => {
    const root = path.join(__dirname, '..', '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      contributes: {
        commands: { command: string; title: string; category?: string }[];
        languageModelTools: {
          name: string; displayName: string; toolReferenceName: string; modelDescription: string; userDescription: string;
          inputSchema: { type: string; required?: string[]; properties: Record<string, { type: string; description?: string }> };
        }[];
      };
    };
    const command = pkg.contributes.commands.find(c => c.command === 'puffin.draftFromChanges');
    assert.deepStrictEqual(command && { command: command.command, title: command.title, category: command.category }, {
      command: 'puffin.draftFromChanges', title: 'Draft requests from changes', category: 'Puffin'
    });
    const tool = pkg.contributes.languageModelTools.find(t => t.name === 'puffin_draftFromChanges');
    assert.ok(tool, 'puffin_draftFromChanges missing');
    assert.strictEqual(tool!.displayName, 'Puffin: Draft requests from changes');
    assert.strictEqual(tool!.toolReferenceName, 'puffinDraftFromChanges');
    assert.ok(tool!.modelDescription.length > 20);
    assert.ok(tool!.userDescription.length > 5);
    assert.strictEqual(tool!.inputSchema.type, 'object');
    assert.deepStrictEqual(tool!.inputSchema.required ?? [], []);
    assert.deepStrictEqual(Object.keys(tool!.inputSchema.properties).sort(), ['collectionId', 'diff', 'refRange']);
    for (const key of ['collectionId', 'diff', 'refRange']) {
      assert.strictEqual(tool!.inputSchema.properties[key].type, 'string', key);
    }
    assert.strictEqual(/approved/i.test(JSON.stringify(tool!.inputSchema)), false);
    const lmTools = fs.readFileSync(path.join(root, 'src', 'agent', 'lmTools.ts'), 'utf8');
    const pkgRaw = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
      activationEvents: string[];
      contributes: {
        configuration: { properties: Record<string, { default?: unknown }> };
        languageModelTools: {
          name: string;
          canBeReferencedInPrompt?: boolean;
          icon?: string;
          userDescription?: string;
          modelDescription?: string;
          inputSchema?: { properties?: Record<string, unknown> };
        }[];
      };
    };
    assert.ok(pkgRaw.activationEvents.includes('onStartupFinished'));
    assert.strictEqual(pkgRaw.contributes.configuration.properties['puffin.agent.autoAllowLocalhost'].default, true);
    for (const declared of pkgRaw.contributes.languageModelTools) {
      assert.strictEqual(declared.canBeReferencedInPrompt, true, declared.name);
      assert.ok(declared.icon && declared.icon.startsWith('$('), `${declared.name} icon`);
      assert.ok(declared.userDescription && declared.userDescription.length > 5, declared.name);
      assert.ok(declared.modelDescription && declared.modelDescription.length > 40, declared.name);
      assert.ok(pkgRaw.activationEvents.includes(`onLanguageModelTool:${declared.name}`), declared.name);
      assert.ok(lmTools.includes(`registerTool('${declared.name}'`), `${declared.name} is not registered in lmTools.ts`);
    }
    const runTool = pkgRaw.contributes.languageModelTools.find(item => item.name === 'puffin_runRequest');
    assert.ok(runTool, 'puffin_runRequest missing');
    assert.deepStrictEqual(Object.keys(runTool!.inputSchema?.properties || {}).sort(), [
      'draftId', 'env', 'headers', 'id', 'pathParams', 'requestId', 'variables'
    ]);
    assert.ok(lmTools.includes('confirmationMessages'));
  });
}

// ---------- helpers ----------

function shape(r: RouteDef): Record<string, unknown> {
  return { method: r.method, path: r.path, handler: r.handler, pathParams: r.pathParams, query: r.query, body: r.body, notes: r.notes };
}

function plain<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}

function hunk(oldStart: number, newStart: number, lines: string[]): string {
  const oldCount = lines.filter(line => line[0] !== '+').length;
  const newCount = lines.filter(line => line[0] !== '-').length;
  return [`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...lines].join('\n');
}

function fileDiff(oldPath: string | null, newPath: string | null, hunks: string[]): string {
  const name = (newPath ?? oldPath)!;
  const head = [`diff --git a/${oldPath ?? name} b/${newPath ?? name}`];
  if (!oldPath) head.push('new file mode 100644');
  if (!newPath) head.push('deleted file mode 100644');
  head.push('index 1111111..2222222');
  head.push(oldPath ? `--- a/${oldPath}` : '--- /dev/null');
  head.push(newPath ? `+++ b/${newPath}` : '+++ /dev/null');
  return [...head, ...hunks].join('\n');
}

function addedFile(file: string, text: string): string {
  return fileDiff(null, file, [hunk(0, 1, text.split('\n').map(line => `+${line}`))]);
}

function joinDiffs(...parts: string[]): string {
  return `${parts.join('\n')}\n`;
}

function savedRequest(over: Partial<TLRequest> & { id: string; name: string; method: TLRequest['method']; url: string }): TLRequest {
  return { kind: 'request', headers: [], createdAt: now(), updatedAt: now(), ...over };
}

function collectionOf(requests: TLRequest[]): TLCollection {
  return {
    id: 'col_local',
    name: 'Local',
    root: { id: 'root_local', kind: 'folder', name: '__root__', children: requests },
    envIds: [],
    createdAt: 1,
    updatedAt: 1
  };
}

async function harness(): Promise<{ store: Store; file: string; bridge: AgentBridge; sends: number; opened: number }> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'puffin-route-draft-'));
  const file = path.join(dir, 'puffin-data.json');
  const store = new Store(new SingleFileAdapter(() => file));
  await store.load();
  const engine = new VarEngine(() => store.environments, async () => undefined, () => store.activeEnvironmentId);
  const state = { sends: 0, opened: 0 };
  const bridge = new AgentBridge({
    store,
    secretGet: async () => undefined,
    activeEnvironmentId: () => store.activeEnvironmentId,
    selectedCollectionId: () => store.collections[0]?.id ?? null,
    resolveVars: (col) => engine.resolve(col?.envIds ?? null),
    openReview: () => { state.opened += 1; },
    send: async () => {
      state.sends += 1;
      throw new Error('route drafts must not send');
    }
  });
  return {
    store,
    file,
    bridge,
    get sends() { return state.sends; },
    get opened() { return state.opened; }
  };
}