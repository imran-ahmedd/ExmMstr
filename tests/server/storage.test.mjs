// The storage layer: what a provider must do (the contract), Cloudinary's signing checked against the vendor's own worked examples, the
// object keys, and the settings that switch it on. Nothing here talks to Cloudinary: that part needs a real account (docs/phase-2/03-SERVER-FOUNDATION.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { Secret, readServerEnv } from '../../src/server/env.js';
import { createCloudinaryProvider, signUploadParams } from '../../src/server/storage/cloudinary.js';
import { assertTicketShape } from '../../src/server/storage/contract.js';
import { createUploadProvider } from '../../src/server/storage/index.js';
import { newObjectId, objectKey } from '../../src/server/storage/keys.js';
import { T0 } from './helpers/runtime.mjs';
import { memoryProvider } from './helpers/storage.mjs';

const CLOUD = {
  cloudName: 'democloud',
  apiKey: '123456789012345',
  apiSecret: 'cloudinary-secret-0123456789',
  folder: 'exam-master',
};
const sha1 = (s) => createHash('sha1').update(s).digest('hex');
const TICKET_INPUT = {
  key: 'exam-master/inst1/logo/abc123',
  contentType: 'image/png',
  maxBytes: 2 * 1024 * 1024,
  now: T0,
};

// ---- signing: the two worked examples of https://cloudinary.com/documentation/authentication_signatures (api_secret "abcd", timestamp 1315060510)
test("Cloudinary signing reproduces the vendor's own worked examples", () => {
  assert.equal(signUploadParams({ timestamp: 1315060510 }, 'abcd'), 'a21ad0f63beb4de2e5575204b79ab90bffb02c10');
  assert.equal(
    signUploadParams(
      { eager: 'w_400,h_300,c_pad|w_260,h_200,c_crop', public_id: 'sample_image', timestamp: 1315060510 },
      'abcd',
    ),
    'bfd09f95f331f558cbd1320e67aa8d488770583e',
  );
});

test('signing: parameters are sorted by name, and file, cloud_name, resource_type and api_key are never part of the signature', () => {
  const reference = signUploadParams({ public_id: 'a', timestamp: 7 }, 'abcd');
  assert.equal(reference, sha1('public_id=a&timestamp=7abcd'));
  assert.equal(
    signUploadParams({ timestamp: 7, public_id: 'a' }, 'abcd'),
    reference,
    'order of the keys does not matter',
  );
  const withExcluded = {
    public_id: 'a',
    timestamp: 7,
    file: 'x',
    cloud_name: 'c',
    resource_type: 'image',
    api_key: '1',
  };
  assert.equal(signUploadParams(withExcluded, 'abcd'), reference);
  assert.notEqual(
    signUploadParams({ public_id: 'b', timestamp: 7 }, 'abcd'),
    reference,
    'a different value gives a different signature',
  );
  assert.notEqual(
    signUploadParams({ public_id: 'a', timestamp: 7 }, 'abce'),
    reference,
    'a different secret gives a different signature',
  );
});

test('signing refuses values that could change what is signed (no & or = or control characters in a value)', () => {
  for (const bad of ['a&timestamp=1', 'a=b', 'a\nb', 'a b', '']) {
    assert.throws(
      () => signUploadParams({ public_id: bad, timestamp: 1 }, 'abcd'),
      /not safe to sign/,
      JSON.stringify(bad),
    );
  }
  assert.throws(() => signUploadParams({ timestamp: 1 }, ''), /secret/);
});

// ---- the Cloudinary provider
test('Cloudinary: a ticket carries what the browser needs and signs exactly the public id and the time', () => {
  const provider = createCloudinaryProvider({ ...CLOUD, apiSecret: new Secret(CLOUD.apiSecret) });
  assert.equal(provider.name, 'cloudinary');
  const ticket = provider.createUploadTicket(TICKET_INPUT);
  assertTicketShape(ticket);
  const seconds = Math.floor(T0 / 1000);
  assert.equal(ticket.provider, 'cloudinary');
  assert.equal(ticket.method, 'POST');
  assert.equal(ticket.url, 'https://api.cloudinary.com/v1_1/democloud/image/upload');
  assert.equal(ticket.fileField, 'file');
  assert.equal(ticket.key, TICKET_INPUT.key);
  assert.deepEqual(Object.keys(ticket.fields).sort(), ['api_key', 'public_id', 'signature', 'timestamp']);
  assert.equal(ticket.fields.api_key, CLOUD.apiKey);
  assert.equal(ticket.fields.public_id, TICKET_INPUT.key);
  assert.equal(ticket.fields.timestamp, String(seconds));
  // recomputed here, independently of the code under test
  assert.equal(ticket.fields.signature, sha1(`public_id=${TICKET_INPUT.key}&timestamp=${seconds}${CLOUD.apiSecret}`));
  // Cloudinary accepts a signature for one hour from its timestamp
  assert.equal(ticket.expiresAt, seconds * 1000 + 3_600_000);
  // advice for the browser; Cloudinary does not enforce it per request
  assert.deepEqual(ticket.constraints, { contentType: 'image/png', maxBytes: 2 * 1024 * 1024 });
});

