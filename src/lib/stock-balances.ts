import type { SaleVariantOption } from '@/app/services/sales';

export interface StockBalance {
  variantId: number;
  price: number;
  warehouseStock: number;
  personalStock: number;
}

export function stockEdit(original: ReadonlyMap<number, number>, variantId: number, stock: number) {
  const expectedStock = original.get(variantId);
  if (expectedStock === undefined) throw new Error('No se encontró el saldo original. Volvé a abrir el producto.');
  return expectedStock === stock ? {} : { stock, expectedStock };
}

export function catalogChanged(ids: number[], balances: ReadonlyMap<number, StockBalance>) {
  return (ids.length < 1000 && ids.length !== balances.size) || ids.some((id) => !balances.has(id));
}

export function mergeSaleBalances(variants: SaleVariantOption[], balances?: ReadonlyMap<number, StockBalance>) {
  if (!balances) return variants;
  return variants.map((variant) => {
    const balance = balances.get(variant.variantId);
    if (!balance) return { ...variant, warehouseStock: 0, personalStock: 0 };
    return { ...variant, ...balance };
  });
}

export interface StockConflict {
  id: number;
  previous: number;
  current: number;
  label: string;
  removing: boolean;
}

export function findStockConflicts(
  original: ReadonlyMap<number, number>,
  updates: { id: number; stock?: number }[],
  deletions: { id: number }[],
  variants: { id: number; stock: number; code?: string | null }[],
): StockConflict[] {
  const edited = new Set(updates.filter((item) => item.stock !== undefined).map((item) => item.id));
  const removed = new Set(deletions.map((item) => item.id));
  return variants.flatMap(({ id, stock, code }) => {
    const previous = original.get(id);
    if (previous === undefined || previous === stock || (!edited.has(id) && !removed.has(id))) return [];
    return [{ id, previous, current: stock, label: code || 'Variante #' + id, removing: removed.has(id) }];
  });
}
