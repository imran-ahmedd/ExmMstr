// Root layout of the Next.js shell. It reproduces what index.html did for the Vite build: document metadata, the Google Fonts the
// print layouts depend on, and the theme script that sets the dark class before the first paint (no flash).
import { headers } from 'next/headers';
import '../legacy/index.css';

const basePath = process.env.NEXT_PUBLIC_BASE_PATH || '';

export const metadata = {
  title: 'EXAM MASTER',
  manifest: `${basePath}/manifest.webmanifest`,
  icons: {
    icon: [{ url: `${basePath}/favicon.svg`, type: 'image/svg+xml' }],
    apple: `${basePath}/icons/apple-touch-icon.png`,
  },
  appleWebApp: { capable: true, title: 'EXAM MASTER', statusBarStyle: 'default' },
  // Next emits mobile-web-app-capable for `appleWebApp.capable`; index.html also carries the Apple-prefixed tag older iOS versions read.
  other: { 'apple-mobile-web-app-capable': 'yes' },
};

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#0E2F26',
};

const FONTS_URL =
  'https://fonts.googleapis.com/css2?family=Hind+Siliguri:wght@400;500;600;700&family=Noto+Sans+Bengali:wght@400;500;600;700&family=Noto+Serif+Bengali:wght@400;500;600;700&family=Tiro+Bangla&family=Source+Serif+4:wght@400;600;700&family=JetBrains+Mono:wght@400;500&display=swap';

// Same logic as the inline script in the legacy index.html: the stored choice wins, otherwise follow the operating system.
const THEME_SCRIPT = `try{var t=localStorage.getItem('em-theme');if(t==='dark'||(!t&&window.matchMedia('(prefers-color-scheme: dark)').matches))document.documentElement.classList.add('dark')}catch(e){}`;

export default async function RootLayout({ children }) {
  // The proxy (src/proxy.js) gives every page request a nonce for the Content-Security-Policy; the inline script must carry it.
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    // suppressHydrationWarning: the theme script adds a class to <html> before React hydrates.
    <html lang="en" suppressHydrationWarning>
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link href={FONTS_URL} rel="stylesheet" />
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
