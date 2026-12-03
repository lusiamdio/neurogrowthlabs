import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import {
  extractInlineTablesForPaper,
  getChaptersForPaper,
  getPaperById,
} from './server/paperProcessing.ts';
import {
  SUPPORTED_VOICES,
  generateOrGetChapterAudio,
  generateStructuredTablesForPaper,
  getApiKeyPool,
  getCachedTables,
  hasCachedAudio,
  type TableLens,
  type VoiceName,
} from './server/geminiRotator.ts';
import { sqlBackendRouter, verifyBearerSubject } from './server/routes/sqlBackend.ts';

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'localhost' ||
    lower === '::1' ||
    lower === '[::1]' ||
    lower.startsWith('127.') ||
    lower.startsWith('10.') ||
    lower.startsWith('169.254.') ||
    lower.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(lower)
  );
}

function normalizeSupabaseUrl(raw?: string): string {
  const fallback = 'https://jyvwrdibocdiicaurfrj.supabase.co';
  if (!raw) return fallback;
  const candidate = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!candidate) return fallback;
  try {
    let parsed = new URL(candidate);
    if (parsed.hostname.endsWith('google.com') && parsed.pathname === '/url') {
      const inner = parsed.searchParams.get('q') || parsed.searchParams.get('url');
      if (inner) {
        parsed = new URL(inner);
      }
    }
    if (
      parsed.protocol === 'https:' &&
      !parsed.hostname.endsWith('google.com') &&
      !isPrivateOrLocalHostname(parsed.hostname)
    ) {
      return parsed.origin;
    }
  } catch {
    // Fall back to canonical project URL
  }
  return fallback;
}

const PORT = Number(process.env.PORT) || 3000;
const VALID_LENSES: TableLens[] = ['comprehensive', 'technical', 'governance', 'implementation'];
const SUPABASE_PROXY_TARGET = normalizeSupabaseUrl(
  process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL
);
const ALLOWED_SUPABASE_PREFIXES = ['/auth/', '/rest/', '/storage/', '/functions/', '/realtime/'];

function createRateLimiter(options: { windowMs: number; max: number; message: string }) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const record = hits.get(ip);

    if (!record || record.resetAt <= now) {
      hits.set(ip, { count: 1, resetAt: now + options.windowMs });
      if (hits.size > 5000) {
        for (const [k, v] of hits) {
          if (v.resetAt <= now) hits.delete(k);
        }
      }
      next();
      return;
    }

    record.count += 1;
    if (record.count > options.max) {
      res.status(429).json({ error: options.message });
      return;
    }
    next();
  };
}

function parseVoice(raw: unknown): VoiceName {
  if (typeof raw === 'string' && SUPPORTED_VOICES.includes(raw as VoiceName)) {
    return raw as VoiceName;
  }
  return 'Kore';
}

function parseLens(raw: unknown): TableLens {
  if (typeof raw === 'string' && VALID_LENSES.includes(raw as TableLens)) {
    return raw as TableLens;
  }
  return 'comprehensive';
}

