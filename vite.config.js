import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { resolvePublicEnv } from './config/public-env.mjs';

// URL path the site is served from.
// - local dev and Vercel: '/' (default)
// - GitHub Pages project site (https://USER.github.io/REPO/): the deploy workflow sets BASE_PATH=/REPO/ by itself
const base = process.env.BASE_PATH || '/';

// This is the legacy build (the rollback target while the Next.js shell is signed off). The legacy code reads its settings
// from src/legacy/env.js, which uses `process.env.NEXT_PUBLIC_*` literals so the very same file also builds under Next.js.
// Vite replaces those literals here from .env files and the real environment; the old VITE_* names are honoured as well.
export default defineConfig(({ mode }) => {
  const publicEnv = resolvePublicEnv({ ...loadEnv(mode, process.cwd(), ''), ...process.env }, base);
  const define = Object.fromEntries(
    Object.entries(publicEnv).map(([key, value]) => [`process.env.${key}`, JSON.stringify(value)]),
  );

  return {
    base,
    define,
    plugins: [react()],
    server: { host: true, port: 5173 },
    build: {
      chunkSizeWarningLimit: 1200,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('/firebase/') || id.includes('/@firebase/')) return 'firebase';
            if (id.includes('/@tiptap/') || id.includes('/prosemirror-')) return 'editor';
            if (id.includes('/recharts/') || id.includes('/d3-')) return 'charts';
            if (id.includes('/docx/') || id.includes('/jszip/')) return 'export';
            return undefined;
          },
        },
      },
    },
  };
});
