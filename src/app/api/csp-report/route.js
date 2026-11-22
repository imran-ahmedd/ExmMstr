import { cspReportRoutes } from '../../../server/api/cspReport.js';
import { getRuntime } from '../../../server/runtime.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const routes = cspReportRoutes(getRuntime);
export const POST = routes.POST;
