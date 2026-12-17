import { sql } from '@payloadcms/db-postgres';

import type { TransactionSessions } from '@/lib/sale-payment-ledger';

interface StockExecutor {
  execute(query: unknown): Promise<{ rows: unknown[] }>;
}

function isStockExecutor(value: unknown): value is StockExecutor {
  return typeof value === 'object' && value !== null && 'execute' in value && typeof value.execute === 'function';
}

export async function lockProductForEdit(
  sessions: TransactionSessions | undefined,
  transactionID: string | number,
  ownerId: number,
  productId: number,
  addingVariants: boolean,
): Promise<void> {
  const transaction = sessions?.[transactionID]?.db;
  if (!isStockExecutor(transaction)) throw new Error('No se pudo obtener la transacción de inventario');
  if (addingVariants) {
    await transaction.execute(sql`SELECT id FROM entitlement_quota_locks WHERE tenant_id = ${ownerId} FOR UPDATE`);
  }
  const result = await transaction.execute(sql`
    SELECT id FROM products WHERE owner_id = ${ownerId} AND id = ${productId} FOR UPDATE
  `);
  if (!result.rows.length) throw new Error('Producto no encontrado');
}

export async function lockStockForUpdate(
  sessions: TransactionSessions | undefined,
  transactionID: string | number,
  ownerId: number,
  variantIds: readonly number[],
  sellerId?: number,
): Promise<void> {
  const transaction = sessions?.[transactionID]?.db;
  if (!isStockExecutor(transaction)) throw new Error('No se pudo obtener la transacción de inventario');

  const ids = [...new Set(variantIds)].sort((a, b) => a - b);
  if (!ids.length) return;
  const variants = sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );
  const result = await transaction.execute(sql`
    SELECT id FROM product_variants
    WHERE owner_id = ${ownerId} AND id IN (${variants})
    ORDER BY id FOR UPDATE
  `);
  if (result.rows.length !== ids.length) throw new Error('Variante no encontrada');

  if (sellerId !== undefined) {
    await transaction.execute(sql`
      SELECT id FROM mobile_seller_inventory
      WHERE owner_id = ${ownerId} AND seller_id = ${sellerId} AND variant_id IN (${variants})
      ORDER BY variant_id, id FOR UPDATE
    `);
  }
}

export function assertExpectedStock(expectedStock: number | undefined, stock: number) {
  if (expectedStock !== stock) {
    throw new Error(`El stock cambió. Ahora hay ${stock} unidades. Actualizá el producto y revisá la cantidad.`);
  }
}
