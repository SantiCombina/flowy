'use server';

import { calculatePrice } from '@/lib/money';
import { getPayloadClient } from '@/lib/payload';
import { resolveId } from '@/lib/payload-utils';
import type { StockBalance } from '@/lib/stock-balances';

export async function getStockBalances(ownerId: number, sellerId: number): Promise<StockBalance[]> {
  const payload = await getPayloadClient();
  const [variants, personal] = await Promise.all([
    payload.find({
      collection: 'product-variants',
      where: { owner: { equals: ownerId } },
      select: { stock: true, costPrice: true, profitMargin: true },
      depth: 0,
      pagination: false,
      overrideAccess: true,
    }),
    sellerId === ownerId
      ? null
      : payload.find({
          collection: 'mobile-seller-inventory',
          where: {
            and: [{ owner: { equals: ownerId } }, { seller: { equals: sellerId } }],
          },
          select: { variant: true, quantity: true },
          depth: 0,
          pagination: false,
          overrideAccess: true,
        }),
  ]);
  const quantities = new Map(personal?.docs.map((item) => [resolveId(item.variant), item.quantity]));
  return variants.docs.map((variant) => ({
    variantId: variant.id,
    price: calculatePrice(variant.costPrice, variant.profitMargin ?? 0),
    warehouseStock: variant.stock,
    personalStock: quantities.get(variant.id) ?? 0,
  }));
}
