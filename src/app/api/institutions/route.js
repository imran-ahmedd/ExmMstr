import { institutionRoutes } from '../../../server/api/institutions.js';
import { getRuntime } from '../../../server/runtime.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = institutionRoutes(getRuntime).POST;
