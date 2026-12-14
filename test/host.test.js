import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// The plugin reads DSH_HOME/DSH_PROFILE when it activates, not at import time.
process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dpb-host-'));
process.env.DSH_PROFILE = 'test';

const { apply } = await import('../index.js');

/** A route handler that echoes the request line it received. */
function echoRoute(payload) {
  return async (req, res, peer) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ...payload,
      url: req.url,
      method: req.method,
      peer: peer?.principal?.kind ?? null,
    }));
  };
}

/** A route handler that echoes a raw request body. */
function bodyRoute() {
  return async (req, res) => {
    const chunks = [];
    await new Promise((resolve, reject) => {
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', resolve);
      req.on('error', reject);
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: req.url, method: req.method, body: Buffer.concat(chunks).toString('utf8') }));
  };
}

/** Each fake host gets its own profile so config never leaks between tests. */
let profileCounter = 0;

/** Build the smallest context the bridge actually touches. */
function fakeHost(options = {}) {
  if (options.profileEnv === null) delete process.env.DSH_PROFILE;
  else {
    profileCounter += 1;
    process.env.DSH_PROFILE = options.profileEnv ?? `test-${profileCounter}`;
  }
  const descriptors = new Map();
  const calls = [];
  const peers = [];
  const routes = [];
  const exact = new Map();
  const prefixes = new Map();
  const add = (descriptor) => descriptors.set(descriptor.id.slice(descriptor.id.indexOf('#') + 1), descriptor);
  const seed = (route) => (route.kind === 'exact' ? exact : prefixes).set(route.path, route);
  seed({ kind: 'exact', path: '/dsh-session-manager/stats', handler: echoRoute({ source: 'session-stats' }) });
  seed({ kind: 'exact', path: '/dsh-session-manager/delete', handler: bodyRoute() });
  seed({ kind: 'prefix', path: '/mcp-manager-plus', handler: echoRoute({ source: 'mcp' }) });
  seed({ kind: 'exact', path: '/dsh-whale/balance.json', handler: echoRoute({ source: 'whale' }) });
  for (const route of options.extraRoutes ?? []) seed(route);

  add({
    id: '@scope/plugin#things/list',
    namespace: 'things',
    method: 'list',
    scope: { context: 'agent', wire: 'agentId' },
    parameters: [
      {
        name: 'agent',
        wire: 'agentId',
        source: 'lookup',
        lookup: 'agent',
        acceptsUndefined: true,
        codec: { mode: 'strict', strictCodec: { jsonSchema: { type: 'string' } } },
      },
      {
        name: 'limit',
        wire: 'limit',
        source: 'json',
        codec: { mode: 'strict', jsonSchema: { type: 'integer' } },
      },
    ],
    result: { mode: 'strict', strictCodec: { jsonSchema: { type: 'object' } } },
  });
  add({
    id: '@scope/plugin#things/watch',
    namespace: 'things',
    method: 'watch',
    mode: 'stream',
    parameters: [],
    result: { mode: 'strict', strictCodec: { jsonSchema: { type: 'string' } } },
  });
  add({
    id: '@scope/other#other/ping',
    namespace: 'other',
    method: 'ping',
    parameters: [],
    result: { mode: 'strict', strictCodec: { jsonSchema: { type: 'string' } } },
  });

  const entry = (id, name, phase = 'active') => ({
    id,
    options: { id, name },
    ctx: { baseUrl: 'file:///tmp/' },
    fiber: { state: phase },
    disabled: false,
  });

  const ctx = {
    baseUrl: options.baseUrl ?? 'file:///tmp/',
    logger: { info() {}, warn() {} },
    effect(fn) {
      return fn();
    },
    inject(_names, callback) {
      callback(ctx);
      return () => {};
    },
    get() {
      return undefined;
    },
    webServer: {
      port: 3080,
      exact,
      prefixes,
      register(route) {
        routes.push(route);
        const table = route.kind === 'exact' ? exact : prefixes;
        table.set(route.path, route);
        return () => table.delete(route.path);
      },
      getOrigin() {
        return 'http://127.0.0.1:3080';
      },
    },
    typert: {
      local: {
        list: () => [...descriptors.values()],
        get: (endpoint) => descriptors.get(endpoint),
      },
    },
    typertGateway: {
      async invoke(request) {
        calls.push(request);
        if (request.args.limit === 99) {
          const failure = new Error('limit is not usable');
          failure.code = 'gateway/arguments-invalid';
          throw failure;
        }
        return { rows: [{ id: request.args.limit ?? 0 }], peer: request.peer.principal.kind };
      },
    },
    connection: {
      createPeer(options) {
        const peer = { principal: options.principal, async dispose() {} };
        peers.push(peer);
        return peer;
      },
    },
    loader: {
      entries: function* () {
        yield entry('plugin', '@scope/plugin');
        yield entry('other', '@scope/other');
        yield entry('session-manager', 'dsh-session-manager');
        yield entry('mcp-manager', 'dsh-mcp-manager-plus');
        yield entry('whale', 'dsh-whale-widget');
        yield { options: { group: true }, ctx: {}, fiber: { state: 'active' } };
      },
    },
    tools: {
      schemas: () => [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }],
      get: (name) => (name === 'read' ? { name } : undefined),
      async execute(input) {
        calls.push({ tool: input.name, args: input.arguments, agent: input.agent?.id });
        return { isError: false, value: { content: 'hello' }, content: [{ type: 'text', text: 'hello' }] };
      },
    },
    agents: {
      list: () => [{ id: 'session-1', status: 'inactive', session: { header: { cwd: '/tmp' } } }],
      get: (id) => (id === 'session-1' ? { id: 'session-1', status: 'inactive', session: { header: { cwd: '/tmp' } } } : undefined),
    },
  };
  apply(ctx);
  assert.equal(routes.length, 1);
  assert.equal(routes[0].path, '/plugins-bridge');
  assert.equal(routes[0].kind, 'prefix');
  return { handler: routes[0].handler, route: routes[0], calls, peers, descriptors };
}

