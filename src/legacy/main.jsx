// Entry point of the legacy Vite build (the rollback target while the Next.js shell is signed off).
// The provider tree and start-up live in bootstrap.jsx, shared with the Next.js shell.
import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import LegacyBootstrap from './bootstrap.jsx';

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <LegacyBootstrap />
  </React.StrictMode>,
);