function formatApiError(err: unknown): { status: number; error: string } {
  const message = err instanceof Error ? err.message : String(err);
  const statusCode =
    typeof err === 'object' && err !== null && 'statusCode' in err
      ? Number((err as { statusCode?: unknown }).statusCode)
      : typeof err === 'object' && err !== null && 'status' in err
        ? Number((err as { status?: unknown }).status)
        : 500;

  if (message.includes('GEMINI_API_KEY')) {
    console.warn('[Research Gemini API] GEMINI_API_KEY is not configured in environment.');
    return {
      status: 503,
      error: 'Gemini API key is not configured in environment secrets.',
    };
  }
  if (statusCode === 429 || message.includes('429') || message.includes('RESOURCE_EXHAUSTED')) {
    console.warn('[Research Gemini API] Rate limit reached across configured keys.');
    return {
      status: 429,
      error: 'Gemini API rate limit reached across configured keys. Please retry shortly.',
    };
  }
  if (statusCode === 403 || statusCode === 401 || message.includes('PERMISSION_DENIED')) {
    console.warn('[Research Gemini API] Access denied (403/401) for configured API key.');
    return {
      status: statusCode === 401 ? 401 : 403,
      error:
        'Gemini API access was denied for the active key. Please check or update your GEMINI_API_KEY in Settings > Secrets.',
    };
  }
  console.error('[Research Gemini API Error]', err);
  const safeStatus = Number.isFinite(statusCode) && statusCode >= 400 && statusCode < 600 ? statusCode : 500;
  return {
    status: safeStatus,
    error: safeStatus >= 500 ? 'Research synthesis request failed.' : message || 'Research synthesis request failed.',
  };
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');

  // Defensive security headers (compatible with AI Studio preview iframe)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  // Same-origin Supabase proxy with strict target origin & path pinning
  app.use('/api/supabase', express.raw({ type: '*/*', limit: '5mb' }), async (req, res) => {
    const incomingPath = req.url || '/';
    let parsedTarget: URL;
    try {
      const normalizedRelPath = incomingPath.startsWith('/') ? incomingPath : `/${incomingPath}`;
      parsedTarget = new URL(normalizedRelPath, SUPABASE_PROXY_TARGET);
    } catch {
      res.status(400).json({ error: 'Invalid Supabase proxy path.' });
      return;
    }

    if (
      parsedTarget.origin !== SUPABASE_PROXY_TARGET ||
      !ALLOWED_SUPABASE_PREFIXES.some((prefix) => parsedTarget.pathname.startsWith(prefix))
    ) {
      res.status(400).json({ error: 'Blocked proxy target outside authorized Supabase endpoints.' });
      return;
    }

    const forwardHeaders = new Headers();
    const headerWhitelist = [
      'apikey',
      'authorization',
      'content-type',
      'accept',
      'prefer',
      'range',
      'x-client-info',
      'x-supabase-api-version',
      'accept-profile',
      'content-profile',
    ];

    for (const name of headerWhitelist) {
      const value = req.headers[name];
      if (typeof value === 'string' && value.length > 0) {
        forwardHeaders.set(name, value);
      } else if (Array.isArray(value) && value.length > 0) {
        forwardHeaders.set(name, value.join(', '));
      }
    }

    const hasBody =
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      Buffer.isBuffer(req.body) &&
      req.body.length > 0;

    try {
      const upstream = await fetch(parsedTarget.toString(), {
        method: req.method,
        headers: forwardHeaders,
        body: hasBody ? new Uint8Array(req.body) : undefined,
        signal: AbortSignal.timeout(15000),
      });

      res.setHeader('x-supabase-proxy', '1');
      const passHeaders = ['content-type', 'content-range', 'x-sb-error-code', 'sb-gateway-version'];
      for (const name of passHeaders) {
        const val = upstream.headers.get(name);
        if (val) {
          res.setHeader(name, val);
        }
      }

      const payload = Buffer.from(await upstream.arrayBuffer());
      res.status(upstream.status).send(payload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upstream Supabase request failed.';
      console.warn('[Supabase Proxy] Upstream unreachable:', msg);
      res.setHeader('x-supabase-proxy', '1');
      res.status(503).json({
        error: 'Authentication service temporarily unreachable.',
        code: 'upstream_unreachable',
      });
    }
  });

  app.use(express.json({ limit: '1mb' }));

  const authRateLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 15,
    message: 'Too many authentication attempts. Please retry shortly.',
  });
  const intakeRateLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 40,
    message: 'Submission rate limit reached. Please wait before submitting again.',
  });
  const emailRateLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 20,
    message: 'Email dispatch rate limit reached. Please retry shortly.',
  });
  const aiSynthesisRateLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 25,
    message: 'Research AI generation quota reached. Please wait shortly.',
  });

  app.use('/api/v1/sql/admin/auth/login', authRateLimiter);
  app.use('/api/v1/sql/admin/auth/claim', authRateLimiter);
  app.post('/api/v1/sql/subscriptions', intakeRateLimiter);
  app.post('/api/v1/sql/contact-submissions', intakeRateLimiter);
  app.post('/api/v1/sql/partner-applications', intakeRateLimiter);
  app.post('/api/v1/sql/webinar-registrations', intakeRateLimiter);

  app.use('/api/v1/sql', sqlBackendRouter);

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'neuro-ai-development',
      timestamp: new Date().toISOString(),
    });
  });

  app.post('/api/notifications/email', emailRateLimiter, async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const subjectAuth = await verifyBearerSubject(token);
    if (!subjectAuth) {
      res.status(401).json({ error: 'Authenticated session is required to dispatch transactional emails.' });
      return;
    }

    const { toEmail, toName, subject, htmlContent, textContent, type } = req.body ?? {};
    if (typeof toEmail !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(toEmail.trim())) {
      res.status(400).json({ error: 'A valid recipient email address is required.' });
      return;
    }
    const cleanRecipientEmail = toEmail.trim().toLowerCase();
    if (!subjectAuth.isAdmin && cleanRecipientEmail !== subjectAuth.email.toLowerCase()) {
      res.status(403).json({ error: 'Learners may only dispatch transactional notifications to their own verified email.' });
      return;
    }

    if (typeof subject !== 'string' || subject.trim().length === 0 || subject.trim().length > 300) {
      res.status(400).json({ error: 'Email subject is required (max 300 chars).' });
      return;
    }
    if (typeof htmlContent === 'string' && htmlContent.length > 65000) {
      res.status(400).json({ error: 'Email HTML payload exceeds allowed limit.' });
      return;
    }

    const cleanSubject = subject.trim().slice(0, 300);
    const cleanTextBody =
      typeof textContent === 'string' && textContent.trim().length > 0
        ? textContent.slice(0, 10000)
        : cleanSubject;
    const cleanHtmlBody =
      typeof htmlContent === 'string' && htmlContent.length > 0
        ? htmlContent.slice(0, 65000)
        : undefined;
    const cleanType = typeof type === 'string' ? type.slice(0, 40) : 'notification';

    const postmarkToken = process.env.POSTMARK_SERVER_TOKEN?.trim();
    if (postmarkToken) {
      try {
        const upstream = await fetch('https://api.postmarkapp.com/email', {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'X-Postmark-Server-Token': postmarkToken,
          },
          body: JSON.stringify({
            From: process.env.POSTMARK_FROM_EMAIL?.trim() || 'Lusimadio@cognisacra.co.za',
            To: cleanRecipientEmail,
            Subject: cleanSubject,
            ...(cleanHtmlBody ? { HtmlBody: cleanHtmlBody } : {}),
            TextBody: cleanTextBody,
            MessageStream: process.env.POSTMARK_MESSAGE_STREAM?.trim() || 'outbound',
          }),
          signal: AbortSignal.timeout(10000),
        });

        let pmData: { MessageID?: string; ErrorCode?: number; Message?: string } | null = null;
        try {
          pmData = (await upstream.json()) as {
            MessageID?: string;
            ErrorCode?: number;
            Message?: string;
          };
        } catch {
          pmData = null;
        }

        if (upstream.ok && (!pmData || pmData.ErrorCode === 0 || pmData.ErrorCode === undefined)) {
          res.json({
            status: 'delivered',
            provider: 'Postmark',
            messageId: pmData?.MessageID,
            type: cleanType,
          });
          return;
        }

        console.warn(
          `[Postmark Relay] Provider returned ${upstream.status}:`,
          pmData?.Message || 'Rejected by Postmark API'
        );
        res.json({
          status: 'simulated',
          provider: 'Postmark',
          providerStatus: upstream.status,
        });
        return;
      } catch (err) {
        console.warn('[Postmark Relay] Upstream error:', err instanceof Error ? err.message : err);
        res.json({ status: 'simulated', provider: 'Postmark' });
        return;
      }
    }

    const sendgridKey = process.env.SENDGRID_API_KEY?.trim();
    if (!sendgridKey || !sendgridKey.startsWith('SG.')) {
      res.json({
        status: 'simulated',
        provider: 'Postmark',
        message: 'Email logged in sandbox delivery mode (configure POSTMARK_SERVER_TOKEN in Secrets for live sending).',
      });
      return;
    }

    try {
      const upstream = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sendgridKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          personalizations: [
            {
              to: [{ email: cleanRecipientEmail, name: typeof toName === 'string' ? toName.trim().slice(0, 160) : undefined }],
              subject: cleanSubject,
            },
          ],
          from: {
            email: process.env.SENDGRID_SENDER_EMAIL || 'academy@neuroaidevelopment.co.za',
            name: 'Neuro AI Development Sovereign Academy',
          },
          content: [
            {
              type: 'text/plain',
              value: cleanTextBody,
            },
            ...(cleanHtmlBody
              ? [{ type: 'text/html', value: cleanHtmlBody }]
              : []),
          ],
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (upstream.status === 202 || upstream.ok) {
        res.json({ status: 'delivered', provider: 'SendGrid v3', type: cleanType });
        return;
      }

      const detail = await upstream.text();
      console.warn(`[SendGrid Relay] Provider returned ${upstream.status}:`, detail.slice(0, 300));
      res.json({ status: 'simulated', provider: 'SendGrid v3', providerStatus: upstream.status });
    } catch (err) {
      console.warn('[SendGrid Relay] Upstream error:', err instanceof Error ? err.message : err);
      res.json({ status: 'simulated', provider: 'SendGrid v3' });
    }
  });

  // Research chapters & cached asset inventory
  app.get('/api/research/:paperId/chapters', (req, res) => {
    const paper = getPaperById(req.params.paperId);
    if (!paper) {
      res.status(404).json({ error: 'Research paper not found.' });
      return;
    }

    const voice = parseVoice(req.query.voice);
    const chapters = getChaptersForPaper(paper).map((ch) => ({
      id: ch.id,
      index: ch.index,
      title: ch.title,
      kind: ch.kind,
      estimatedSeconds: ch.estimatedSeconds,
      wordCount: ch.wordCount,
      cached: hasCachedAudio(paper.id, ch.id, voice),
    }));

    const inlineTables = extractInlineTablesForPaper(paper);
    const cachedTableLenses = VALID_LENSES.filter((l) => Boolean(getCachedTables(paper.id, l)));

    res.json({
      paperId: paper.id,
      voice,
      keyPoolConfigured: getApiKeyPool().length > 0,
      chapters,
      inlineTableCount: inlineTables.length,
      cachedTableLenses,
    });
  });

  // Get inline + cached generated tables (without triggering fresh Gemini generation)
  app.get('/api/research/:paperId/tables', (req, res) => {
    const paper = getPaperById(req.params.paperId);
    if (!paper) {
      res.status(404).json({ error: 'Research paper not found.' });
      return;
    }

    const lens = parseLens(req.query.lens);
    const inlineTables = extractInlineTablesForPaper(paper);
    const cached = getCachedTables(paper.id, lens);

    res.json({
      paperId: paper.id,
      lens,
      inlineTables,
      generated: cached,
      cached: Boolean(cached),
    });
  });

  // Rotate Gemini API to synthesize structured research tables for any paper & analytical lens
  app.post('/api/research/:paperId/tables', aiSynthesisRateLimiter, async (req, res) => {
    const paper = getPaperById(req.params.paperId);
    if (!paper) {
      res.status(404).json({ error: 'Research paper not found.' });
      return;
    }

    const lens = parseLens(req.body?.lens ?? req.query.lens);
    const force = Boolean(req.body?.force);

    try {
      const inlineTables = extractInlineTablesForPaper(paper);
      const { payload, fromCache } = await generateStructuredTablesForPaper(paper, lens, force);
      res.json({
        paperId: paper.id,
        lens,
        inlineTables,
        generated: payload,
        cached: fromCache,
      });
    } catch (err) {
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.error });
    }
  });

  // Pre-synthesize audio & return WAV URL + chapter metadata
  app.post('/api/research/:paperId/audio', aiSynthesisRateLimiter, async (req, res) => {
    const paper = getPaperById(req.params.paperId);
    if (!paper) {
      res.status(404).json({ error: 'Research paper not found.' });
      return;
    }

    const chapterId = typeof req.body?.chapterId === 'string' ? req.body.chapterId : 'brief';
    const voice = parseVoice(req.body?.voice);
    const chapters = getChaptersForPaper(paper);
    const chapter = chapters.find((c) => c.id === chapterId) || chapters[0];

    try {
      const result = await generateOrGetChapterAudio({
        paperId: paper.id,
        chapterId: chapter.id,
        spokenText: chapter.spokenText,
        voiceName: voice,
      });

      res.json({
        paperId: paper.id,
        chapterId: chapter.id,
        title: chapter.title,
        voice,
        audioUrl: `/api/research/${encodeURIComponent(paper.id)}/audio/${encodeURIComponent(chapter.id)}?voice=${encodeURIComponent(voice)}`,
        estimatedSeconds: chapter.estimatedSeconds,
        byteLength: result.byteLength,
        cached: result.fromCache,
      });
    } catch (err) {
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.error });
    }
  });

  // Stream cached or on-demand synthesized WAV with byte-range support for scrubbing
  app.get('/api/research/:paperId/audio/:chapterId', async (req, res) => {
    const paper = getPaperById(req.params.paperId);
    if (!paper) {
      res.status(404).json({ error: 'Research paper not found.' });
      return;
    }

    const chapters = getChaptersForPaper(paper);
    const chapter = chapters.find((c) => c.id === req.params.chapterId) || chapters[0];
    const voice = parseVoice(req.query.voice);

    try {
      const { filePath, byteLength } = await generateOrGetChapterAudio({
        paperId: paper.id,
        chapterId: chapter.id,
        spokenText: chapter.spokenText,
        voiceName: voice,
      });

      const download = req.query.download === '1';
      if (download) {
        const safeFilename = `${paper.id}-${chapter.id}-${voice.toLowerCase()}.wav`.replace(/[^a-zA-Z0-9._-]/g, '-');
        res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
      }

      const range = req.headers.range;
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Accept-Ranges', 'bytes');

      if (range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (match) {
          const start = Number(match[1]);
          const end = match[2] ? Math.min(Number(match[2]), byteLength - 1) : byteLength - 1;
          if (start >= byteLength || start > end) {
            res.status(416).setHeader('Content-Range', `bytes */${byteLength}`).end();
            return;
          }
          res.status(206);
          res.setHeader('Content-Range', `bytes ${start}-${end}/${byteLength}`);
          res.setHeader('Content-Length', String(end - start + 1));
          fs.createReadStream(filePath, { start, end }).pipe(res);
          return;
        }
      }

      res.setHeader('Content-Length', String(byteLength));
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      const formatted = formatApiError(err);
      res.status(formatted.status).json({ error: formatted.error });
    }
  });

  // Ensure unmatched /api/* endpoints always return JSON rather than SPA HTML
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    const indexPath = path.join(distDir, 'index.html');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      if (!fs.existsSync(indexPath)) {
        res.status(503).json({ error: 'Production frontend bundle not found. Run npm run build first.' });
        return;
      }
      res.sendFile(indexPath);
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Neuro AI Development full-stack server running at http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