/** A stand-in IncomingMessage with an optionally scheduled body. */
function request({ method = 'GET', url = '/plugins-bridge/api/state', headers = {}, body, address = '127.0.0.1' } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.socket = { remoteAddress: address };
  req.destroy = () => {};
  queueMicrotask(() => {
    if (body !== undefined) req.emit('data', Buffer.from(body));
    req.emit('end');
  });
  return req;
}

/** A stand-in ServerResponse that captures the written JSON. */
function response() {
  const res = {
    status: 0,
    headers: {},
    body: '',
    writableEnded: false,
    destroyed: false,
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers;
    },
    end(body) {
      res.body += body ?? '';
      res.writableEnded = true;
    },
  };
  return res;
}

/** Run one request through the registered route and decode the response. */
async function call(handler, options) {
  const req = request(options);
  const res = response();
  const peer = 'peer' in options ? options.peer : { principal: { kind: 'owner' } };
  await handler(req, res, peer);
  let json;
  try {
    json = JSON.parse(res.body);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, json, body: res.body };
}

test('management state lists live descriptor packages', async () => {
  const { handler } = fakeHost();
  const result = await call(handler, {});
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.plugins.filter((row) => row.thirdParty).length, 5);
  const plugin = result.json.plugins.find((row) => row.package === '@scope/plugin');
  assert.equal(plugin.endpointCount, 2);
  assert.equal(plugin.streamCount, 1);
  assert.equal(plugin.selected, false);
  assert.equal(plugin.endpoints.find((endpoint) => endpoint.endpoint === 'things/list').requiresAgent, 'agentId');
  assert.equal(result.json.plugins.find((row) => row.package === '@scope/other').endpointCount, 1);
  assert.match(result.json.token, /^[0-9a-f]{48}$/u);
  assert.match(result.json.baseUrl, /\/plugins-bridge\/v1$/u);
  assert.equal(result.json.stats.apiPackages, 2);
  assert.deepEqual(result.json.stats.routeGroups, 3);
  assert.equal(result.json.stats.exposedRouteGroups, 0);
  assert.deepEqual(result.json.routes.map((group) => group.id), ['mcp-manager-plus', 'dsh-session-manager', 'dsh-whale']);
  assert.ok(result.json.routes.every((group) => group.thirdParty === true));
  const session = result.json.plugins.find((row) => row.package === 'dsh-session-manager');
  assert.equal(session.endpointCount, 0);
  assert.equal(session.httpRouteCount, 2);
  assert.equal(session.thirdParty, true);
  assert.equal(session.selected, false);
});

