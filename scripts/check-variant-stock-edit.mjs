import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { tsImport } from 'tsx/esm/api';
import ts from 'typescript';

const locks = await tsImport('../src/lib/stock-locks.ts', import.meta.url);
const quotas = await tsImport('../src/lib/entitlements/quotas.ts', import.meta.url);
const { acquireTenantLock } = await tsImport('../src/lib/entitlements/locks.ts', import.meta.url);
const { productEditSchema } = await tsImport('../src/schemas/products/product-edit-schema.ts', import.meta.url);

const source = ['variants', 'products', 'stock-movements'].map(
  (name) =>
    ts.transpileModule(readFileSync(`src/app/services/${name}.ts`, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
);

function scenario({
  stock = 10,
  failMovement = false,
  failCommit = false,
  failUpdate = false,
  owner = 7,
  multi = false,
  limits = {},
  linked,
} = {}) {
  let stored = { id: 204, owner, stock, costPrice: 5 };
  let pending;
  let movements = [];
  let pendingMovements = [];
  let product = { id: 11, name: 'Anterior', brand: 2, category: 3, quality: 4, image: 5 };
  let pendingProduct;
  let count = multi ? 2 : 1;
  let pendingCount;
  let nonce = 0;
  const tags = [];
  const calls = [];
  const payload = {
    db: {
      sessions: {
        tx: {
          db: {
            async execute() {
              calls.push('lock');
              return { rows: owner === 7 ? (multi ? [{ id: 204 }, { id: 205 }] : [{ id: 204 }]) : [] };
            },
          },
        },
      },
      async beginTransaction() {
        calls.push('begin');
        pending = { ...stored };
        pendingProduct = { ...product };
        pendingCount = count;
        pendingMovements = [];
        return 'tx';
      },
      async commitTransaction(id) {
        assert.equal(id, 'tx');
        if (failCommit) throw new Error('commit failed');
        stored = pending;
        count = pendingCount;
        product = pendingProduct;
        movements.push(...pendingMovements);
        calls.push('commit');
      },
      async rollbackTransaction(id) {
        assert.equal(id, 'tx');
        pending = undefined;
        pendingMovements = [];
        calls.push('rollback');
      },
    },
    async find(options) {
      assert.equal(options.req.transactionID, 'tx');
      if (options.collection === 'tenant-entitlement-snapshots') {
        assert.equal(options.where.and[0].tenant.equals, 7);
        return { docs: [{ kind: 'custom', quotas: limits }] };
      }
      if (options.collection === 'entitlement-quota-locks') {
        assert.equal(options.where.tenant.equals, 7);
        return { docs: [{ id: 8, nonce }] };
      }
      if (options.collection !== 'product-variants') return { totalDocs: Number(options.collection === linked) };
      if (options.limit === 0) {
        if (options.where.product) assert.equal(options.where.product.equals, 11);
        else assert.equal(options.where.owner.equals, 7);
        return { totalDocs: pendingCount };
      }
      assert.equal(options.collection, 'product-variants');
      assert.equal(options.where.and[0].owner.equals, 7);
      assert.equal(options.where.and[1].product.equals, 11);
      return { docs: [{ ...pending }, { id: 205, owner: 7, stock: 8 }] };
    },
    async findByID(options) {
      assert.equal(options.req.transactionID, 'tx');
      if (options.collection === 'users') return { id: 7, activeEntitlementSnapshot: 1 };
      if (options.collection === 'products') return pendingProduct;
      calls.push(['read', options.req?.transactionID]);
      return { ...(options.req ? pending : stored) };
    },
    async update(options) {
      assert.equal(options.req.transactionID, 'tx');
      if (options.collection === 'entitlement-quota-locks') {
        nonce = options.data.nonce;
        return { nonce };
      }
      if (options.collection === 'products') {
        assert.equal(options.id, 11);
        pendingProduct = { ...pendingProduct, ...options.data };
        return pendingProduct;
      }
      assert.equal(options.id, 204);
      assert.equal('expectedStock' in options.data, false);
      if (failUpdate) throw new Error('update failed');
      calls.push(['update', options.req?.transactionID]);
      if (options.req) pending = { ...pending, ...options.data };
      else stored = { ...stored, ...options.data };
      return { ...(options.req ? pending : stored) };
    },
    async create(options) {
      assert.equal(options.req.transactionID, 'tx');
      if (options.collection === 'product-variants') {
        assert.equal(options.data.product, 11);
        assert.equal(options.data.owner, 7);
        calls.push('add');
        pendingCount++;
        return { id: 300, ...options.data };
      }
      if (options.collection === 'entitlement-outbox') {
        assert.equal(options.data.idempotencyKey, `mutation:7:${nonce}`);
        calls.push('outbox');
        return {};
      }
      assert.equal(options.collection, 'stock-movements');
      assert.equal(options.req?.transactionID, 'tx');
      if (failMovement) throw new Error('movement failed');
      pendingMovements.push(options.data);
      return { id: 1, ...options.data };
    },
    async delete(options) {
      assert.equal(options.req.transactionID, 'tx');
      assert.equal(options.collection, 'product-variants');
      calls.push('delete');
      pendingCount--;
    },
  };
  const exported = {};
  const variantService = {};
  for (const [index, script] of source.entries())
    runInNewContext(script, {
      exports: index === 0 ? variantService : exported,
      require(name) {
        if (name === '@/lib/payload') return { getPayloadClient: async () => payload };
        if (name === './variants') return variantService;
        if (name === '@/lib/entitlements/quotas') return quotas;
        if (name === '@/lib/entitlements/locks')
          return { acquireTenantLock, defaultLockDependencies: async () => payload };
        if (name === '@/lib/stock-locks') return locks;
        if (name === '@/lib/publish-stock-refresh')
          return {
            async publishStockRefresh(id) {
              assert.equal(calls.at(-1), 'commit');
              tags.push(`products:${id}`, `sales:${id}`, `history:${id}`);
            },
          };
        if (name === '@/lib/notify') return { notifyEvent: async () => calls.push('notify') };
        if (name === 'next/cache') return { revalidateTag: (tag) => tags.push(tag) };
        if (name === '@/lib/payload-utils')
          return { resolveId: (value) => (typeof value === 'number' ? value : value?.id) };
        if (name === '@/lib/cache-tags')
          return {
            cacheTags: {
              products: (id) => `products:${id}`,
              saleOptions: (id) => `sales:${id}`,
              history: (id) => `history:${id}`,
            },
          };
        return {};
      },
    });
  const move = (values) => exported.registerStockMovement({ variantId: 204, ownerId: 7, createdById: 7, ...values });
  return {
    save: exported.saveProductEdit,
    update: exported.updateVariant,
    move,
    state: () => ({ stored, movements, tags, calls, product, count }),
  };
}

test('a partial edit keeps absent fields and clears only explicitly selected relationships', async () => {
  const fixture = scenario();
  await fixture.save(
    7,
    productEditSchema.parse({
      product: { id: 11, brand: null, quality: undefined, image: null },
      updates: [{ id: 204, presentation: null, costPrice: undefined }],
      additions: [],
      deletions: [],
    }),
  );
  const { product, stored } = fixture.state();
  assert.deepEqual(product, { id: 11, name: 'Anterior', brand: null, category: 3, quality: 4, image: null });
  assert.equal(stored.presentation, null);
  assert.equal(stored.costPrice, 5);
  assert.equal(stored.stock, 10);
});

const replacement = {
  product: { id: 11 },
  additions: [{ product: 11, stock: 1, costPrice: 10 }],
  updates: [],
  deletions: [{ id: 204, expectedStock: 10 }],
};

test('replacing a variant under quota uses the same transaction and records its mutation', async () => {
  const fixture = scenario({ limits: { maxVariantsPerProduct: 1, maxVariantsPerTenant: 1 } });
  await fixture.save(7, productEditSchema.parse(replacement));
  assert.equal(fixture.state().count, 1);
  assert.deepEqual(fixture.state().calls.slice(-4), ['delete', 'add', 'outbox', 'commit']);
});

for (const limit of ['maxVariantsPerProduct', 'maxVariantsPerTenant']) {
  test(`a second addition over ${limit} rolls back the removal and first addition`, async () => {
    const fixture = scenario({ limits: { [limit]: 1 } });
    const input = productEditSchema.parse({
      ...replacement,
      additions: [...replacement.additions, ...replacement.additions],
    });
    await assert.rejects(fixture.save(7, input), /Límite de variantes/);
    assert.deepEqual(fixture.state().calls.slice(-4), ['delete', 'add', 'outbox', 'rollback']);
    assert.equal(fixture.state().count, 1);
    assert.equal(fixture.state().tags.length, 0);
  });
}

test('a cross-tenant media link or a linked variant fails before removal', async () => {
  for (const linked of ['media', 'sales', 'budgets', 'stock-movements', 'mobile-seller-inventory']) {
    const fixture = scenario({ linked: linked === 'media' ? undefined : linked });
    const product = linked === 'media' ? { id: 11, image: 42 } : replacement.product;
    await assert.rejects(fixture.save(7, { ...replacement, product }), /negocio|asociados/);
    assert.equal(fixture.state().calls.at(-1), 'rollback');
    assert.equal(fixture.state().calls.includes('delete'), false);
  }
});

test('a stale second variant rolls back the whole product edit including the first adjustment', async () => {
  const fixture = scenario({ multi: true });
  await assert.rejects(
    fixture.save(7, {
      product: { id: 11, name: 'Bebida' },
      updates: [
        { id: 204, expectedStock: 10, stock: 24 },
        { id: 205, expectedStock: 4, stock: 20 },
      ],
      additions: [],
      deletions: [],
    }),
    /8 unidades/,
  );
  const { stored, movements, calls, tags } = fixture.state();
  assert.equal(stored.stock, 10);
  assert.equal(movements.length, 0);
  assert.deepEqual(calls, ['begin', 'lock', 'lock', ['update', 'tx'], 'rollback']);
  assert.equal(tags.length, 0);
});

for (const [label, previous, next] of [
  ['increase', 0, 80],
  ['decrease', 80, 0],
]) {
  test(`records an inventory adjustment on stock ${label}`, async () => {
    const fixture = scenario({ stock: previous });
    const result = await fixture.update(204, { stock: next, expectedStock: previous, costPrice: 20 }, 7);
    const { stored, movements, tags, calls } = fixture.state();
    assert.equal(result.stock, next);
    assert.equal(stored.stock, next);
    assert.equal(stored.costPrice, 20);
    assert.equal(movements.length, 1);
    assert.equal(
      JSON.stringify(movements[0]),
      JSON.stringify({
        variant: 204,
        type: 'adjustment',
        quantity: next - previous,
        previousStock: previous,
        newStock: next,
        reason: 'Edición de producto',
        owner: 7,
        createdBy: 7,
      }),
    );
    assert.ok(tags.includes('history:7'));
    assert.ok(tags.includes('products:7'));
    assert.ok(tags.includes('sales:7'));
    assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'read' && call[1] === 'tx'));
    assert.ok(calls.some((call) => Array.isArray(call) && call[0] === 'update' && call[1] === 'tx'));
    assert.deepEqual(calls.slice(0, 3), ['begin', 'lock', ['read', 'tx']]);
    assert.ok(calls.includes('commit'));
  });
}

