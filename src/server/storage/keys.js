// Object keys: where a file lives at the provider. folder / institution / purpose / random id.
//
// Every part is restricted to letters, digits, "_" and "-", so a key can never contain a "/" of its own, a "..", a space, or one of
// the characters ("&", "=") that would change what a provider signs. The id is random, so a key cannot be guessed or reused, and the
// institution in the middle keeps one institution's files apart from another's at the provider as well as in Firestore.
import { randomBytes } from 'node:crypto';

// 128 matches the longest id the request schema accepts (idSchema), so a valid institution id can always be a part of a key
const PART = /^[A-Za-z0-9_-]{1,128}$/;
const KEY = /^[A-Za-z0-9_-]{1,128}(\/[A-Za-z0-9_-]{1,128}){0,7}$/;

export const isValidPart = (value) => typeof value === 'string' && PART.test(value);
export const isValidKey = (key) => typeof key === 'string' && key.length <= 255 && KEY.test(key);

/** 128 random bits as 32 hex characters. */
export const newObjectId = () => randomBytes(16).toString('hex');

export function objectKey({ folder, institutionId, purpose, id }) {
  for (const [name, value] of Object.entries({ folder, institutionId, purpose, id }))
    if (!isValidPart(value)) throw new Error(`invalid_key_part: ${name}`);
  return `${folder}/${institutionId}/${purpose}/${id}`;
}