test('a corrupt config file is replaced by a valid default', async () => {
  const profile = `test-corrupt-${Date.now()}`;
  const dir = join(process.env.DSH_HOME, 'profiles', profile);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plugins-bridge.json'), '{ not json');
  const { handler } = fakeHost({ profileEnv: profile });
  const result = await call(handler, {});
  assert.equal(result.status, 200);
  assert.equal(result.json.enabled, true);
  const saved = JSON.parse(readFileSync(join(dir, 'plugins-bridge.json'), 'utf8'));
  assert.match(saved.token, /^[0-9a-f]{48}$/u);
});

test('profile is inferred from the Loader base URL when DSH_PROFILE is absent', async () => {
  const { handler } = fakeHost({
    profileEnv: null,
    baseUrl: 'file:///tmp/fake-home/.dsh/profiles/web/',
  });
  const result = await call(handler, {});
  assert.equal(result.json.profile, 'web');
  assert.match(result.json.configPath, /\/profiles\/web\/plugins-bridge\.json$/u);
});

test('route admission requires the owner browser session only for management paths', () => {
  const { route } = fakeHost();
  const policy = (path) => route.auth({ url: new URL(path, 'http://127.0.0.1:3080') });
  assert.equal(policy('/plugins-bridge/api/state'), 'required');
  assert.equal(policy('/plugins-bridge/api/config'), 'required');
  assert.equal(policy('/plugins-bridge/v1/plugins'), 'anonymous');
  assert.equal(policy('/plugins-bridge/v1/http/plugins-bridge/api/state'), 'anonymous');
});

test('management routes require the local owner peer', async () => {
  const { handler } = fakeHost();
  const missing = await call(handler, { peer: undefined });
  assert.equal(missing.status, 403);
  assert.equal(missing.json.error.code, 'owner-required');

  const viewer = await call(handler, { peer: { principal: { kind: 'share-viewer' } } });
  assert.equal(viewer.status, 403);
  assert.equal(viewer.json.error.code, 'owner-required');
});

test('non-loopback requests are refused before routing', async () => {
  const { handler } = fakeHost();
  const result = await call(handler, { address: '192.168.1.9' });
  assert.equal(result.status, 403);
  assert.equal(result.json.error.code, 'loopback-only');
});

test('health is public, data routes require the token', async () => {
  const { handler } = fakeHost();
  const health = await call(handler, { url: '/plugins-bridge/v1/health' });
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.enabled, true);
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(health.json.bridge.version, manifest.version);

  const denied = await call(handler, { url: '/plugins-bridge/v1/plugins' });
  assert.equal(denied.status, 401);
  assert.equal(denied.json.error.code, 'unauthorized');
  assert.match(denied.headers['www-authenticate'], /Bearer/u);
});

test('management config exposes a package and external calls reach the gateway', async () => {
  const { handler, calls } = fakeHost();
  const initial = await call(handler, {});
  const token = initial.json.token;

  const saved = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/api/config',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ exposedPackages: ['@scope/plugin'] }),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.exposedPackages, ['@scope/plugin']);

  const listed = await call(handler, {
    url: '/plugins-bridge/v1/plugins',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json.plugins.map((row) => row.package), ['@scope/plugin']);

  const invoked = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/v1/invoke',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ package: '@scope/plugin', endpoint: 'things/list', args: { limit: 3 } }),
  });
  assert.equal(invoked.status, 200);
  assert.deepEqual(invoked.json.result.rows, [{ id: 3 }]);
  assert.equal(invoked.json.result.peer, 'owner');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].namespace, 'things');
  assert.equal(calls[0].method, 'list');
  assert.deepEqual(calls[0].args, { limit: 3 });
});

