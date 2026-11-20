// The legacy app's provider tree and start-up, shared by BOTH entry points so they cannot drift apart:
//   - src/legacy/main.jsx   (Vite build: createRoot into #root)
//   - src/app/LegacyHost.jsx (Next.js shell: dynamic import, browser only)
// It deliberately does not import index.css: each entry loads the stylesheet in the way its bundler prefers.
import { useEffect } from 'react';
import App from './App.jsx';
import ErrorBoundary from './components/common/ErrorBoundary.jsx';
import { I18nProvider } from './i18n/index.jsx';
import { ToastProvider } from './components/common/Toast.jsx';
import { ConfirmProvider } from './components/common/Confirm.jsx';
import { registerServiceWorker } from './pwa/register.js';
import './pwa/install.js'; // starts listening for the browser's install prompt right away

export default function LegacyBootstrap() {
  useEffect(() => {
    registerServiceWorker();
  }, []);

  return (
    <ErrorBoundary>
      <I18nProvider>
        <ToastProvider>
          <ConfirmProvider>
            <App />
          </ConfirmProvider>
        </ToastProvider>
      </I18nProvider>
    </ErrorBoundary>
  );
}
