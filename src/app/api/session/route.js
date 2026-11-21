import { sessionRoutes } from '../../../server/api/session.js';
import { getRuntime } from '../../../server/runtime.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const routes = sessionRoutes(getRuntime);
export const POST = routes.POST;
export const GET = routes.GET;
export const DELETE = routes.DELETE;
