import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

import { Client } from 'pg';
import { tsImport } from 'tsx/esm/api';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const { drizzle } = require(
  require.resolve('drizzle-orm/node-postgres', { paths: [require.resolve('@payloadcms/db-postgres')] }),
);
const locks = await tsImport('../src/lib/stock-locks.ts', import.meta.url);
const money = await tsImport('../src/lib/money.ts', import.meta.url);
const host = '127.0.0.1';
const bin = process.argv[2];
assert.ok(bin, 'Usage: node scripts/check-stock-postgres.mjs PATH_TO_POSTGRES_BIN');

async function freePort() {
  const server = createServer();
  await new Promise((done, fail) => server.once('error', fail).listen(0, host, done));
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
}

async function isolatedCluster(check) {
  const port = await freePort();
  const password = randomBytes(32).toString('hex');
  const root = realpathSync(tmpdir());
  const temp = mkdtempSync(join(root, 'flowy-inventory-'));
  const cluster = join(temp, 'data');
  const pwfile = join(temp, 'password');
  const clients = [];
  const command = (file, ...args) =>
    execFileSync(resolve(bin, file + (process.platform === 'win32' ? '.exe' : '')), args, {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 120000,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PG|DATABASE_URL)/i.test(key))),
    });
  try {
    writeFileSync(pwfile, password + '\n', { mode: 0o600 });
    command(
      'initdb',
      '-D',
      cluster,
      '-U',
      'postgres',
      '-A',
      'scram-sha-256',
      '--pwfile',
      pwfile,
      '--locale=C',
      '-E',
      'UTF8',
      '--no-sync',
    );
    rmSync(pwfile);
    writeFileSync(
      join(cluster, 'postgresql.conf'),
      `\nlisten_addresses='${host}'\nport=${port}\nunix_socket_directories=''\n`,
      { flag: 'a' },
    );
    const log = join(temp, 'server.log');
    try {
      command('pg_ctl', '-D', cluster, '-l', log, '-w', 'start');
    } catch (error) {
      if (existsSync(log)) process.stderr.write(readFileSync(log, 'utf8'));
      throw error;
    }
    for (let i = 0; i < 2; i++) {
      const client = new Client({
        host,
        port,
        user: 'postgres',
        database: 'postgres',
        password,
        ssl: false,
        connectionTimeoutMillis: 4000,
        query_timeout: 8000,
      });
      clients.push(client);
      await client.connect();
      const path = (await client.query('SHOW data_directory')).rows[0].data_directory;
      assert.equal(realpathSync(path), realpathSync(cluster));
      await client.query("SET lock_timeout='4s'");
    }
    await check(...clients);
  } finally {
    await Promise.allSettled(clients.map((client) => client.end()));
    if (existsSync(join(cluster, 'postmaster.pid'))) command('pg_ctl', '-D', cluster, '-m', 'fast', '-w', 'stop');
    assert.equal(dirname(realpathSync(temp)), root);
    assert.ok(basename(temp).startsWith('flowy-inventory-'));
    rmSync(temp, { recursive: true, force: true, maxRetries: 4 });
  }
}

