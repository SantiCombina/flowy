import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const stockImportPath = '/api/internal/stock-import';

export function databaseFingerprint(connectionString: string) {
  try {
    const url = new URL(connectionString);
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !url.hostname ||
      url.pathname.length <= 1 ||
      url.hash ||
      [...url.searchParams.keys()].some((parameter) => !['sslmode', 'channel_binding'].includes(parameter))
    ) {
      throw new Error();
    }
    return createHash('sha256')
      .update(JSON.stringify([url.hostname, url.port || '5432', url.pathname]))
      .digest('hex');
  } catch {
    throw new Error('Invalid PostgreSQL DATABASE_URL in the selected environment file');
  }
}

interface RefreshTarget {
  fingerprint: string;
  secret: string;
}

function signature(target: RefreshTarget, ownerId: number, timestamp: number) {
  return createHmac('sha256', target.secret)
    .update(JSON.stringify(['POST', stockImportPath, target.fingerprint, ownerId, timestamp]))
    .digest();
}

export function signedRefreshHeaders(target: RefreshTarget, ownerId: number, timestamp = Date.now()) {
  return {
    'x-stock-owner': String(ownerId),
    'x-stock-time': String(timestamp),
    'x-stock-signature': signature(target, ownerId, timestamp).toString('hex'),
  };
}

export function verifiedRefreshOwner(headers: Headers, target: RefreshTarget, now = Date.now()) {
  const ownerId = Number(headers.get('x-stock-owner'));
  const timestamp = Number(headers.get('x-stock-time'));
  const proof = headers.get('x-stock-signature') ?? '';
  if (
    !target.secret ||
    !Number.isSafeInteger(ownerId) ||
    ownerId <= 0 ||
    !Number.isSafeInteger(timestamp) ||
    Math.abs(now - timestamp) > 60_000 ||
    !/^[a-f0-9]{64}$/.test(proof)
  ) {
    return null;
  }
  return timingSafeEqual(Buffer.from(proof, 'hex'), signature(target, ownerId, timestamp)) ? ownerId : null;
}
