import { revalidateTag } from 'next/cache';

import { cacheTags } from '@/lib/cache-tags';

export async function publishStockRefresh(ownerId: number, refreshCatalog = false) {
  try {
    revalidateTag(cacheTags.products(ownerId));
    revalidateTag(cacheTags.saleOptions(ownerId));
    revalidateTag(cacheTags.history(ownerId));
    revalidateTag(cacheTags.dashboardPerOwner(ownerId));
    revalidateTag(cacheTags.productDemand(ownerId));

    if (process.env.NODE_ENV !== 'production' && process.env.STOCK_DEV_PUSHER !== 'true') return true;
    if (
      !process.env.PUSHER_APP_ID ||
      !process.env.PUSHER_KEY ||
      !process.env.PUSHER_SECRET ||
      !process.env.PUSHER_CLUSTER
    ) {
      return false;
    }
    const { pusherServer } = await import('@/lib/pusher-server');
    const { getStockSellerIds } = await import('@/app/services/stock-recipients');
    const sellers = await getStockSellerIds(ownerId);
    const channels = [`private-owner-${ownerId}`, ...sellers.map((id) => `private-seller-${id}`)];
    for (let offset = 0; offset < channels.length; offset += 100) {
      await pusherServer.trigger(channels.slice(offset, offset + 100), 'stock_adjusted', {
        metadata: { refreshCatalog },
      });
    }
    return true;
  } catch {
    return false;
  }
}
