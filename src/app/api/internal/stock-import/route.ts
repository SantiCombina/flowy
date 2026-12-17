import { publishStockRefresh } from '@/lib/publish-stock-refresh';
import { databaseFingerprint, verifiedRefreshOwner } from '@/lib/stock-import-notify';

export async function POST(request: Request) {
  const secret = process.env.PAYLOAD_SECRET;
  const url = process.env.DATABASE_URL;
  if (!secret || !url) return new Response(null, { status: 503 });

  try {
    const ownerId = verifiedRefreshOwner(request.headers, { secret, fingerprint: databaseFingerprint(url) });
    if (!ownerId) return new Response(null, { status: 401 });

    const published = await publishStockRefresh(ownerId, true);
    return new Response(null, { status: published ? 204 : 503 });
  } catch {
    return new Response(null, { status: 503 });
  }
}
