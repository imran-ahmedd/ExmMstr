// Browser helpers shared by the end-to-end suites.
import { chromium } from 'playwright';

// Hosts that are allowed to fail: web fonts are fetched from Google, which a locked-down CI or sandbox may block. Nothing else may fail.
const OPTIONAL_HOSTS = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);

export async function launchBrowser() {
  return chromium.launch();
}

/** A fresh context + page that records everything that should never happen. Service workers are blocked unless a test opts in. */
export async function openObserved(
  browser,
  baseURL,
  { serviceWorkers = 'block', viewport = { width: 1280, height: 800 }, colorScheme, init } = {},
) {
  const context = await browser.newContext({
    serviceWorkers,
    viewport,
    baseURL,
    ...(colorScheme ? { colorScheme } : {}),
  });
  const page = await context.newPage();
  const problems = [];
  const origin = new URL(baseURL).origin;
  page.on('pageerror', (e) => problems.push(`pageerror: ${String(e).slice(0, 200)}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    if (/Failed to load resource/.test(m.text())) return; // judged by the requestfailed / response checks below
    problems.push(`console.error: ${m.text().slice(0, 200)}`);
  });
  page.on('requestfailed', (r) => {
    const host = new URL(r.url()).host;
    if (!OPTIONAL_HOSTS.has(host))
      problems.push(`request failed: ${r.url().slice(0, 140)} (${r.failure()?.errorText})`);
  });
  page.on('response', (r) => {
    if (r.url().startsWith(origin) && r.status() >= 400) problems.push(`HTTP ${r.status()}: ${r.url().slice(0, 140)}`);
  });
  if (init) await context.addInitScript(init);
  return { context, page, problems };
}

/** Waits until the app has painted something and stopped changing (Firebase auth settles, lazy routes load). */
export async function settle(page, { timeoutMs = 15_000 } = {}) {
  const started = Date.now();
  let last = '';
  let stableSince = 0;
  while (Date.now() - started < timeoutMs) {
    const text = await page.evaluate(() =>
      (document.getElementById('root')?.innerText ?? '').replace(/\s+/g, ' ').trim(),
    );
    if (text.length > 10 && text === last) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince >= 400) return text;
    } else {
      stableSince = 0;
      last = text;
    }
    await page.waitForTimeout(100);
  }
  throw new Error(`The page never settled (last text: ${JSON.stringify(last.slice(0, 80))}) at ${page.url()}`);
}

export const pathOf = (page) => {
  const u = new URL(page.url());
  return u.pathname + u.search + u.hash;
};
