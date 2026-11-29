// Cloudinary as a storage provider (decision D7 is still open: Backblaze B2 or another S3-compatible bucket will be a second provider
// with the same contract, src/server/storage/contract.js).
//
// A SIGNED upload: the browser posts the file to Cloudinary together with the parameters we signed here, so the secret never leaves the
// server and an upload without our signature is refused by Cloudinary. The ticket signs only the public id (chosen by the server, random,
// inside the institution's own folder) and the time, so a ticket cannot be used to put a file anywhere else. Cloudinary accepts a
// signature for one hour from its timestamp.
//
// What is verified: the signature algorithm, against the two worked examples of Cloudinary's documentation (tests/server/storage.test.mjs).
// What is NOT verified: an upload to a real account. That needs credentials and is the first thing to do when they exist
// (docs/phase-2/03-SERVER-FOUNDATION.md, "Uploads").
//
// Images only for now: documents and audio need a private (authenticated) delivery type, which belongs to decision D7 and Phase 6.
// Cloudinary does not enforce the file type or the size per request here, so both are checked by us when the ticket is asked for, and
// Phase 6's completion step must check what actually arrived before a file is recorded.
import { createHash } from 'node:crypto';
import { Secret } from '../env.js';
import { isValidKey, isValidPart } from './keys.js';

const HOUR_MS = 3_600_000;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const CLOUD_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const API_KEY = /^[A-Za-z0-9_-]{4,64}$/;

// Parameters Cloudinary leaves out of the signature (https://cloudinary.com/documentation/authentication_signatures).
const NOT_SIGNED = new Set(['file', 'cloud_name', 'resource_type', 'api_key']);
const PARAM_NAME = /^[a-z_]{1,40}$/;
// Letters, digits and _ - / . , | : only. "&" and "=" would let a value change which parameters are signed, and whitespace or control
// characters would differ between what we sign and what travels over the wire.
const SIGNABLE = /^[A-Za-z0-9_\-/.,|:]+$/;

/**
 * The signature of an upload request: the parameters (without file, cloud_name, resource_type and api_key) sorted by name and joined
 * as name=value with "&", the API secret appended with no separator, SHA-1, hexadecimal.
 */
export function signUploadParams(params, secret) {
  const secretText = secret instanceof Secret ? secret.reveal() : secret;
  if (typeof secretText !== 'string' || !secretText) throw new Error('A secret is needed to sign');
  const pairs = [];
  for (const [name, raw] of Object.entries(params)) {
    if (NOT_SIGNED.has(name) || raw === undefined) continue;
    if (!PARAM_NAME.test(name)) throw new Error(`The parameter name "${name}" is not safe to sign`);
    const value = String(raw);
    if (!SIGNABLE.test(value)) throw new Error(`The value of "${name}" is not safe to sign`);
    pairs.push([name, value]);
  }
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const text = pairs.map(([name, value]) => `${name}=${value}`).join('&');
  return createHash('sha1')
    .update(text + secretText)
    .digest('hex');
}

export function createCloudinaryProvider({ cloudName, apiKey, apiSecret, folder }) {
  if (!CLOUD_NAME.test(cloudName ?? '')) throw new Error('cloudName is missing or not valid');
  if (!API_KEY.test(apiKey ?? '')) throw new Error('apiKey is missing or not valid');
  if (!isValidPart(folder)) throw new Error('folder is missing or not valid');
  if (!(apiSecret instanceof Secret))
    throw new Error('apiSecret must be a Secret (a bare string would show up in logs)');
  const url = `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`;

  return Object.freeze({
    name: 'cloudinary',
    keyPrefix: folder,
    createUploadTicket({ key, contentType, maxBytes, now }) {
      if (!IMAGE_TYPES.has(contentType)) throw new Error('unsupported_content_type');
      if (!isValidKey(key)) throw new Error('invalid_key');
      const timestamp = Math.floor(now / 1000);
      const signed = { public_id: key, timestamp: String(timestamp) };
      return {
        provider: 'cloudinary',
        method: 'POST',
        url,
        // api_key is Cloudinary's PUBLIC key: it is in every browser upload form. The secret is not here and cannot be derived from it.
        fields: { api_key: apiKey, ...signed, signature: signUploadParams(signed, apiSecret) },
        fileField: 'file',
        key,
        expiresAt: timestamp * 1000 + HOUR_MS,
        constraints: { contentType, maxBytes },
      };
    },
  });
}
