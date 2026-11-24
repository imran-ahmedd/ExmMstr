import { invitationRoutes } from '../../../../server/api/invitations.js';
import { getRuntime } from '../../../../server/runtime.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = invitationRoutes(getRuntime).POST;
