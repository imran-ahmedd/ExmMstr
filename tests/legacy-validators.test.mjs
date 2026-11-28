// The browser forms (sign in, register, reset password, create institution) validate with zod schemas through @hookform/resolvers.
// This pins the pair: a resolver release that cannot read the errors of the installed zod makes every invalid submission throw instead of
// showing the message next to the field (@hookform/resolvers 3 + zod 4 does exactly that: it looks for `error.errors`, which zod 4 removed).
// The browser-level version of the same check is in tests/e2e/parity.e2e.mjs ("forms validate in the browser").
import test from 'node:test';
import assert from 'node:assert/strict';
import { zodResolver } from '@hookform/resolvers/zod';
import { institutionSchema, loginSchema, registerSchema, resetSchema } from '../src/legacy/validators/auth.js';

const run = (schema, values) =>
  zodResolver(schema)(values, undefined, { fields: {}, shouldUseNativeValidation: false });
const messages = (errors) => Object.fromEntries(Object.entries(errors).map(([k, v]) => [k, v.message]));

test('sign in: invalid input comes back as messages per field, valid input as trimmed values', async () => {
  const bad = await run(loginSchema, { email: 'not-an-email', password: '' });
  assert.deepEqual(messages(bad.errors), { email: 'Enter a valid email address', password: 'Enter your password' });
  assert.deepEqual(bad.values, {});
  const good = await run(loginSchema, { email: ' teacher@example.com ', password: 'x' });
  assert.deepEqual(good.errors, {});
  assert.deepEqual(good.values, { email: 'teacher@example.com', password: 'x' });
});

test('password reset: the e-mail is validated', async () => {
  assert.deepEqual(messages((await run(resetSchema, { email: 'nope' })).errors), {
    email: 'Enter a valid email address',
  });
  assert.deepEqual((await run(resetSchema, { email: 'a@b.co' })).errors, {});
});

test('register: name, e-mail, password length and the confirmation are validated, the mismatch lands on the confirm field', async () => {
  const bad = await run(registerSchema, { name: 'A', email: 'x', password: '123', confirm: '456' });
  assert.equal(bad.errors.name.message, 'Enter your name');
  assert.equal(bad.errors.email.message, 'Enter a valid email address');
  assert.equal(bad.errors.password.message, 'Password must be at least 6 characters');
  const mismatch = await run(registerSchema, { name: 'Ab', email: 'a@b.co', password: '123456', confirm: '1234567' });
  assert.deepEqual(messages(mismatch.errors), { confirm: 'Passwords do not match' });
  const good = await run(registerSchema, { name: ' Ab ', email: 'a@b.co', password: '123456', confirm: '123456' });
  assert.deepEqual(good.errors, {});
  assert.equal(good.values.name, 'Ab');
});

test('institution form: name and type are required, optional fields may be empty, a web address must parse', async () => {
  const bad = await run(institutionSchema, { name: '', type: '', website: 'nope', email: 'x' });
  assert.equal(bad.errors.name.message, 'Enter the institution name');
  assert.equal(bad.errors.type.message, 'Choose a type');
  assert.equal(bad.errors.website.message, 'Enter a full address starting with https://');
  assert.equal(bad.errors.email.message, 'Enter a valid email address');
  const empty = await run(institutionSchema, { name: 'Dhaka School', type: 'school', website: '', email: '' });
  assert.deepEqual(empty.errors, {});
  // zod 3 accepted a non-ASCII host and zod 4's own .url() does not; the form keeps the old behaviour
  const idn = await run(institutionSchema, { name: 'Dhaka School', type: 'school', website: 'https://ইমরান.বাংলা' });
  assert.deepEqual(idn.errors, {});
});
