// A storage provider for tests: it keeps the contract (src/server/storage/contract.js) and records every ticket it issues, so a test can
// say "nothing was issued" or "exactly this was issued". It never ships: it lives under tests/.
import { createHash } from 'node:crypto';

export const MEMORY_SECRET = 'memory-provider-secret-0123456789';

export function memoryProvider({ name = 'memory' } = {}) {
  const issued = [];
  return {
    name,
    keyPrefix: 'test-files',
    issued,
    createUploadTicket({ key, contentType, maxBytes, now }) {
      const timestamp = Math.floor(now / 1000);
      issued.push({ key, contentType, maxBytes, now });
      return {
        provider: name,
        method: 'POST',
        url: 'https://files.test/upload',
        fields: {
          key,
          timestamp: String(timestamp),
          signature: createHash('sha256').update(`${key}:${timestamp}:${MEMORY_SECRET}`).digest('hex'),
        },
        fileField: 'file',
        key,
        expiresAt: timestamp * 1000 + 10 * 60_000,
        constraints: { contentType, maxBytes },
      };
    },
  };
}
