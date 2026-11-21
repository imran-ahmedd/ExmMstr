// Any /api/* path that has no route answers with JSON 404. Without this, the app's catch-all page would answer unknown API paths with
// the HTML shell and status 200, which hides typos and confuses clients that expect JSON.
import { defineRoute } from '../http/route.js';
import { httpError } from '../http/errors.js';

export const notFoundRoute = (runtime) =>
  defineRoute(
    {
      name: 'api.not_found',
      limit: 'sessionRead',
      csrf: false, // an unknown path is a 404 for every method, not a 403 for POST
      allowConfigProblems: true,
      handler: () => {
        throw httpError.notFound('route_not_found', 'There is no such API route.');
      },
    },
    runtime,
  );
