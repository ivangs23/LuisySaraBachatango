import type { NextConfig } from "next";
import { withSentryConfig } from '@sentry/nextjs'

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? '';
const SUPABASE_HOST = SUPABASE_URL.replace(/^https?:\/\//, '') || '*.supabase.co';
// next/image remotePatterns needs a concrete hostname; fall back to the
// production project host if the env var is unset at build time.
const SUPABASE_IMAGE_HOST = SUPABASE_URL.replace(/^https?:\/\//, '') || 'jytokoxbsykoyifzbjkd.supabase.co';

// Solo con la base de datos local de las pruebas de navegador: en producción es
// *.supabase.co y esto queda vacío.
const LOCAL_SUPABASE_CONNECT = /^http:\/\/(127\.0\.0\.1|localhost):/.test(SUPABASE_URL)
  ? ` ${SUPABASE_URL} ${SUPABASE_URL.replace(/^http/, 'ws')}`
  : '';

const nextConfig: NextConfig = {
  experimental: {
    serverActions: {
      bodySizeLimit: '10mb',
    },
  },
  images: {
    // AVIF pesa ~20 % menos que WebP en fotografía y lo soportan el navegador
    // de Instagram en iOS 16+ y Android. Next cae a WebP solo donde haga falta.
    formats: ['image/avif', 'image/webp'],
    // 24h. Avatars and thumbnails change rarely; reduces re-optimization cost.
    minimumCacheTTL: 86400,
    remotePatterns: [
      {
        protocol: 'https',
        hostname: SUPABASE_IMAGE_HOST,
        port: '',
        pathname: '/storage/v1/object/public/**',
      },
      {
        protocol: 'https',
        hostname: 'flagcdn.com',
        pathname: '/w40/**',
      },
      {
        protocol: 'https',
        hostname: 'flagcdn.com',
        pathname: '/w80/**',
      },
    ],
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-XSS-Protection', value: '1; mode=block' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          {
            key: 'Content-Security-Policy',
            // 'unsafe-inline' in script-src is required because Next.js inlines runtime config
            // and JSON-LD scripts. Removing it would require switching to nonces (larger refactor).
            value: [
              "default-src 'self'",
              // Cada host aquí puede ejecutar JS en el dominio con plena
              // confianza. Los tres últimos son los mínimos para GA4, Meta
              // Pixel y Vercel Analytics — no ampliar "por si acaso": ante un
              // proveedor que no carga, leer primero el error exacto de CSP.
              `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === 'development' ? " 'unsafe-eval'" : ''} https://js.stripe.com https://*.mux.com https://www.instagram.com https://platform.instagram.com https://www.gstatic.com https://www.googletagmanager.com https://connect.facebook.net https://va.vercel-scripts.com`,
              "style-src 'self' 'unsafe-inline'",
              `img-src 'self' data: blob: https://${SUPABASE_HOST} https://image.mux.com https://*.googleusercontent.com https://flagcdn.com https://*.cdninstagram.com https://*.fbcdn.net https://www.google-analytics.com https://www.googletagmanager.com https://www.facebook.com`,
              "media-src 'self' blob: https://stream.mux.com https://*.mux.com",
              // hls.js (inside Mux Player) spawns blob: workers; without an
              // explicit worker-src, CSP3 falls back to default-src and blocks them.
              "worker-src 'self' blob:",
              `connect-src 'self' https://*.supabase.co https://api.stripe.com https://*.mux.com https://www.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com https://connect.facebook.net https://www.facebook.com https://*.vercel-insights.com https://www.instagram.com https://graph.instagram.com${LOCAL_SUPABASE_CONNECT}`,
              "frame-src 'self' https://js.stripe.com https://hooks.stripe.com https://open.spotify.com https://www.instagram.com https://www.facebook.com",
              "frame-ancestors 'none'",
              "base-uri 'self'",
              "form-action 'self'",
            ].join('; '),
          },
        ],
      },
      {
        // Los iconos no cambian entre despliegues y hasta ahora se
        // revalidaban en cada visita (`max-age=0, must-revalidate`): 136 KB
        // por delante del contenido en cada carga móvil de la landing. Next
        // sirve `/favicon.ico` con un hash en la query, así que un cacheado
        // largo no deja iconos viejos pegados: al cambiar el fichero cambia
        // la URL.
        source: '/:icon(favicon.ico|icon.png|apple-icon.png)',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
        ],
      },
    ];
  },
};

export default withSentryConfig(nextConfig, {
  silent: !process.env.SENTRY_AUTH_TOKEN,
  org: process.env.SENTRY_ORG,
  project: 'javascript-nextjs-mx',
  authToken: process.env.SENTRY_AUTH_TOKEN,
  tunnelRoute: '/monitoring',
})
