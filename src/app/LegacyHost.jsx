'use client';
// Mounts the legacy app in the browser only. It depends on browser-only APIs (Firebase Auth state, IndexedDB, window.print), so it
// is never rendered on the server. The #root wrapper is required by the legacy CSS (html, body, #root { height: 100% }).
import dynamic from 'next/dynamic';

const LegacyApp = dynamic(() => import('../legacy/bootstrap.jsx'), { ssr: false });

export default function LegacyHost() {
  return (
    <div id="root">
      <LegacyApp />
    </div>
  );
}
