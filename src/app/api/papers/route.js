import { paperRoutes } from '../../../server/api/papers.js';
import { getRuntime } from '../../../server/runtime.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = paperRoutes(getRuntime).POST;
