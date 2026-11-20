// Registers the service worker (public/sw.js). Production builds only: in `npm run dev` a service worker would just get in the way.
import { env, BASE_URL } from '../env.js';

export function registerServiceWorker() {
  if (!env.PROD || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  const register = () => {
    // The build id in the URL makes every deploy a "new" worker, so installed apps update by themselves (see public/sw.js).
    const version = env.BUILD_ID ? `?v=${encodeURIComponent(env.BUILD_ID)}` : '';
    navigator.serviceWorker.register(`${BASE_URL}sw.js${version}`).catch(() => { /* the app works fine without it */ });
  };
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
