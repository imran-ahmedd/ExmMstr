// The browser's one door to zod: import { z } from here, never from 'zod' (eslint.config.js enforces it).
//
// zod 4 creates faster parsers with `new Function` and probes once, when the first object schema is created, whether that works. Our
// Content-Security-Policy has no 'unsafe-eval' (and must not get it), so the probe is refused. zod catches the refusal and falls back, but the
// browser still reports it as a script-src violation: one report per page load. The forms here parse a handful of short strings, so
// the compiled parsers would buy nothing. `jitless` skips the probe and the compiled parsers; it has to be set before the first
// schema is created, which is why the setting lives in the module that every schema module imports `z` from.
//
// The server keeps zod's fast path: Node has no such policy, and there the request bodies are larger.
// tests/legacy-zod-no-eval.test.mjs fails if any browser validator evaluates code.
import { z } from 'zod';

z.config({ jitless: true });

export { z };
