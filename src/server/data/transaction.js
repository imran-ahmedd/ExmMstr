// Every quota-consuming write runs in a Firestore transaction on a hot document (the usage counters). Under contention the SDK retries,
// and after its attempts run out it gives up with ABORTED. That is a "try again", not a bug and not a refusal: the caller gets a
// retryable 503 `busy` with Retry-After, never a generic 500.
import { httpError } from '../http/errors.js';

export const MAX_ATTEMPTS = 10; // the SDK default is 5; ten simultaneous writers to one counter still all get their turn
const ABORTED = 10; // gRPC status code

export async function runTransaction(db, update) {
  try {
    return await db.runTransaction(update, { maxAttempts: MAX_ATTEMPTS });
  } catch (error) {
    if (error?.code === ABORTED || /too much contention/i.test(String(error?.message ?? '')))
      throw httpError.unavailable('busy', 'Too many changes at once. Try again in a moment.', {
        headers: { 'Retry-After': '1' },
        details: { retryAfterSec: 1 },
      });
    throw error;
  }
}
