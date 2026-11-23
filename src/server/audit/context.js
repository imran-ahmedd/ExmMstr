// The request details every audit entry carries. The address is only ever stored as a keyed hash plus a /24 prefix (writer.js).
export const auditWho = (ctx) => ({
  ip: ctx.ip,
  userAgent: ctx.request.headers.get('user-agent'),
  requestId: ctx.requestId,
});
