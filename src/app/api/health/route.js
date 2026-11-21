import { healthRoutes } from '../../../server/api/health.js';
import { getRuntime } from '../../../server/runtime.js';

export const runtime = 'nodejs'; // Next's segment option (not the server runtime object): the Admin SDK needs Node
export const dynamic = 'force-dynamic';

const routes = healthRoutes(getRuntime);
export const GET = routes.GET;
