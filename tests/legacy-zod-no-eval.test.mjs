// zod 4 builds faster parsers with `new Function`, after probing once whether that works. Under our Content-Security-Policy (no 'unsafe-eval')
// the probe is refused, zod catches the error and carries on, but the browser still REPORTS the refusal as a script-src violation: one report
// per page load on every screen that loads the validators (found by the CSP end-to-end check, "NO violations on its public screens").
// The browser build therefore switches the compiled parsers off in src/legacy/validators/zod.js. This file pins that the browser validators
// never evaluate code, on any path they take.
//
// It must run before zod is first imported (zod probes once and remembers the answer), so it is its own file: node:test runs every file in a
// process of its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

// Installs a spy on the Function constructor (both `new Function(...)` and `Function(...)`) and returns the list it fills.
const SPY = `
  const evaluations = [];
  const RealFunction = globalThis.Function;
  globalThis.Function = new Proxy(RealFunction, {
    construct(target, args, newTarget) { evaluations.push(String(args.at(-1) ?? '').slice(0, 60)); return Reflect.construct(target, args, newTarget); },
    apply(target, thisArg, args) { evaluations.push(String(args.at(-1) ?? '').slice(0, 60)); return Reflect.apply(target, thisArg, args); },
  });
`;

test('control: zod, left to itself, does probe with new Function (so the check below can fail)', () => {
  // A separate process so the spy sees zod's very first object schema. If a zod release stops probing, this fails and the wrapper in
  // src/legacy/validators/zod.js can be reviewed (it would then be harmless but unnecessary).
  const script = `${SPY}
    const { z } = await import('zod');
    z.object({ a: z.string() }).safeParse({ a: 'x' });
    console.log(JSON.stringify(evaluations));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
  });
  assert.ok(JSON.parse(out).length >= 1, 'the spy must see zod probing; if it does not, this test proves nothing');
});

test('the browser validators never evaluate code: no probe, no compiled parser, valid or invalid input', async () => {
  const evaluations = [];
  const RealFunction = globalThis.Function;
  globalThis.Function = new Proxy(RealFunction, {
    construct(target, args, newTarget) {
      evaluations.push(String(args.at(-1) ?? '').slice(0, 60));
      return Reflect.construct(target, args, newTarget);
    },
    apply(target, thisArg, args) {
      evaluations.push(String(args.at(-1) ?? '').slice(0, 60));
      return Reflect.apply(target, thisArg, args);
    },
  });
  try {
    const { loginSchema, registerSchema, resetSchema, institutionSchema } =
      await import('../src/legacy/validators/auth.js');
    // every schema, valid and invalid, twice (a compiled parser would be built on the first parse and reused on the second)
    for (let round = 0; round < 2; round += 1) {
      assert.equal(loginSchema.safeParse({ email: 'a@b.co', password: 'x' }).success, true);
      assert.equal(loginSchema.safeParse({ email: 'nope', password: '' }).success, false);
      assert.equal(resetSchema.safeParse({ email: 'a@b.co' }).success, true);
      assert.equal(resetSchema.safeParse({ email: '' }).success, false);
      assert.equal(
        registerSchema.safeParse({ name: 'Ab', email: 'a@b.co', password: '123456', confirm: '123456' }).success,
        true,
      );
      assert.equal(registerSchema.safeParse({ name: 'A', email: 'x', password: '1', confirm: '2' }).success, false);
      assert.equal(institutionSchema.safeParse({ name: 'Dhaka School', type: 'school' }).success, true);
      assert.equal(institutionSchema.safeParse({ name: '', type: '' }).success, false);
    }
  } finally {
    globalThis.Function = RealFunction;
  }
  assert.deepEqual(evaluations, [], 'the browser validators evaluated code; the CSP has no unsafe-eval');
});
