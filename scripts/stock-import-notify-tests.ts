import assert from 'node:assert/strict';
import { test } from 'node:test';

import { databaseFingerprint, signedRefreshHeaders, verifiedRefreshOwner } from '../src/lib/stock-import-notify';

import { notifyStockImport } from './stock-import-notify';

const target = {
  secret: 'test-fixture',
  fingerprint: databaseFingerprint('postgresql://localhost/isolated'),
  origin: 'http://localhost:3000',
  ownerId: 8,
};

test('refresh notices are bound to a tenant, a database and a short time window', () => {
  const time = Date.now();
  const headers = new Headers(signedRefreshHeaders(target, 8, time));
  assert.equal(verifiedRefreshOwner(headers, target, time), 8);
  assert.equal(verifiedRefreshOwner(headers, target, time + 60_001), null);
  assert.equal(verifiedRefreshOwner(headers, target, time - 60_001), null);
  assert.equal(verifiedRefreshOwner(headers, { ...target, secret: 'other' }), null);
  assert.equal(
    verifiedRefreshOwner(headers, {
      ...target,
      fingerprint: databaseFingerprint('postgresql://localhost/other'),
    }),
    null,
  );
  headers.set('x-stock-owner', '42');
  assert.equal(verifiedRefreshOwner(headers, target), null);
  assert.equal(verifiedRefreshOwner(new Headers(), target), null);
});

test('only configured HTTPS and loopback origins may receive a notice', async () => {
  let requests = 0;
  const send: typeof fetch = async () => {
    requests++;
    return new Response(null, { status: 204 });
  };
  for (const origin of [
    undefined,
    'http://app.example',
    'https://u:p@app.example',
    'https://app.example/a',
    'invalid',
  ]) {
    assert.equal(await notifyStockImport({ ...target, origin }, send), false);
  }
  assert.equal(requests, 0);
  assert.equal(await notifyStockImport({ ...target, origin: 'https://app.example' }, send), true);
});

test('a failed notice can be retried with only the signed metadata', async () => {
  const requests: Request[] = [];
  const send: typeof fetch = async (url, options) => {
    requests.push(new Request(url, options));
    if (requests.length === 1) throw new Error('offline');
    return new Response(null, { status: requests.length === 2 ? 503 : 204 });
  };
  assert.equal(await notifyStockImport(target, send), false);
  assert.equal(await notifyStockImport(target, send), false);
  assert.equal(await notifyStockImport(target, send), true);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(request.url, 'http://localhost:3000/api/internal/stock-import');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.equal(request.body, null);
    assert.equal(verifiedRefreshOwner(request.headers, target), 8);
    assert.ok(!JSON.stringify([...request.headers]).includes(target.secret));
  }
});
