import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

import { tsImport } from 'tsx/esm/api';
import ts from 'typescript';

function fixture() {
  const tags = [];
  const pushes = [];
  const env = {
    DATABASE_URL: 'postgresql://localhost/fixture',
    PAYLOAD_SECRET: 'fixture',
    NODE_ENV: 'production',
    PUSHER_APP_ID: 'fixture',
    PUSHER_KEY: 'fixture',
    PUSHER_SECRET: 'fixture',
    PUSHER_CLUSTER: 'fixture',
  };
  const modules = {
    'node:crypto': createRequire(import.meta.url)('node:crypto'),
    'next/cache': { revalidateTag: (tag) => tags.push(tag) },
    '@/app/services/stock-recipients': {
      getStockSellerIds: async (id) => {
        assert.equal(id, 7);
        return Array.from({ length: 100 }, (_, index) => index + 100);
      },
    },
    '@/lib/pusher-server': {
      pusherServer: { trigger: (...args) => pushes.push(args) },
    },
  };
  function load(name) {
    const source = readFileSync(name.replace('@/', 'src/') + '.ts', 'utf8');
    const compiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    });
    const exports = {};
    runInNewContext(compiled.outputText, {
      URL,
      Response,
      Buffer,
      exports,
      process: { env },
      require(key) {
        if (!Object.hasOwn(modules, key)) throw new Error('Unexpected dependency: ' + key);
        return modules[key];
      },
    });
    modules[name] = exports;
    return exports;
  }
  load('@/lib/cache-tags');
  const signer = load('@/lib/stock-import-notify');
  load('@/lib/publish-stock-refresh');
  const { POST } = load('@/app/api/internal/stock-import/route');
  const target = {
    secret: env.PAYLOAD_SECRET,
    fingerprint: signer.databaseFingerprint(env.DATABASE_URL),
  };
  const request = () => POST({ headers: new Headers(signer.signedRefreshHeaders(target, 7)) });
  return { request, tags, pushes, env, POST, target };
}

test('sends an authenticated refresh over loopback and retries only the notification', async () => {
  const { notifyStockImport } = await tsImport('./stock-import-notify.ts', import.meta.url);
  const { POST, target, tags, pushes, env } = fixture();
  const statuses = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/internal/stock-import') {
      res.writeHead(404).end();
      return;
    }
    const result = await POST(new Request('http://127.0.0.1' + req.url, { method: req.method, headers: req.headers }));
    statuses.push(result.status);
    res.writeHead(result.status).end();
  });
  await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
  try {
    const notice = { ...target, ownerId: 7, origin: 'http://127.0.0.1:' + server.address().port };
    assert.equal(await notifyStockImport({ ...notice, secret: 'invalid' }), false);
    assert.equal(tags.length + pushes.length, 0);
    env.PUSHER_KEY = '';
    assert.equal(await notifyStockImport(notice), false);
    assert.equal(pushes.length, 0);
    assert.ok(tags.includes('products-7'));
    env.PUSHER_KEY = 'restored';
    assert.equal(await notifyStockImport(notice), true);
    assert.deepEqual(statuses, [401, 503, 204]);
    assert.equal(pushes.length, 2);
    assert.equal(pushes[0][0][0], 'private-owner-7');
    assert.equal(pushes[0][1], 'stock_adjusted');
    assert.equal(pushes[0][2].metadata.refreshCatalog, true);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test('refreshes the owner and batches only their sellers after invalidation', async () => {
  const { request, tags, pushes } = fixture();
  assert.equal((await request()).status, 204);
  assert.deepEqual(tags, ['products-7', 'sale-options-7', 'history-7', 'dashboard-7', 'product-demand-7']);
  assert.deepEqual(
    pushes.map(([channels]) => channels.length),
    [100, 1],
  );
  assert.equal(pushes[0][0][0], 'private-owner-7');
  assert.equal(pushes[1][0][0], 'private-seller-199');
  assert.equal(pushes[0][1], 'stock_adjusted');
  assert.equal(pushes[0][2].metadata.refreshCatalog, true);
});

test('a different database cannot trigger invalidation or Pusher', async () => {
  const { request, tags, pushes, env } = fixture();
  env.DATABASE_URL = 'postgresql://localhost/other';
  assert.equal((await request()).status, 401);
  assert.equal(tags.length + pushes.length, 0);
});

test('development refreshes the cache locally without sending a live broadcast', async () => {
  const { request, tags, pushes, env } = fixture();
  env.NODE_ENV = 'development';
  assert.equal((await request()).status, 204);
  assert.ok(tags.includes('products-7'));
  assert.equal(pushes.length, 0);
});

test('an unavailable production broadcaster leaves a retryable notice', async () => {
  const { request, tags, pushes, env } = fixture();
  env.PUSHER_KEY = '';
  assert.equal((await request()).status, 503);
  assert.ok(tags.includes('products-7'));
  env.PUSHER_KEY = 'restored';
  assert.equal((await request()).status, 204);
  assert.equal(pushes.length, 2);
});
