import { questionRoutes } from '../../../server/api/questions.js';
import { getRuntime } from '../../../server/runtime.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = questionRoutes(getRuntime).POST;
