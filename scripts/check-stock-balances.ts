import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createQuantityInputControl } from '../src/components/ui/quantity-input';
import { queryKeys } from '../src/lib/query-keys';
import { planSaleStockRefresh } from '../src/lib/sale-stock-refresh';
import {
  catalogChanged,
  findStockConflicts,
  getSaleEditVariants,
  mergeSaleBalances,
  stockEdit,
} from '../src/lib/stock-balances';
import { updateVariantActionSchema } from '../src/schemas/products/product-actions-schema';
import { productEditSchema } from '../src/schemas/products/product-edit-schema';
import type { SaleValues } from '../src/schemas/sales/sale-schema';
import { registerStockMovementSchema } from '../src/schemas/stock-movements/stock-movement-schema';

test('submitting an edit preserves sold quantities even when less stock remains', () => {
  const oreo = {
    variantId: 1,
    price: 30,
    warehouseStock: 2,
    personalStock: 0,
    productName: 'Oreo',
  };
  const added = { ...oreo, variantId: 2, productName: 'Chocolinas' };
  const [first, second] = getSaleEditVariants(
    [oreo, added],
    [
      { variantId: 1, quantity: 10, stockSource: 'warehouse' },
      { variantId: 1, quantity: 5, stockSource: 'personal' },
    ],
  );
  assert.deepEqual(first, { ...oreo, warehouseStock: 12, personalStock: 5 });
  assert.deepEqual(second, added);
  assert.equal(oreo.warehouseStock, 2);
  assert.equal(oreo.personalStock, 0);

  const form = new EventTarget();
  const submitted: number[] = [];
  for (const [quantity, max] of [
    [1, second.warehouseStock],
    [10, first.warehouseStock],
    [5, first.personalStock],
  ]) {
    const input = { value: String(quantity) };
    createQuantityInputControl({
      getInput: () => input,
      min: 1,
      max,
      onChange: (value) => submitted.push(value),
    }).attachFormSubmit(form);
  }
  form.dispatchEvent(new Event('submit'));
  assert.deepEqual(submitted, [1, 10, 5]);
});

test('an unmodified variant never resubmits stock even when variants change order', () => {
  const initial = new Map([
    [2, 10],
    [1, 9],
  ]);
  assert.deepEqual(stockEdit(initial, 1, 9), {});
  assert.deepEqual(stockEdit(initial, 2, 0), { expectedStock: 10, stock: 0 });
  assert.throws(() => stockEdit(initial, 3, 4));
  assert.equal(updateVariantActionSchema.safeParse({ id: 2, costPrice: 20 }).success, true);
  assert.equal(updateVariantActionSchema.safeParse({ id: 2, stock: 0 }).success, false);
  assert.equal(updateVariantActionSchema.safeParse({ id: 2, stock: 0, expectedStock: 10 }).success, true);
});

test('absolute adjustments require a baseline and can set the balance to zero', () => {
  const adjustment = { type: 'adjustment', variantId: 2, quantity: 0 };
  assert.equal(registerStockMovementSchema.safeParse(adjustment).success, false);
  assert.equal(registerStockMovementSchema.safeParse({ ...adjustment, expectedStock: 3 }).success, true);
  assert.equal(registerStockMovementSchema.safeParse({ ...adjustment, type: 'entry', quantity: 1 }).success, true);
  assert.equal(registerStockMovementSchema.safeParse({ ...adjustment, type: 'exit' }).success, false);
});

test('warehouse and personal inventory are scoped to the tenant, actor and seller', () => {
  for (const key of [queryKeys.stockBalances, queryKeys.sales.options]) {
    assert.notDeepEqual(key(1, 2, 1), key(1, 3, 1));
    assert.notDeepEqual(key(1, 2, 2), key(3, 2, 2));
    assert.notDeepEqual(key(1, 2, 1), key(1, 2, 2));
  }
});

test('a refresh updates prices and balances without modifying the draft or the previous catalog', () => {
  const variant = { variantId: 1, price: 30, warehouseStock: 12, personalStock: 4, productName: 'Agua' };
  const balance = { variantId: 1, price: 35, warehouseStock: 3, personalStock: 1 };
  const balances = new Map([[1, balance]]);
  const draft: SaleValues['items'] = [{ variantId: 1, quantity: 10, unitPrice: 30, stockSource: 'warehouse' }];
  const result = mergeSaleBalances([variant], balances);
  assert.deepEqual(result[0], { ...variant, ...balance });
  const plan = planSaleStockRefresh([variant], result, draft);
  assert.equal(plan.adjustments[0].quantity, 3);
  assert.equal(draft[0].quantity, 10);
  assert.equal(variant.price, 30);
  assert.equal(plan.variants[0].price, 35);
  assert.equal(catalogChanged([1], balances), false);
  assert.equal(catalogChanged([2], balances), true);
  assert.equal(catalogChanged([], balances), true);
});

test('a batch cannot change and remove the same variant or add one to another product', () => {
  const edit = {
    product: { id: 10 },
    updates: [{ id: 2, costPrice: 40 }],
    additions: [],
    deletions: [{ id: 3, expectedStock: 0 }],
  };
  assert.equal(productEditSchema.safeParse(edit).success, true);
  assert.equal(productEditSchema.safeParse({ ...edit, deletions: [{ id: 2, expectedStock: 0 }] }).success, false);
  assert.equal(productEditSchema.safeParse({ ...edit, deletions: [{ id: 3 }] }).success, false);
  assert.equal(productEditSchema.safeParse({ ...edit, additions: [{ product: 12, costPrice: 5 }] }).success, false);
});

test('a conflict does not rebase the draft before confirmation or touch price-only edits', () => {
  const original = new Map([
    [1, 5],
    [2, 3],
    [3, 2],
  ]);
  const changes = [{ id: 1, stock: 10 }, { id: 2 }];
  const conflicts = findStockConflicts(
    original,
    changes,
    [{ id: 3 }],
    [
      { id: 1, stock: 0 },
      { id: 2, stock: 4 },
      { id: 3, stock: 9 },
    ],
  );
  assert.deepEqual(
    conflicts.map((c) => [c.id, c.previous, c.current, c.removing]),
    [
      [1, 5, 0, false],
      [3, 2, 9, true],
    ],
  );
  assert.deepEqual(stockEdit(original, 1, 10), { expectedStock: 5, stock: 10 });
  for (const conflict of conflicts) original.set(conflict.id, conflict.current);
  assert.deepEqual(stockEdit(original, 1, 10), { expectedStock: 0, stock: 10 });
  assert.deepEqual(stockEdit(original, 2, 3), {});
  assert.equal(changes[0].stock, 10);
});
