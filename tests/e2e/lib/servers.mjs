// Starts the two builds the parity suite compares, each on its own free port, and stops them afterwards.
//   legacy  = `vite preview` of dist/      (npm run build)
//   next    = `next start` of .next/       (npm run build:next)
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url, child, label, timeoutMs = 60_000) {
  const started = Date.now();
  let exited = null;
  child.once('exit', (code) => (exited = code));
  while (Date.now() - started < timeoutMs) {
    if (exited !== null) throw new Error(`${label} exited early with code ${exited}\n${child.tail()}`);
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.status < 500) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${label} did not answer on ${url} within ${timeoutMs} ms\n${child.tail()}`);
}

function launch(label, args, env = {}) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let buffer = '';
  const keep = (d) => (buffer = (buffer + d).slice(-4000));
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  child.tail = () => `--- last ${label} output ---\n${buffer}`;
  return child;
}

export function requireBuilds({ legacy = true, next = true } = {}) {
  const missing = [];
  if (legacy && !existsSync(path.join(ROOT, 'dist', 'index.html'))) missing.push('dist/ (run: npm run build)');
  if (next && !existsSync(path.join(ROOT, '.next', 'BUILD_ID'))) missing.push('.next/ (run: npm run build:next)');
  if (missing.length) throw new Error(`Missing build output: ${missing.join(', ')}`);
}

// `stop()` resolves once the process has really exited, so the same port can be reused to simulate a server that went away and came back.
function stopper(child) {
  return () =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill('SIGTERM');
    });
}

export async function startLegacy({ port } = {}) {
  port ??= await freePort();
  const child = launch('vite preview', [
    path.join(ROOT, 'node_modules/vite/bin/vite.js'),
    'preview',
    '--port',
    String(port),
    '--strictPort',
    '--host',
    '127.0.0.1',
  ]);
  const baseURL = `http://127.0.0.1:${port}`;
  await waitForHttp(`${baseURL}/`, child, 'vite preview');
  return { name: 'legacy (Vite)', baseURL, port, stop: stopper(child) };
}

export async function startNext({ port, env = {} } = {}) {
  port ??= await freePort();
  const child = launch(
    'next start',
    [path.join(ROOT, 'node_modules/next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'],
    env,
  );
  const baseURL = `http://127.0.0.1:${port}`;
  await waitForHttp(`${baseURL}/`, child, 'next start');
  return { name: 'shell (Next.js)', baseURL, port, stop: stopper(child) };
}
