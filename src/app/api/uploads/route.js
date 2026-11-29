import { uploadRoutes } from '../../../server/api/uploads.js';
import { getRuntime } from '../../../server/runtime.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = uploadRoutes(getRuntime).POST;