for (const data of [{ costPrice: 12 }, { stock: 10, expectedStock: 10, costPrice: 12 }]) {
  test(`preserves ordinary edits without a movement: ${JSON.stringify(data)}`, async () => {
    const fixture = scenario();
    await fixture.update(204, data, 7);
    const { stored, movements } = fixture.state();
    assert.equal(stored.stock, 10);
    assert.equal(stored.costPrice, 12);
    assert.equal(movements.length, 0);
  });
}

for (const failure of ['failMovement', 'failCommit']) {
  test(`rolls back both stock and history on ${failure}`, async () => {
    const fixture = scenario({ [failure]: true });
    await assert.rejects(fixture.update(204, { stock: 80, expectedStock: 10, costPrice: 20 }, 7), /failed/);
    const { stored, movements, tags, calls } = fixture.state();
    assert.equal(stored.stock, 10);
    assert.equal(stored.costPrice, 5);
    assert.equal(movements.length, 0);
    assert.equal(tags.length, 0);
    assert.ok(calls.includes('rollback'));
  });
}

test('preserves tenant ownership checks without changing stored data', async () => {
  const fixture = scenario({ owner: 8 });
  await assert.rejects(fixture.update(204, { stock: 80 }, 7), /Variante no encontrada/);
  const { stored, movements } = fixture.state();
  assert.equal(stored.stock, 10);
  assert.equal(movements.length, 0);
});

