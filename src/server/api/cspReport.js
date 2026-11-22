// POST /api/csp-report: where browsers send Content-Security-Policy violation reports (the `report-uri` of the policy).
//
// Reports are NOT stored. Each one becomes a single log line with a short whitelist of fields, so the deployment's log viewer shows
// what the policy would have blocked. Anyone on the internet can post here, so: tight rate limit, tiny body cap, no authentication
// and no side effect except the log line, and query strings / fragments are stripped from every URL (they can carry tokens).
import { z } from 'zod';
import { defineRoute } from '../http/route.js';

const MAX_REPORTS = 10;
const SHORT = 200;

/** "https://x.test/a/b?token=1#f" -> "https://x.test/a/b". Keywords such as "inline" or "eval" stay as they are. */
export function scrubUri(value) {
  if (typeof value !== 'string') return undefined;
  const v = value.trim().slice(0, 2000);
  try {
    const u = new URL(v);
    if (u.protocol === 'http:' || u.protocol === 'https:') return `${u.origin}${u.pathname}`.slice(0, SHORT);
    return `${u.protocol}`.slice(0, SHORT); // data:, blob:, chrome-extension: ... only the scheme
  } catch {
    return v.replace(/[^\w:./'-]/g, '').slice(0, SHORT);
  }
}

const text = (v) => (typeof v === 'string' ? v.replace(/[\r\n\t]/g, ' ').slice(0, SHORT) : undefined);
const num = (v) => (Number.isInteger(v) && v >= 0 && v < 1e9 ? v : undefined);

function fromLegacy(r) {
  return {
    documentUri: scrubUri(r['document-uri']),
    blockedUri: scrubUri(r['blocked-uri']),
    violatedDirective: text(r['violated-directive']),
    effectiveDirective: text(r['effective-directive']),
    disposition: text(r.disposition),
    sourceFile: scrubUri(r['source-file']),
    line: num(r['line-number']),
    column: num(r['column-number']),
  };
}

function fromReportingApi(r) {
  const b = r.body ?? {};
  return {
    documentUri: scrubUri(b.documentURL ?? r.url),
    blockedUri: scrubUri(b.blockedURL),
    violatedDirective: text(b.violatedDirective ?? b.effectiveDirective),
    effectiveDirective: text(b.effectiveDirective),
    disposition: text(b.disposition),
    sourceFile: scrubUri(b.sourceFile),
    line: num(b.lineNumber),
    column: num(b.columnNumber),
  };
}

/** Accepts both report formats browsers use and returns at most MAX_REPORTS clean objects (anything unrecognised is dropped). */
export function normalizeReports(payload) {
  const out = [];
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && payload['csp-report']) {
    if (typeof payload['csp-report'] === 'object' && payload['csp-report']) out.push(fromLegacy(payload['csp-report']));
  } else if (Array.isArray(payload)) {
    for (const r of payload.slice(0, MAX_REPORTS))
      if (r && typeof r === 'object' && r.type === 'csp-violation') out.push(fromReportingApi(r));
  }
  return out
    .slice(0, MAX_REPORTS)
    .map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined && v !== '')));
}

export const cspReportRoutes = (runtime) => ({
  POST: defineRoute(
    {
      name: 'csp.report',
      limit: 'report',
      auth: 'none',
      csrf: false, // browsers send reports without our header; the endpoint changes nothing but the log
      allowConfigProblems: true,
      maxBodyBytes: 8 * 1024,
      bodyTypes: ['application/csp-report', 'application/reports+json', 'application/json'],
      body: z.unknown(),
      handler: ({ body, runtime: rt, requestId }) => {
        for (const report of normalizeReports(body)) rt.log('csp.violation', { level: 'warn', requestId, ...report });
        return new Response(null, { status: 204 });
      },
    },
    runtime,
  ),
});
