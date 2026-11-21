// The ONLY place the Admin SDK is initialised. Everything else asks for `auth` / `db` through the runtime (src/server/runtime.js),
// so tests can hand in fakes and importing a route module never needs credentials.
//
// Only these Admin entry points are used: firebase-admin/app, /auth, /firestore. There is no Storage entry point: Firebase Storage
// is forbidden (master prompt, section 2). firebase-admin lists @google-cloud/storage as an optional dependency of its storage
// module; package.json "overrides" replaces it with an empty package, so it is not installed at all (docs/phase-2/03-SERVER-FOUNDATION.md).
//
// Firestore keeps its default of rejecting `undefined` field values: a server write that builds a document with a missing field
// should fail loudly in tests, not silently drop the field.
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { FieldValue, Timestamp, getFirestore } from 'firebase-admin/firestore';
import { assertServerEnv } from '../env.js';

const APP_NAME = 'exam-master-server';

export function getAdminApp(env) {
  assertServerEnv(env, { need: 'firebase' });
  const existing = getApps().find((app) => app.name === APP_NAME); // survives hot reloads in `next dev`
  if (existing) return existing;
  const { projectId, clientEmail, privateKey, emulatorMode } = env.firebase;
  if (emulatorMode) return initializeApp({ projectId }, APP_NAME); // the emulators need no credentials
  return initializeApp(
    { credential: cert({ projectId, clientEmail, privateKey: privateKey.reveal() }), projectId },
    APP_NAME,
  );
}

export const getAdminAuth = (env) => getAuth(getAdminApp(env));
export const getAdminDb = (env) => getFirestore(getAdminApp(env));

export { FieldValue, Timestamp };