function services(client, beforeCommit = async () => {}) {
  const transactionID = String(client.processID);
  const row = async (id) =>
    (
      await client.query(
        'SELECT id, owner_id AS owner, stock, cost AS "costPrice", 1 AS product FROM product_variants WHERE id=$1',
        [id],
      )
    ).rows[0];
  const adapter = {
    db: {
      sessions: { [transactionID]: { db: drizzle(client) } },
      async beginTransaction() {
        await client.query('BEGIN');
        return transactionID;
      },
      async commitTransaction(id) {
        assert.equal(id, transactionID);
        await beforeCommit();
        await client.query('COMMIT');
      },
      async rollbackTransaction(id) {
        assert.equal(id, transactionID);
        await client.query('ROLLBACK');
      },
    },
    async findByID({ collection, id, req }) {
      assert.equal(req.transactionID, transactionID);
      if (collection === 'users') return { id, name: 'Fixture', owner: 17 };
      assert.equal(collection, 'product-variants');
      return row(id);
    },
    async find({ collection, req, where }) {
      assert.equal(req.transactionID, transactionID);
      assert.equal(collection, 'product-variants');
      const ids = where.and.find((part) => part.id).id.in;
      return { docs: await Promise.all(ids.map(row)) };
    },
    async update({ collection, id, data, req }) {
      assert.equal(req.transactionID, transactionID);
      assert.equal(collection, 'product-variants');
      await client.query('UPDATE product_variants SET stock=coalesce($1,stock), cost=coalesce($2,cost) WHERE id=$3', [
        data.stock,
        data.costPrice,
        id,
      ]);
      return row(id);
    },
    async create({ collection, data, req }) {
      assert.equal(req.transactionID, transactionID);
      if (collection === 'sales') return { id: 42, ...data };
      assert.equal(collection, 'stock-movements');
      await client.query('INSERT INTO movements (variant, previous, balance) VALUES ($1,$2,$3)', [
        data.variant,
        data.previousStock,
        data.newStock,
      ]);
      return { id: 1, ...data };
    },
  };
  const exports = {};
  for (const name of ['products', 'stock-movements', 'sales']) {
    const source = readFileSync(new URL(`../src/app/services/${name}.ts`, import.meta.url), 'utf8');
    const script = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    runInNewContext(script.outputText, {
      exports,
      require(key) {
        if (key === '@/lib/payload') return { getPayloadClient: async () => adapter };
        if (key === '@/lib/stock-locks') return locks;
        if (key === '@/lib/money') return money;
        if (key === '@/lib/payload-utils') return { resolveId: (id) => id };
        if (key === '@/lib/utils') return { formatCurrency: String };
        if (key === '@/lib/variant-display-name') return { formatSaleVariantDisplayName: () => 'Fixture' };
        if (key === '@/lib/publish-stock-refresh') return { publishStockRefresh: async () => true };
        if (key === '@/lib/notify') return { notifyEvent: async () => {} };
        return {};
      },
    });
  }
  return exports;
}

test('serializes a stock entry and a sale, rejects stale writes and rolls back failed movements', async () => {
  await isolatedCluster(async (a, b) => {
    await a.query(`
      CREATE TABLE product_variants(id int PRIMARY KEY,owner_id int,stock int,cost int);
      CREATE TABLE mobile_seller_inventory(id int,owner_id int,seller_id int,variant_id int);
      CREATE TABLE movements(id serial PRIMARY KEY,variant int,previous int,balance int CHECK (balance <> 99));
      INSERT INTO product_variants VALUES(1,17,10,2),(2,23,12,2);
    `);
    const writer = services(b);
    let sale;
    const entry = services(a, async () => {
      sale = writer.createSale(18, 17, {
        items: [{ variantId: 1, quantity: 3, unitPrice: 2, stockSource: 'warehouse' }],
        paymentMethod: 'credit',
      });
      const blocked = async () =>
        (await a.query('SELECT $1 = ANY(pg_blocking_pids($2)) AS blocked', [a.processID, b.processID])).rows[0].blocked;
      for (let attempt = 0; attempt < 80; attempt++) {
        if (await blocked()) return;
        await Promise.race([delay(20), sale.then(() => assert.fail('Sale bypassed the lock'))]);
      }
      assert.fail('Sale did not wait for the entry');
    });
    const move = { variantId: 1, ownerId: 17, createdById: 17, type: 'entry', quantity: 50 };
    await entry.registerStockMovement(move);
    assert.equal((await sale).sale.total, 6);
    assert.equal((await writer.updateVariant(1, { costPrice: 8 }, 17)).stock, 57);
    await assert.rejects(writer.updateVariant(1, { stock: 3, expectedStock: 10 }, 17), /57/);
    await assert.rejects(writer.registerStockMovement({ ...move, type: 'adjustment', expectedStock: 10 }), /57/);
    await assert.rejects(writer.registerStockMovement({ ...move, variantId: 2 }), /Variante/);
    await assert.rejects(writer.updateVariant(1, { stock: 99, expectedStock: 57 }, 17), { code: '23514' });
    assert.deepEqual((await a.query('SELECT stock,cost FROM product_variants ORDER BY id')).rows, [
      { stock: 57, cost: 8 },
      { stock: 12, cost: 2 },
    ]);
    assert.deepEqual((await a.query('SELECT previous,balance FROM movements ORDER BY id')).rows, [
      { previous: 10, balance: 60 },
      { previous: 60, balance: 57 },
    ]);
  });
});
