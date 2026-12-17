import { signedRefreshHeaders, stockImportPath } from '../src/lib/stock-import-notify';

interface ImportRefresh {
  origin?: string;
  ownerId: number;
  fingerprint: string;
  secret: string;
}

export async function notifyStockImport(target: ImportRefresh, send = fetch) {
  if (!target.origin) return false;
  try {
    const url = new URL(target.origin);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return false;
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return false;
    url.pathname = stockImportPath;
    const response = await send(url, {
      method: 'POST',
      headers: signedRefreshHeaders(target, target.ownerId),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    return response.status === 204;
  } catch {
    return false;
  }
}
