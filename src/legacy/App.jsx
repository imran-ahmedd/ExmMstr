import { useEffect } from 'react';
import { BrowserRouter } from 'react-router-dom';
import AppRoutes from './routes/AppRoutes.jsx';
import SetupScreen from './pages/SetupScreen.jsx';
import { isFirebaseConfigured } from './firebase/config.js';
import { useAuthStore } from './store/authStore.js';
import { env } from './env.js';

// BASE_PATH is '' at a domain root and '/REPO' on a GitHub Pages project site; the router wants '/' for the root.
const basename = env.BASE_PATH || '/';

export default function App() {
  useEffect(() => { useAuthStore.getState().init(); }, []);
  if (!isFirebaseConfigured) return <SetupScreen />;
  return (
    <BrowserRouter basename={basename}>
      <AppRoutes />
    </BrowserRouter>
  );
}