test('unexposed packages, streams, and unknown endpoints are rejected', async () => {
  const { handler } = fakeHost();
  const initial = await call(handler, {});
  const token = initial.json.token;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const unexposed = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/v1/invoke',
    headers,
    body: JSON.stringify({ package: '@scope/plugin', endpoint: 'things/list', args: {} }),
  });
  assert.equal(unexposed.status, 403);
  assert.equal(unexposed.json.error.code, 'package-not-exposed');

  await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/api/config',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ exposedPackages: ['@scope/plugin'] }),
  });

  const stream = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/v1/invoke',
    headers,
    body: JSON.stringify({ package: '@scope/plugin', endpoint: 'things/watch', args: {} }),
  });
  assert.equal(stream.status, 501);
  assert.equal(stream.json.error.code, 'stream-unsupported');

  const unknown = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/v1/invoke',
    headers,
    body: JSON.stringify({ package: '@scope/plugin', endpoint: 'things/nope', args: {} }),
  });
  assert.equal(unknown.status, 404);
});

test('gateway validation failures keep their status class', async () => {
  const { handler } = fakeHost();
  const initial = await call(handler, {});
  const token = initial.json.token;
  await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/api/config',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ exposedPackages: ['@scope/plugin'] }),
  });
  const result = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/v1/invoke',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ package: '@scope/plugin', endpoint: 'things/list', args: { limit: 99 } }),
  });
  assert.equal(result.status, 400);
  assert.equal(result.json.error.code, 'gateway/arguments-invalid');
});

test('a unique exposed endpoint may omit its package', async () => {
  const { handler } = fakeHost();
  const initial = await call(handler, {});
  const token = initial.json.token;
  await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/api/config',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ exposedPackages: ['@scope/plugin'] }),
  });
  const result = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/v1/invoke',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint: 'things/list', args: {} }),
  });
  assert.equal(result.status, 200);
  assert.equal(result.json.package, '@scope/plugin');
});

test('exposed HTTP route groups are listed and proxied', async () => {
  const { handler } = fakeHost();
  const initial = await call(handler, {});
  const token = initial.json.token;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const saved = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/api/config',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ exposedRoutes: ['mcp-manager-plus', 'dsh-session-manager'] }),
  });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.exposedRoutes, ['mcp-manager-plus', 'dsh-session-manager']);
  assert.equal(saved.json.stats.exposedRouteGroups, 2);

  const listed = await call(handler, { url: '/plugins-bridge/v1/routes', headers });
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.json.routes.filter((group) => group.selected).map((group) => group.id),
    ['mcp-manager-plus', 'dsh-session-manager'],
  );
  assert.equal(listed.json.routes.length, 3);

  const prefixed = await call(handler, {
    url: '/plugins-bridge/v1/http/mcp-manager-plus/servers?lang=en',
    headers,
  });
  assert.equal(prefixed.status, 200);
  assert.equal(prefixed.json.source, 'mcp');
  assert.equal(prefixed.json.url, '/mcp-manager-plus/servers?lang=en');
  assert.equal(prefixed.json.peer, 'owner');

  const exact = await call(handler, { url: '/plugins-bridge/v1/http/dsh-session-manager/stats', headers });
  assert.equal(exact.status, 200);
  assert.equal(exact.json.source, 'session-stats');
  assert.equal(exact.json.url, '/dsh-session-manager/stats');
  assert.equal(exact.json.peer, 'owner');

  const withBody = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/v1/http/dsh-session-manager/delete',
    headers,
    body: '{"id":"session-1"}',
  });
  assert.equal(withBody.status, 200);
  assert.equal(withBody.json.url, '/dsh-session-manager/delete');
  assert.equal(withBody.json.body, '{"id":"session-1"}');
});