test('Cloudinary: the secret is in no part of a ticket, and not in the provider when it is printed', () => {
  const provider = createCloudinaryProvider({ ...CLOUD, apiSecret: new Secret(CLOUD.apiSecret) });
  const ticket = provider.createUploadTicket(TICKET_INPUT);
  assert.ok(!JSON.stringify(ticket).includes(CLOUD.apiSecret));
  for (const printed of [JSON.stringify(provider), inspect(provider, { depth: 5 }), String(provider)])
    assert.ok(!printed.includes(CLOUD.apiSecret));
});

test('Cloudinary: two tickets for the same key at the same second are identical, a later second changes the signature', () => {
  const provider = createCloudinaryProvider({ ...CLOUD, apiSecret: new Secret(CLOUD.apiSecret) });
  const a = provider.createUploadTicket(TICKET_INPUT);
  const b = provider.createUploadTicket({ ...TICKET_INPUT, now: T0 + 400 });
  const c = provider.createUploadTicket({ ...TICKET_INPUT, now: T0 + 1000 });
  assert.deepEqual(a, b);
  assert.notEqual(a.fields.signature, c.fields.signature);
});

test('Cloudinary: only images for now (documents and audio need private delivery, decision D7, Phase 6)', () => {
  const provider = createCloudinaryProvider({ ...CLOUD, apiSecret: new Secret(CLOUD.apiSecret) });
  for (const contentType of ['application/pdf', 'audio/webm', 'text/plain', 'image/svg+xml', 'text/html', ''])
    assert.throws(
      () => provider.createUploadTicket({ ...TICKET_INPUT, contentType }),
      /unsupported_content_type/,
      contentType,
    );
  for (const contentType of ['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
    assert.doesNotThrow(() => provider.createUploadTicket({ ...TICKET_INPUT, contentType }), contentType);
});

test('Cloudinary: a key that could alter the signed text or the address is refused', () => {
  const provider = createCloudinaryProvider({ ...CLOUD, apiSecret: new Secret(CLOUD.apiSecret) });
  for (const key of [
    '',
    '/lead',
    'a//b',
    'a/../b',
    'a b',
    'a&timestamp=1',
    'a=b',
    'a?b',
    'a#b',
    'a\\b',
    'x'.repeat(300),
    'ü/ö',
  ])
    assert.throws(() => provider.createUploadTicket({ ...TICKET_INPUT, key }), /invalid_key/, JSON.stringify(key));
});

test('Cloudinary: a provider cannot be built from half the settings or from a cloud name that would change the address', () => {
  const secret = new Secret(CLOUD.apiSecret);
  assert.throws(() => createCloudinaryProvider({ ...CLOUD, apiSecret: null }), /apiSecret/);
  assert.throws(
    () => createCloudinaryProvider({ ...CLOUD, apiSecret: CLOUD.apiSecret }),
    /apiSecret/,
    'a bare string would print in logs',
  );
  assert.throws(() => createCloudinaryProvider({ ...CLOUD, apiSecret: secret, cloudName: 'evil.com/x' }), /cloudName/);
  assert.throws(() => createCloudinaryProvider({ ...CLOUD, apiSecret: secret, apiKey: '' }), /apiKey/);
});

// ---- the contract, checked against the real provider and the test double alike
test('contract: a ticket must have the shape the browser code relies on, and no field may look like a secret', () => {
  const good = memoryProvider().createUploadTicket(TICKET_INPUT);
  assertTicketShape(good);
  const bad = (change, pattern) =>
    assert.throws(() => assertTicketShape({ ...good, ...change }), pattern, JSON.stringify(change));
  bad({ method: 'PUT' }, /method/);
  bad({ url: 'http://files.test/upload' }, /https/);
  bad({ url: 'javascript:alert(1)' }, /https/);
  bad({ fields: { a: 1 } }, /fields/);
  bad({ fields: { api_secret: 'x' } }, /secret/);
  bad({ fields: { Password: 'x' } }, /secret/);
  bad({ fileField: '' }, /fileField/);
  bad({ fileField: 'key' }, /fileField/);
  bad({ key: 'a b' }, /key/);
  bad({ expiresAt: 'soon' }, /expiresAt/);
  bad({ constraints: { contentType: 'image/png', maxBytes: 0 } }, /constraints/);
  bad({ provider: '' }, /provider/);
  assert.throws(() => assertTicketShape(null), /ticket/);
});

// ---- object keys
test('object keys: folder / institution / purpose / random id, each part restricted to safe characters', () => {
  const id = newObjectId();
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.equal(
    objectKey({ folder: 'exam-master', institutionId: 'abcDEF123', purpose: 'logo', id }),
    `exam-master/abcDEF123/logo/${id}`,
  );
  const seen = new Set(Array.from({ length: 2000 }, () => newObjectId()));
  assert.equal(seen.size, 2000, 'ids do not repeat');
  for (const part of [
    { folder: 'a/b' },
    { folder: '' },
    { institutionId: '../x' },
    { institutionId: 'a b' },
    { purpose: 'logo/../x' },
    { id: 'x y' },
    { id: '' },
  ])
    assert.throws(
      () => objectKey({ folder: 'exam-master', institutionId: 'inst1', purpose: 'logo', id, ...part }),
      /invalid_key_part/,
      JSON.stringify(part),
    );
});

// ---- settings
test('settings: Cloudinary is configured only when all three server variables are set; the secret stays masked', () => {
  const off = readServerEnv({ NODE_ENV: 'test' });
  assert.equal(off.storage.cloudinary.configured, false);
  assert.equal(off.storage.problem, null);
  assert.equal(createUploadProvider(off), null);

  const on = readServerEnv({
    NODE_ENV: 'test',
    CLOUDINARY_CLOUD_NAME: ' democloud ',
    CLOUDINARY_API_KEY: CLOUD.apiKey,
    CLOUDINARY_API_SECRET: CLOUD.apiSecret,
  });
  assert.equal(on.storage.cloudinary.configured, true);
  assert.equal(on.storage.cloudinary.cloudName, 'democloud');
  assert.equal(on.storage.cloudinary.folder, 'exam-master', 'default folder');
  assert.ok(on.storage.cloudinary.apiSecret instanceof Secret);
  assert.ok(!JSON.stringify(on).includes(CLOUD.apiSecret));
  assert.ok(!inspect(on, { depth: 10 }).includes(CLOUD.apiSecret));
  assert.equal(createUploadProvider(on).name, 'cloudinary');
  assert.deepEqual(on.problems, [], 'storage never adds a problem that would stop the rest of the server');
});

test('settings: a half-set or malformed Cloudinary setting turns uploads off, names the variable, never prints the value, and does not touch the rest of the server', () => {
  const base = {
    NODE_ENV: 'test',
    CLOUDINARY_CLOUD_NAME: 'democloud',
    CLOUDINARY_API_KEY: CLOUD.apiKey,
    CLOUDINARY_API_SECRET: CLOUD.apiSecret,
  };
  const cases = [
    [{ CLOUDINARY_API_SECRET: undefined }, 'CLOUDINARY_API_SECRET'],
    [{ CLOUDINARY_API_KEY: '' }, 'CLOUDINARY_API_KEY'],
    [{ CLOUDINARY_CLOUD_NAME: undefined }, 'CLOUDINARY_CLOUD_NAME'],
    [{ CLOUDINARY_CLOUD_NAME: 'evil.com/x' }, 'CLOUDINARY_CLOUD_NAME'],
    [{ CLOUDINARY_API_KEY: 'key with spaces' }, 'CLOUDINARY_API_KEY'],
    [{ CLOUDINARY_API_SECRET: 'short' }, 'CLOUDINARY_API_SECRET'],
    [{ CLOUDINARY_FOLDER: 'My Exams/../x' }, 'CLOUDINARY_FOLDER'],
  ];
  for (const [change, variable] of cases) {
    const env = readServerEnv({ ...base, ...change });
    assert.equal(env.storage.cloudinary.configured, false, JSON.stringify(change));
    assert.match(env.storage.problem.message, new RegExp(variable), JSON.stringify(change));
    for (const value of Object.values(change).filter((v) => v && v.length > 3))
      assert.ok(!env.storage.problem.message.includes(value), `the message printed the value of ${variable}`);
    assert.ok(!env.storage.problem.message.includes(CLOUD.apiSecret));
    assert.equal(createUploadProvider(env), null);
    assert.deepEqual(env.problems, []);
  }
  assert.equal(readServerEnv({ ...base, CLOUDINARY_FOLDER: 'exams-2026' }).storage.cloudinary.folder, 'exams-2026');
});