test('price edits preserve concurrent receipts and stale absolute adjustments cannot overwrite them', async () => {
  const fixture = scenario();
  await fixture.move({ type: 'entry', quantity: 50 });
  await fixture.move({ type: 'exit', quantity: 3 });
  await fixture.update(204, { costPrice: 19 }, 7);
  await assert.rejects(fixture.update(204, { stock: 8, expectedStock: 10 }, 7), /57 unidades/);
  await assert.rejects(fixture.move({ type: 'adjustment', quantity: 1, expectedStock: 10 }), /57 unidades/);
  await assert.rejects(fixture.move({ type: 'adjustment', quantity: 1 }), /57 unidades/);
  const { stored, movements, calls } = fixture.state();
  assert.equal(stored.stock, 57);
  assert.equal(stored.costPrice, 19);
  assert.deepEqual(
    movements.map(({ previousStock, newStock }) => [previousStock, newStock]),
    [
      [10, 60],
      [60, 57],
    ],
  );
  assert.equal(calls.filter((call) => call === 'notify').length, 2);
});

test('allows an explicit zero and refuses overdrafts', async () => {
  const fixture = scenario();
  await fixture.move({ type: 'adjustment', quantity: 0, expectedStock: 10 });
  await assert.rejects(fixture.move({ type: 'exit', quantity: 1 }), /negativo/);
  assert.equal(fixture.state().stored.stock, 0);
  assert.equal(fixture.state().movements[0].quantity, -10);
});

test('the history entry rolls back if the balance write fails, without notifying', async () => {
  const fixture = scenario({ failUpdate: true });
  await assert.rejects(fixture.move({ type: 'entry', quantity: 2 }), /update failed/);
  const { stored, movements, calls, tags } = fixture.state();
  assert.equal(stored.stock, 10);
  assert.equal(movements.length, 0);
  assert.equal(calls.at(-1), 'rollback');
  assert.equal(calls.includes('notify'), false);
  assert.equal(tags.length, 0);
});

test('missing transactions and cross-tenant transfers fail before touching inventory', async () => {
  await assert.rejects(locks.lockStockForUpdate({}, 'missing', 7, [204]), /transacción/);
  const fixture = scenario({ owner: 9 });
  await assert.rejects(fixture.move({ type: 'entry', quantity: 20 }), /Variante no encontrada/);
  assert.deepEqual(fixture.state().calls, ['begin', 'lock', 'rollback']);
});