test('a target route that explicitly denies all requests stays denied', async () => {
  const { handler } = fakeHost({
    extraRoutes: [{
      kind: 'exact',
      path: '/dsh-session-manager/blocked',
      auth: 'deny',
      handler: echoRoute({ source: 'blocked' }),
    }],
  });
  const initial = await call(handler, {});
  const token = initial.json.token;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const saved = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/api/config',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ exposedRoutes: ['dsh-session-manager'] }),
  });
  assert.equal(saved.status, 200);

  const denied = await call(handler, {
    url: '/plugins-bridge/v1/http/dsh-session-manager/blocked',
    headers,
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error.code, 'route-denied');
});

test('unexposed routes, recursive routes, and missing route paths are rejected', async () => {
  const { handler } = fakeHost();
  const initial = await call(handler, {});
  const token = initial.json.token;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const unexposed = await call(handler, { url: '/plugins-bridge/v1/http/dsh-whale/balance.json', headers });
  assert.equal(unexposed.status, 403);
  assert.equal(unexposed.json.error.code, 'route-not-exposed');

  const recursive = await call(handler, { url: '/plugins-bridge/v1/http/plugins-bridge/api/state', headers });
  assert.equal(recursive.status, 403);
  assert.equal(recursive.json.error.code, 'recursive-route');

  const missing = await call(handler, { url: '/plugins-bridge/v1/http', headers });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.error.code, 'missing-route-path');

  const unauthenticated = await call(handler, { url: '/plugins-bridge/v1/routes' });
  assert.equal(unauthenticated.status, 401);
});

test('management writes reject cross-origin browsers and non-JSON bodies', async () => {
  const { handler } = fakeHost();
  const cross = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/api/config',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example', host: '127.0.0.1:3080' },
    body: '{}',
  });
  assert.equal(cross.status, 403);
  assert.equal(cross.json.error.code, 'cross-origin');

  const wrongType = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/api/config',
    headers: { 'content-type': 'text/plain' },
    body: '{}',
  });
  assert.equal(wrongType.status, 415);
});

test('agent tools stay closed until enabled, then execute', async () => {
  const { handler, calls } = fakeHost();
  const initial = await call(handler, {});
  const token = initial.json.token;
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const denied = await call(handler, { url: '/plugins-bridge/v1/tools', headers });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.error.code, 'tools-not-exposed');

  await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/api/config',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ exposeTools: true }),
  });

  const listed = await call(handler, { url: '/plugins-bridge/v1/tools', headers });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json.tools.map((tool) => tool.name), ['read']);

  const invoked = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/v1/tools/invoke',
    headers,
    body: JSON.stringify({ name: 'read', arguments: { path: '/tmp/x' }, agentId: 'session-1' }),
  });
  assert.equal(invoked.status, 200);
  assert.equal(invoked.json.ok, true);
  assert.deepEqual(invoked.json.value, { content: 'hello' });
  assert.deepEqual(calls.at(-1), { tool: 'read', args: { path: '/tmp/x' }, agent: 'session-1' });

  const unknownAgent = await call(handler, {
    method: 'POST',
    url: '/plugins-bridge/v1/tools/invoke',
    headers,
    body: JSON.stringify({ name: 'read', arguments: {}, agentId: 'missing' }),
  });
  assert.equal(unknownAgent.status, 404);
  assert.equal(unknownAgent.json.error.code, 'unknown-agent');
});

test('method mismatches and unknown routes answer 405 and 404', async () => {
  const { handler } = fakeHost();
  const mismatch = await call(handler, { method: 'POST', url: '/plugins-bridge/api/state', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(mismatch.status, 405);
  assert.equal(mismatch.headers.allow, 'GET');

  const missing = await call(handler, { url: '/plugins-bridge/api/nope' });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'not-found');
});

test('management detail returns full parameter schemas', async () => {
  const { handler } = fakeHost();
  const detail = await call(handler, {
    url: '/plugins-bridge/api/plugin?package=' + encodeURIComponent('@scope/plugin'),
  });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.package, '@scope/plugin');
  const endpoint = detail.json.endpoints.find((entry) => entry.endpoint === 'things/list');
  assert.equal(endpoint.parameters[1].wire, 'limit');
  assert.deepEqual(endpoint.parameters[1].schema, { type: 'integer' });
  assert.deepEqual(endpoint.result.schema, { type: 'object' });
});
