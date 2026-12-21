import { createClient } from '@supabase/supabase-js';

function normalizeSupabaseUrl(raw?: string): string | null {
  if (!raw) return null;
  const candidate = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!candidate) return null;
  try {
    let parsed = new URL(candidate);
    if (parsed.hostname.endsWith('google.com') && parsed.pathname === '/url') {
      const inner = parsed.searchParams.get('q') || parsed.searchParams.get('url');
      if (inner) {
        parsed = new URL(inner);
      }
    }
    if (parsed.protocol === 'https:' && !parsed.hostname.endsWith('google.com')) {
      return parsed.origin;
    }
  } catch {
    // Ignore malformed URL
  }
  return null;
}

function normalizeAnonKey(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '');
  return trimmed.startsWith('eyJ') || trimmed.startsWith('sb_publishable_') ? trimmed : null;
}

const SUPABASE_URL = normalizeSupabaseUrl((import.meta as any).env?.VITE_SUPABASE_URL);
const SUPABASE_ANON_KEY = normalizeAnonKey((import.meta as any).env?.VITE_SUPABASE_ANON_KEY);

export const isSupabaseConfigured = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

if (!isSupabaseConfigured && typeof console !== 'undefined') {
  console.error(
    '[Supabase] VITE_SUPABASE_URL and/or VITE_SUPABASE_ANON_KEY are missing or invalid. Configure them in Settings > Secrets to enable authentication and database persistence.'
  );
}

const EFFECTIVE_URL = SUPABASE_URL || 'https://unconfigured.invalid';
const EFFECTIVE_KEY = SUPABASE_ANON_KEY || 'unconfigured';

let proxyStatus: 'unknown' | 'available' | 'unavailable' = 'unknown';

const resilientSupabaseFetch: typeof fetch = async (input, init) => {
  if (!isSupabaseConfigured || !SUPABASE_URL) {
    return new Response(
      JSON.stringify({
        error:
          'Authentication & database service is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in Settings > Secrets.',
        code: 'supabase_unconfigured',
      }),
      {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }

  const rawUrl =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

  if (typeof window !== 'undefined' && rawUrl.startsWith(SUPABASE_URL) && proxyStatus !== 'unavailable') {
    const suffix = rawUrl.slice(SUPABASE_URL.length);
    const proxyUrl = `/api/supabase${suffix.startsWith('/') ? suffix : `/${suffix}`}`;

    let requestInit: RequestInit | undefined = init;
    if (input instanceof Request) {
      const clonedBody =
        init?.body !== undefined
          ? init.body
          : input.method !== 'GET' && input.method !== 'HEAD'
            ? await input.clone().arrayBuffer()
            : undefined;
      requestInit = {
        method: init?.method || input.method,
        headers: init?.headers || input.headers,
        body: clonedBody,
        signal: init?.signal || input.signal,
      };
    }

    try {
      const proxyRes = await fetch(proxyUrl, requestInit);
      const contentType = proxyRes.headers.get('content-type') || '';
      if (proxyRes.headers.get('x-supabase-proxy') === '1' || !contentType.includes('text/html')) {
        proxyStatus = 'available';
        return proxyRes;
      }
      proxyStatus = 'unavailable';
    } catch {
      proxyStatus = 'unavailable';
    }
  }

  return fetch(input, init);
};

export const supabase = createClient(EFFECTIVE_URL, EFFECTIVE_KEY, {
  global: {
    fetch: resilientSupabaseFetch,
  },
});
