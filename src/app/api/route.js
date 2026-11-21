// "/api" itself (the catch-all next to it needs at least one more segment).
import { notFoundRoute } from '../../server/api/notFound.js';
import { getRuntime } from '../../server/runtime.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const route = notFoundRoute(getRuntime);
export const GET = route;
export const POST = route;
export const PUT = route;
export const PATCH = route;
export const DELETE = route;
export const OPTIONS = route;
