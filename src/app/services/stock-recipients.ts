'use server';

import { getPayloadClient } from '@/lib/payload';

export async function getStockSellerIds(ownerId: number) {
  const payload = await getPayloadClient();
  const { docs } = await payload.find({
    collection: 'users',
    where: {
      and: [
        { role: { equals: 'seller' } },
        { owner: { equals: ownerId } },
        { isActive: { equals: true } },
        { isDeleted: { not_equals: true } },
      ],
    },
    select: { role: true },
    pagination: false,
    depth: 0,
    overrideAccess: true,
  });
  return docs.map((seller) => seller.id);
}
