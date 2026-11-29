// POST /api/uploads: "may I upload this file?" -> an upload ticket. The skeleton of file uploads (Phase 2, work package 2.7); the file
// features themselves (attachments, previews, voice) are Phase 6.
//
// The file bytes never come here: the browser posts them straight to the storage provider with the ticket, so a free serverless plan's
// request-size cap does not matter and no file is ever held by the server. Files are never kept in Firebase's file storage.
//
// What decides, in this order: the session (who), the schema (purpose, type, size, name; unknown keys refused), whether the purpose is
// available yet, the membership and role of THIS institution (a stranger is told "not found", exactly as if the institution did not
// exist), whether this server has a provider, and the provider's own ticket, which must keep its contract before it is sent. The key
// (where the file will live) is made here: folder / institution / purpose / 128 random bits. The request cannot choose it.
//
// Not wired into the app yet: the legacy app still uploads with an unsigned preset (src/legacy/services/uploadService.js). Switching it
// needs the real Cloudinary account (decision D7) and one design change: today the institution logo is uploaded BEFORE the institution
// exists, and a ticket needs a membership. See docs/phase-2/03-SERVER-FOUNDATION.md, "Uploads".
import { roleCan } from '../../shared/permissions/index.js';
import { UPLOAD_PURPOSES, uploadRequestInput } from '../../shared/schemas/server.js';
import { loadAccess } from '../data/tenant.js';
import { assertServerEnv } from '../env.js';
import { httpError } from '../http/errors.js';
import { json } from '../http/respond.js';
import { defineRoute } from '../http/route.js';
import { assertTicketShape } from '../storage/contract.js';
import { newObjectId, objectKey } from '../storage/keys.js';

// Who may ask for what. `anyOf: null` means any member of the institution; a list means the role needs at least one of the permissions.
// `live: false` purposes are refused until Phase 6 (they need private delivery, decision D7). Every purpose of UPLOAD_PURPOSES must be
// listed here (a test pins it), so a new purpose cannot be added without deciding who may use it.
export const UPLOAD_RULES = {
  logo: { live: true, anyOf: ['institution.manage', 'papers.create'] }, // the institution's logo, or the logo in a paper's heading
  avatar: { live: true, anyOf: null }, // one's own profile picture
  'question-image': { live: true, anyOf: ['questions.create'] },
  attachment: { live: false },
  'voice-message': { live: false },
};

export async function createUploadTicket(ctx) {
  const { body, user, runtime, env, requestId } = ctx;
  assertServerEnv(env);
  const rule = UPLOAD_RULES[body.purpose];
  if (!rule?.live)
    throw httpError.unprocessable([
      { path: 'purpose', code: 'not_available', message: 'This kind of upload is not available yet.' },
    ]);

  // Two reads, nothing written. A plain read is enough: the answer is used once, for this ticket, and expires with it.
  const access = await loadAccess({ get: (ref) => ref.get() }, runtime.db(), {
    uid: user.uid,
    institutionId: body.institutionId,
    now: ctx.now(),
  });
  if (rule.anyOf && !rule.anyOf.some((permission) => roleCan(access.role, permission)))
    throw httpError.forbidden('forbidden', 'Your role does not allow this.', { details: { permission: rule.anyOf } });

  // After the permission check on purpose: someone who is not a member learns nothing, not even whether uploads are set up.
  const provider = runtime.uploadProvider();
  if (!provider) {
    runtime.log('uploads.unavailable', {
      level: 'warn',
      requestId,
      reason: env.storage.problem?.message ?? 'No storage provider is configured.',
    });
    throw httpError.unavailable('uploads_not_configured', 'File uploads are not set up on this server.');
  }

  const key = objectKey({
    folder: provider.keyPrefix,
    institutionId: body.institutionId,
    purpose: body.purpose,
    id: newObjectId(),
  });
  const ticket = assertTicketShape(
    provider.createUploadTicket({
      key,
      contentType: body.contentType,
      maxBytes: UPLOAD_PURPOSES[body.purpose].maxBytes,
      now: ctx.now(),
    }),
  );
  return json({ ok: true, ticket }, { requestId });
}

export const uploadRoutes = (runtime) => ({
  POST: defineRoute(
    {
      name: 'upload.ticket',
      auth: 'required',
      userLimit: 'upload',
      body: uploadRequestInput,
      handler: createUploadTicket,
    },
    runtime,
  ),
});
