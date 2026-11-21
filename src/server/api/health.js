// GET /api/health: liveness plus a coarse configuration check, for uptime monitors and for whoever is setting the server up.
// It reveals no secret, no project id and no stack: only booleans and the problem CODES (never their text or the values behind them).
import { defineRoute } from '../http/route.js';
import { json } from '../http/respond.js';

export const healthRoutes = (runtime) => ({
  GET: defineRoute(
    {
      name: 'health.get',
      limit: 'sessionRead',
      auth: 'none',
      allowConfigProblems: true,
      handler: ({ env, now, requestId }) => {
        const problems = env.problems.map((p) => p.code);
        const ok = problems.length === 0;
        return json(
          {
            status: ok ? 'ok' : 'misconfigured',
            buildId: env.buildId,
            time: new Date(now()).toISOString(),
            server: { firebaseConfigured: env.firebase.configured, sessionsEnabled: env.sessions.enabled },
            ...(ok ? {} : { problems }),
          },
          { status: ok ? 200 : 503, requestId },
        );
      },
    },
    runtime,
  ),
});
