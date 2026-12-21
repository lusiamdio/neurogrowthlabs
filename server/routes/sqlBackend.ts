import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  computeServerCourseProgress,
  getCourseById,
  gradeCourseExamOnServer,
} from '../data/courseCatalog.ts';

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

export function resolveSupabaseConfig(): {
  url: string | null;
  anonKey: string | null;
  serviceRoleKey: string | null;
  configured: boolean;
} {
  const rawUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '')
    .trim()
    .replace(/^['"]|['"]$/g, '');

  let url: string | null = null;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (
        parsed.protocol === 'https:' &&
        !parsed.hostname.endsWith('google.com') &&
        !isPrivateOrLocalHostname(parsed.hostname)
      ) {
        url = parsed.origin;
      }
    } catch {
      url = null;
    }
  }

  const rawAnon = (process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '')
    .trim()
    .replace(/^['"]|['"]$/g, '');
  const anonKey = rawAnon.startsWith('eyJ') || rawAnon.startsWith('sb_publishable_') ? rawAnon : null;

  const rawService = (process.env.SUPABASE_SERVICE_ROLE_KEY || '')
    .trim()
    .replace(/^['"]|['"]$/g, '');
  const serviceRoleKey = rawService.startsWith('eyJ') || rawService.startsWith('sb_secret_') ? rawService : null;

  return {
    url,
    anonKey,
    serviceRoleKey,
    configured: Boolean(url && anonKey),
  };
}

function hasServiceRoleKey(): boolean {
  return Boolean(resolveSupabaseConfig().serviceRoleKey);
}

// Least-privilege anonymous client (never bypasses RLS)
function getAnonClient(): SupabaseClient | null {
  const { url, anonKey } = resolveSupabaseConfig();
  if (!url || !anonKey) return null;
  return createClient(url, anonKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

// Strictly user-scoped client: ALWAYS sends the caller's Bearer JWT so PostgreSQL RLS applies
function getUserClient(userToken: string): SupabaseClient | null {
  const { url, anonKey } = resolveSupabaseConfig();
  if (!url || !anonKey || !userToken) return null;
  return createClient(url, anonKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${userToken}`,
      },
    },
  });
}

// Explicit privileged service-role client: reserved strictly for trusted server-only paths
function getServiceClient(): SupabaseClient | null {
  const { url, serviceRoleKey } = resolveSupabaseConfig();
  if (!url || !serviceRoleKey) return null;
  return createClient(url, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

function sendSupabaseUnconfigured(res: Response) {
  res.status(503).json({
    error:
      'Database service is not configured. Set SUPABASE_URL (or VITE_SUPABASE_URL) and VITE_SUPABASE_ANON_KEY in Settings > Secrets.',
    code: 'supabase_unconfigured',
  });
}

function getBearerToken(req: Request): string {
  const authHeader = req.headers.authorization || '';
  return authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
}

function isValidEmail(value: unknown): value is string {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function cleanText(value: unknown, maxLen = 4000): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseValidRecordId(rawId: string): string | number | null {
  const trimmed = rawId.trim();
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isSafeInteger(numeric) && numeric > 0) {
      return numeric;
    }
    return null;
  }
  if (UUID_REGEX.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return null;
}

async function lookupServerRole(userId: string, userToken: string): Promise<string | null> {
  const reader = getServiceClient() || getUserClient(userToken);
  if (!reader) return null;
  const { data } = await reader
    .from('users')
    .select('role')
    .eq('id', userId)
    .maybeSingle();
  return typeof data?.role === 'string' ? data.role : null;
}

export async function verifyBearerSubject(token: string): Promise<{
  email: string;
  userId: string;
  role: string;
  isAdmin: boolean;
} | null> {
  if (!token) return null;
  const client = getAnonClient();
  if (!client) return null;

  try {
    const { data, error } = await client.auth.getUser(token);
    if (error || !data.user) return null;
    const email = (data.user.email || '').trim().toLowerCase();
    const role = (await lookupServerRole(data.user.id, token)) || 'learner';
    const isAdmin = role === 'admin' || role === 'super_admin';

    return {
      email,
      userId: data.user.id,
      role,
      isAdmin,
    };
  } catch {
    return null;
  }
}

async function requireAuthenticatedUser(req: Request, res: Response) {
  const client = getAnonClient();
  if (!client) {
    sendSupabaseUnconfigured(res);
    return null;
  }
  const token = getBearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'Bearer authorization token is required.' });
    return null;
  }
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) {
    res.status(401).json({ error: 'Invalid or expired authorization session.' });
    return null;
  }
  return { user: data.user, token };
}

interface AdminAuthContext {
  userId: string;
  supabaseToken: string;
  email: string;
  role: string;
}

async function requireAdminAuth(req: Request, res: Response): Promise<AdminAuthContext | null> {
  const auth = await requireAuthenticatedUser(req, res);
  if (!auth) return null;

  const role = await lookupServerRole(auth.user.id, auth.token);
  if (role === 'admin' || role === 'super_admin') {
    return {
      userId: auth.user.id,
      supabaseToken: auth.token,
      email: (auth.user.email || '').trim().toLowerCase(),
      role,
    };
  }

  res.status(403).json({ error: 'Super Admin or Admin privileges are required.' });
  return null;
}

function getAdminDataClient(authCtx: AdminAuthContext): SupabaseClient | null {
  return getServiceClient() || getUserClient(authCtx.supabaseToken);
}

function loadSchemaSql(): string {
  const schemaPath = path.resolve(process.cwd(), 'server', 'db', 'production_schema.sql');
  return fs.readFileSync(schemaPath, 'utf-8');
}

function generateServerCertificateCodes(courseCode: string): {
  certificateId: string;
  verificationCode: string;
} {
  const cleanCode = courseCode.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 12) || 'NAD';
  const randA = crypto.randomBytes(4).toString('hex').toUpperCase();
  const randB = crypto.randomBytes(4).toString('hex').toUpperCase();
  return {
    certificateId: `NAD-${cleanCode}-${randA}`,
    verificationCode: `VER-${randB}`,
  };
}

export const sqlBackendRouter = Router();

// 1. Minimal Public Health Probe (never exposes secrets, internal keys, or DB errors)
sqlBackendRouter.get('/health', async (_req, res) => {
  const client = getAnonClient();
  if (!client) {
    res.status(503).json({
      status: 'unconfigured',
      timestamp: new Date().toISOString(),
    });
    return;
  }
  try {
    const { error } = await client.from('webinars').select('id', { head: true, count: 'exact' });
    res.json({
      status: error ? 'degraded' : 'ok',
      timestamp: new Date().toISOString(),
    });
  } catch {
    res.status(503).json({
      status: 'degraded',
      timestamp: new Date().toISOString(),
    });
  }
});

// 2. Protected SQL Schema Inspection Endpoint (Super Admin / Admin only)
sqlBackendRouter.get('/schema', async (req, res) => {
  const authCtx = await requireAdminAuth(req, res);
  if (!authCtx) return;

  try {
    const sql = loadSchemaSql();
    res.json({
      version: '2.1.0',
      tables: [
        'users',
        'subscriptions',
        'partner_applications',
        'contact_submissions',
        'chat_sessions',
        'chat_messages',
        'analyses',
        'webinars',
        'webinar_registrations',
        'course_enrollments',
        'lecture_completions',
        'certificates',
        'paper_downloads',
        'course_reviews',
        'review_helpful_votes',
        'email_notifications',
      ],
      sql,
    });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Unable to read production SQL schema file.',
    });
  }
});

async function syncSubscriberToMailerLite(email: string): Promise<boolean> {
  const apiKey = process.env.MAILERLITE_API_KEY?.trim();
  if (!apiKey) return false;

  const groupId = process.env.MAILERLITE_GROUP_ID?.trim();
  const payload: { email: string; status: 'active'; groups?: string[] } = {
    email,
    status: 'active',
  };
  if (groupId) {
    payload.groups = [groupId];
  }

  try {
    const upstream = await fetch('https://connect.mailerlite.com/api/subscribers', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });

    if (upstream.ok) {
      return true;
    }

    console.warn(`[MailerLite Sync] Provider returned ${upstream.status}`);
    return false;
  } catch (err) {
    console.warn('[MailerLite Sync] Upstream error:', err instanceof Error ? err.message : err);
    return false;
  }
}

// 3. Subscriptions
sqlBackendRouter.post('/subscriptions', async (req, res) => {
  const email = req.body?.email;
  if (!isValidEmail(email)) {
    res.status(400).json({ error: 'A valid email address is required.' });
    return;
  }

  const normalizedEmail = email.trim().toLowerCase();
  const source = cleanText(req.body?.source, 100) || 'footer_newsletter';

  const serviceClient = getServiceClient();
  if (serviceClient) {
    const { data, error } = await serviceClient
      .from('subscriptions')
      .upsert(
        { email: normalizedEmail, status: 'active', source },
        { onConflict: 'email' }
      )
      .select()
      .maybeSingle();

    if (error) {
      res.status(502).json({ error: 'Unable to save subscription.' });
      return;
    }
    const mailerLiteSynced = await syncSubscriberToMailerLite(normalizedEmail);
    res.status(201).json({ subscription: data, mailerLiteSynced });
    return;
  }

  const anonClient = getAnonClient();
  if (!anonClient) {
    sendSupabaseUnconfigured(res);
    return;
  }

  const { error } = await anonClient.from('subscriptions').insert({
    email: normalizedEmail,
    status: 'active',
    source,
  });

  if (error) {
    if (error.code === '23505') {
      const mailerLiteSynced = await syncSubscriberToMailerLite(normalizedEmail);
      res.status(200).json({
        subscription: { email: normalizedEmail, status: 'active', source },
        alreadySubscribed: true,
        mailerLiteSynced,
      });
      return;
    }
    res.status(502).json({ error: 'Unable to save subscription.' });
    return;
  }

  const mailerLiteSynced = await syncSubscriberToMailerLite(normalizedEmail);
  res.status(201).json({
    subscription: { email: normalizedEmail, status: 'active', source },
    mailerLiteSynced,
  });
});

sqlBackendRouter.get('/subscriptions', async (req, res) => {
  const authCtx = await requireAdminAuth(req, res);
  if (!authCtx) return;
  const client = getAdminDataClient(authCtx);
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { data, error } = await client
    .from('subscriptions')
    .select('*')
    .order('created_at', { ascending: false });

  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.json({ data: data || [] });
});

sqlBackendRouter.delete('/subscriptions/:id', async (req, res) => {
  const authCtx = await requireAdminAuth(req, res);
  if (!authCtx) return;
  const validId = parseValidRecordId(req.params.id);
  if (validId === null) {
    res.status(400).json({ error: 'Invalid subscription identifier.' });
    return;
  }
  const client = getAdminDataClient(authCtx);
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { error } = await client.from('subscriptions').delete().eq('id', validId);
  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.json({ deleted: true });
});

// 4. Contact Submissions
sqlBackendRouter.post('/contact-submissions', async (req, res) => {
  const fullName = cleanText(req.body?.fullName ?? req.body?.full_name, 200);
  const email = req.body?.email;
  const message = cleanText(req.body?.message, 5000);

  if (fullName.length < 2) {
    res.status(400).json({ error: 'Full name is required.' });
    return;
  }
  if (!isValidEmail(email)) {
    res.status(400).json({ error: 'Valid email address is required.' });
    return;
  }
  if (message.length < 1) {
    res.status(400).json({ error: 'Message body is required.' });
    return;
  }

  const payload = {
    full_name: fullName,
    organization: cleanText(req.body?.organization, 200) || null,
    email: email.trim().toLowerCase(),
    team_scale: cleanText(req.body?.teamScale ?? req.body?.team_scale, 120) || null,
    goal: cleanText(req.body?.goal, 500) || null,
    message,
    inquiry_type: cleanText(req.body?.inquiryType ?? req.body?.inquiry_type, 120) || 'General Inquiries',
    status: 'unread' as const,
  };

  const serviceClient = getServiceClient();
  if (serviceClient) {
    const { data, error } = await serviceClient
      .from('contact_submissions')
      .insert(payload)
      .select()
      .maybeSingle();

    if (error) {
      res.status(502).json({ error: 'Unable to submit contact message.' });
      return;
    }
    res.status(201).json({ submission: data });
    return;
  }

  const anonClient = getAnonClient();
  if (!anonClient) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { error } = await anonClient.from('contact_submissions').insert(payload);
  if (error) {
    res.status(502).json({ error: 'Unable to submit contact message.' });
    return;
  }
  res.status(201).json({ submission: payload });
});

sqlBackendRouter.get('/contact-submissions', async (req, res) => {
  const authCtx = await requireAdminAuth(req, res);
  if (!authCtx) return;
  const client = getAdminDataClient(authCtx);
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { data, error } = await client
    .from('contact_submissions')
    .select('*')
    .order('created_at', { ascending: false });

  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.json({ data: data || [] });
});

sqlBackendRouter.patch('/contact-submissions/:id', async (req, res) => {
  const authCtx = await requireAdminAuth(req, res);
  if (!authCtx) return;
  const validId = parseValidRecordId(req.params.id);
  if (validId === null) {
    res.status(400).json({ error: 'Invalid contact submission identifier.' });
    return;
  }
  const status = cleanText(req.body?.status, 24);
  if (!['unread', 'read', 'archived'].includes(status)) {
    res.status(400).json({ error: 'Status must be unread, read, or archived.' });
    return;
  }

  const client = getAdminDataClient(authCtx);
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { data, error } = await client
    .from('contact_submissions')
    .update({ status })
    .eq('id', validId)
    .select()
    .maybeSingle();

  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.json({ submission: data });
});

sqlBackendRouter.delete('/contact-submissions/:id', async (req, res) => {
  const authCtx = await requireAdminAuth(req, res);
  if (!authCtx) return;
  const validId = parseValidRecordId(req.params.id);
  if (validId === null) {
    res.status(400).json({ error: 'Invalid contact submission identifier.' });
    return;
  }
  const client = getAdminDataClient(authCtx);
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { error } = await client.from('contact_submissions').delete().eq('id', validId);
  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.json({ deleted: true });
});

// 5. Partner Applications
sqlBackendRouter.post('/partner-applications', async (req, res) => {
  const company = cleanText(req.body?.company ?? req.body?.orgName, 200);
  const email = req.body?.email;
  if (company.length < 2) {
    res.status(400).json({ error: 'Organization name is required.' });
    return;
  }
  if (!isValidEmail(email)) {
    res.status(400).json({ error: 'A valid executive contact email is required.' });
    return;
  }

  const payload = {
    company,
    type: cleanText(req.body?.type ?? req.body?.orgType, 100) || null,
    country: cleanText(req.body?.country, 120) || null,
    interest: cleanText(req.body?.interest ?? req.body?.domainStack, 200) || null,
    objectives: cleanText(req.body?.objectives ?? req.body?.collabGoal, 4000) || null,
    email: email.trim().toLowerCase(),
    status: 'pending' as const,
  };

  const serviceClient = getServiceClient();
  if (serviceClient) {
    const { data, error } = await serviceClient
      .from('partner_applications')
      .insert(payload)
      .select()
      .maybeSingle();

    if (error) {
      res.status(502).json({ error: 'Unable to submit partner application.' });
      return;
    }
    res.status(201).json({ application: data });
    return;
  }

  const anonClient = getAnonClient();
  if (!anonClient) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { error } = await anonClient.from('partner_applications').insert(payload);
  if (error) {
    res.status(502).json({ error: 'Unable to submit partner application.' });
    return;
  }
  res.status(201).json({ application: payload });
});

sqlBackendRouter.get('/partner-applications', async (req, res) => {
  const authCtx = await requireAdminAuth(req, res);
  if (!authCtx) return;
  const client = getAdminDataClient(authCtx);
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { data, error } = await client
    .from('partner_applications')
    .select('*')
    .order('created_at', { ascending: false });

  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.json({ data: data || [] });
});

sqlBackendRouter.patch('/partner-applications/:id', async (req, res) => {
  const authCtx = await requireAdminAuth(req, res);
  if (!authCtx) return;
  const validId = parseValidRecordId(req.params.id);
  if (validId === null) {
    res.status(400).json({ error: 'Invalid partner application identifier.' });
    return;
  }
  const status = cleanText(req.body?.status, 32);
  if (!['pending', 'Pending', 'approved', 'Approved', 'rejected', 'Rejected', 'in_review'].includes(status)) {
    res.status(400).json({ error: 'Unsupported partner status value.' });
    return;
  }

  const client = getAdminDataClient(authCtx);
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { data, error } = await client
    .from('partner_applications')
    .update({ status })
    .eq('id', validId)
    .select()
    .maybeSingle();

  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.json({ application: data });
});

sqlBackendRouter.delete('/partner-applications/:id', async (req, res) => {
  const authCtx = await requireAdminAuth(req, res);
  if (!authCtx) return;
  const validId = parseValidRecordId(req.params.id);
  if (validId === null) {
    res.status(400).json({ error: 'Invalid partner application identifier.' });
    return;
  }
  const client = getAdminDataClient(authCtx);
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { error } = await client.from('partner_applications').delete().eq('id', validId);
  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.json({ deleted: true });
});

// 6. Webinars & Registrations
sqlBackendRouter.get('/webinars', async (_req, res) => {
  const client = getAnonClient();
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { data, error } = await client
    .from('webinars')
    .select('*')
    .eq('is_published', true)
    .order('created_at', { ascending: false });

  if (error) {
    res.status(502).json({ error: 'Unable to load webinars.' });
    return;
  }
  res.json({ data: data || [] });
});

sqlBackendRouter.post('/webinars', async (req, res) => {
  const authCtx = await requireAdminAuth(req, res);
  if (!authCtx) return;
  const date = cleanText(req.body?.date, 120);
  const focus = cleanText(req.body?.focus, 200);
  if (!date || !focus) {
    res.status(400).json({ error: 'Webinar date and thematic focus are required.' });
    return;
  }

  const client = getAdminDataClient(authCtx);
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { data, error } = await client
    .from('webinars')
    .insert({
      date,
      track: cleanText(req.body?.track, 80) || 'Free Webinar',
      duration: cleanText(req.body?.duration, 60) || '1h 30m',
      focus,
      team: cleanText(req.body?.team, 120) || '2 Speakers + 1 Moderator',
      is_published: true,
    })
    .select()
    .maybeSingle();

  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.status(201).json({ webinar: data });
});

sqlBackendRouter.delete('/webinars/:id', async (req, res) => {
  const authCtx = await requireAdminAuth(req, res);
  if (!authCtx) return;
  const validId = parseValidRecordId(req.params.id);
  if (validId === null) {
    res.status(400).json({ error: 'Invalid webinar identifier.' });
    return;
  }
  const client = getAdminDataClient(authCtx);
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { error } = await client.from('webinars').delete().eq('id', validId);
  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.json({ deleted: true });
});

sqlBackendRouter.post('/webinar-registrations', async (req, res) => {
  const fullName = cleanText(req.body?.fullName ?? req.body?.full_name, 200);
  const email = req.body?.email;
  if (fullName.length < 2) {
    res.status(400).json({ error: 'Full name is required.' });
    return;
  }
  if (!isValidEmail(email)) {
    res.status(400).json({ error: 'Valid email address is required.' });
    return;
  }

  const payload = {
    full_name: fullName,
    email: email.trim().toLowerCase(),
    organization: cleanText(req.body?.organization, 200) || null,
    title: cleanText(req.body?.title, 150) || null,
    country: cleanText(req.body?.country, 120) || null,
    interest_sector: cleanText(req.body?.interestSector ?? req.body?.interest_sector, 160) || 'Fintech Infrastructure',
    comments: cleanText(req.body?.comments, 2000) || null,
    track: cleanText(req.body?.track, 80) || 'Free Webinar',
    status: 'registered' as const,
  };

  const serviceClient = getServiceClient();
  if (serviceClient) {
    const { data, error } = await serviceClient
      .from('webinar_registrations')
      .insert(payload)
      .select()
      .maybeSingle();

    if (error) {
      res.status(502).json({ error: 'Unable to complete registration.' });
      return;
    }
    res.status(201).json({ registration: data });
    return;
  }

  const anonClient = getAnonClient();
  if (!anonClient) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { error } = await anonClient.from('webinar_registrations').insert(payload);
  if (error) {
    res.status(502).json({ error: 'Unable to complete registration.' });
    return;
  }
  res.status(201).json({ registration: payload });
});

sqlBackendRouter.get('/webinar-registrations', async (req, res) => {
  const authCtx = await requireAdminAuth(req, res);
  if (!authCtx) return;
  const client = getAdminDataClient(authCtx);
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { data, error } = await client
    .from('webinar_registrations')
    .select('*')
    .order('created_at', { ascending: false });

  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.json({ data: data || [] });
});

// 7. Academy Certificate Verification (Public Non-PII RPC) & Reviews
sqlBackendRouter.get('/academy/certificates/verify/:code', async (req, res) => {
  const code = cleanText(req.params.code, 100);
  if (!code) {
    res.status(400).json({ error: 'Verification code is required.' });
    return;
  }

  const client = getAnonClient();
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { data, error } = await client.rpc('verify_certificate', { p_code: code });
  if (error) {
    res.status(502).json({ error: 'Unable to verify certificate.' });
    return;
  }
  const match = Array.isArray(data) ? data[0] : data;
  if (!match) {
    res.status(404).json({ verified: false, error: 'Certificate credential not found.' });
    return;
  }
  res.json({ verified: Boolean(match.is_valid), credential: match });
});

sqlBackendRouter.get('/academy/reviews', async (req, res) => {
  const courseId = cleanText(req.query.courseId, 120);
  const client = getAnonClient();
  if (!client) {
    sendSupabaseUnconfigured(res);
    return;
  }
  let query = client
    .from('course_reviews')
    .select('id, course_id, user_name, rating, headline, review_text, role_tag, organization, verified_learner, helpful_count, recommendation, created_at')
    .order('created_at', { ascending: false });

  if (courseId) {
    query = query.eq('course_id', courseId);
  }

  const { data, error } = await query;
  if (error) {
    res.status(502).json({ error: 'Unable to load course reviews.' });
    return;
  }
  res.json({ data: data || [] });
});

// 8. Authenticated Academy Routes (Strictly User-Scoped RLS + Server-Authoritative Progress, Grading & Issuance)
sqlBackendRouter.post('/academy/reviews', async (req, res) => {
  const auth = await requireAuthenticatedUser(req, res);
  if (!auth) return;

  const courseId = cleanText(req.body?.courseId ?? req.body?.course_id, 120);
  const headline = cleanText(req.body?.headline, 200);
  const reviewText = cleanText(req.body?.reviewText ?? req.body?.review_text, 4000);
  const rating = Number(req.body?.rating);

  if (!getCourseById(courseId) || headline.length < 3 || reviewText.length < 10 || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    res.status(400).json({ error: 'Valid courseId, rating (1-5), headline (min 3 chars), and reviewText (min 10 chars) are required.' });
    return;
  }

  const userClient = getUserClient(auth.token);
  if (!userClient) {
    sendSupabaseUnconfigured(res);
    return;
  }

  const { data, error } = await userClient
    .from('course_reviews')
    .insert({
      course_id: courseId,
      user_id: auth.user.id,
      user_name: cleanText(req.body?.userName ?? req.body?.user_name, 160) || auth.user.email?.split('@')[0] || 'Verified Scholar',
      user_email: auth.user.email?.toLowerCase() || null,
      rating,
      headline,
      review_text: reviewText,
      role_tag: cleanText(req.body?.roleTag ?? req.body?.role_tag, 120) || 'Verified Learner',
      organization: cleanText(req.body?.organization, 160) || 'Sovereign Academy Scholar',
      verified_learner: true,
      helpful_count: 0,
      recommendation: req.body?.recommendation !== false,
    })
    .select()
    .maybeSingle();

  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.status(201).json({ review: data });
});

// Authenticated one-vote-per-user helpful count recomputed from review_helpful_votes
sqlBackendRouter.post('/academy/reviews/:id/helpful', async (req, res) => {
  const auth = await requireAuthenticatedUser(req, res);
  if (!auth) return;

  const validId = parseValidRecordId(req.params.id);
  if (validId === null || typeof validId !== 'string') {
    res.status(400).json({ error: 'Valid UUID review identifier is required.' });
    return;
  }
  const action = cleanText(req.body?.action, 16) || 'increment';
  if (!['increment', 'decrement'].includes(action)) {
    res.status(400).json({ error: 'action must be increment or decrement.' });
    return;
  }

  const userClient = getUserClient(auth.token);
  const serviceClient = getServiceClient();
  if (!userClient) {
    sendSupabaseUnconfigured(res);
    return;
  }

  // Verify the review exists
  const { data: reviewExists } = await userClient
    .from('course_reviews')
    .select('id')
    .eq('id', validId)
    .maybeSingle();

  if (!reviewExists) {
    res.status(404).json({ updated: false, error: 'Review not found.' });
    return;
  }

  if (action === 'decrement') {
    await userClient
      .from('review_helpful_votes')
      .delete()
      .eq('review_id', validId)
      .eq('user_id', auth.user.id);
  } else {
    await userClient
      .from('review_helpful_votes')
      .upsert(
        { review_id: validId, user_id: auth.user.id },
        { onConflict: 'review_id,user_id', ignoreDuplicates: true }
      );
  }

  if (!serviceClient) {
    res.status(503).json({
      updated: false,
      error: 'Server vote tallying requires SUPABASE_SERVICE_ROLE_KEY configuration.',
    });
    return;
  }

  // Authoritative count computed strictly from stored per-user vote rows
  const { count, error: countErr } = await serviceClient
    .from('review_helpful_votes')
    .select('user_id', { count: 'exact', head: true })
    .eq('review_id', validId);

  if (countErr) {
    res.status(502).json({ updated: false, error: 'Unable to recompute vote count.' });
    return;
  }

  const authoritativeCount = Math.max(0, count || 0);
  const { error: updErr } = await serviceClient
    .from('course_reviews')
    .update({ helpful_count: authoritativeCount })
    .eq('id', validId);

  if (updErr) {
    res.status(502).json({ updated: false, error: 'Unable to persist updated vote count.' });
    return;
  }

  res.json({ updated: true, helpfulCount: authoritativeCount });
});

sqlBackendRouter.get('/academy/enrollments', async (req, res) => {
  const auth = await requireAuthenticatedUser(req, res);
  if (!auth) return;

  const userClient = getUserClient(auth.token);
  if (!userClient) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { data, error } = await userClient
    .from('course_enrollments')
    .select('*')
    .eq('user_id', auth.user.id)
    .order('updated_at', { ascending: false });

  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.json({ data: data || [] });
});

// Server-computed progress strictly from validated lecture completions (never trusts client progress/completed flags)
sqlBackendRouter.post('/academy/enrollments', async (req, res) => {
  const auth = await requireAuthenticatedUser(req, res);
  if (!auth) return;

  const courseId = cleanText(req.body?.courseId ?? req.body?.course_id, 120);
  const course = getCourseById(courseId);
  if (!course) {
    res.status(400).json({ error: 'Unknown or invalid courseId.' });
    return;
  }

  const rawLectures = req.body?.completedLectures ?? req.body?.completed_lectures;
  const submittedLectures = Array.isArray(rawLectures)
    ? rawLectures
        .filter((x: unknown): x is string => typeof x === 'string')
        .map((x) => cleanText(x, 120))
        .filter(Boolean)
        .slice(0, 200)
    : [];

  const userClient = getUserClient(auth.token);
  if (!userClient) {
    sendSupabaseUnconfigured(res);
    return;
  }

  // Load existing lecture completion rows owned by this learner
  const { data: existingLectureRows } = await userClient
    .from('lecture_completions')
    .select('lecture_id')
    .eq('user_id', auth.user.id)
    .eq('course_id', course.id);

  const existingLectures = Array.isArray(existingLectureRows)
    ? existingLectureRows.map((r: { lecture_id: string }) => r.lecture_id)
    : [];

  const computed = computeServerCourseProgress(course.id, submittedLectures, existingLectures);
  if (!computed) {
    res.status(400).json({ error: 'Unable to compute course progress.' });
    return;
  }

  // Persist normalized lecture-level completion rows under caller's RLS scope
  if (computed.validCompletedLectures.length > 0) {
    const newRows = computed.validCompletedLectures.map((lectureId) => ({
      user_id: auth.user.id,
      course_id: course.id,
      lecture_id: lectureId,
    }));
    await userClient
      .from('lecture_completions')
      .upsert(newRows, { onConflict: 'user_id,course_id,lecture_id', ignoreDuplicates: true });
  }

  const serviceClient = getServiceClient();
  const writer = serviceClient || userClient;

  // Read authoritative exam_passed state from server record (never from client body)
  const { data: existingEnrollment } = await writer
    .from('course_enrollments')
    .select('exam_passed, exam_score')
    .eq('user_id', auth.user.id)
    .eq('course_id', course.id)
    .maybeSingle();

  const examPassed = Boolean(existingEnrollment?.exam_passed);
  const completed = computed.allLecturesComplete && examPassed;

  const { data, error } = await writer
    .from('course_enrollments')
    .upsert(
      {
        user_id: auth.user.id,
        user_email: (auth.user.email || 'scholar@neuroaidevelopment.co.za').toLowerCase(),
        user_name: cleanText(req.body?.userName ?? req.body?.user_name, 160) || auth.user.email?.split('@')[0] || 'Scholar',
        course_id: course.id,
        course_title: course.title,
        progress: computed.progress,
        completed,
        completed_lectures: computed.validCompletedLectures,
      },
      { onConflict: 'user_id,course_id' }
    )
    .select()
    .maybeSingle();

  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.status(200).json({ enrollment: data });
});

// Server-authoritative capstone exam grading endpoint
sqlBackendRouter.post('/academy/enrollments/:courseId/exam', async (req, res) => {
  const auth = await requireAuthenticatedUser(req, res);
  if (!auth) return;

  const courseId = cleanText(req.params.courseId, 120);
  const answers = req.body?.answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
    res.status(400).json({ error: 'Exam answers map is required.' });
    return;
  }

  const graded = gradeCourseExamOnServer(courseId, answers as Record<string, unknown>);
  if (!graded) {
    res.status(400).json({ error: 'Unknown course or invalid exam.' });
    return;
  }

  const serviceClient = getServiceClient();
  if (!serviceClient) {
    res.status(503).json({
      error: 'Server-side exam verification requires SUPABASE_SERVICE_ROLE_KEY configuration.',
      code: 'service_role_missing',
    });
    return;
  }

  const { data: lectureRows } = await serviceClient
    .from('lecture_completions')
    .select('lecture_id')
    .eq('user_id', auth.user.id)
    .eq('course_id', graded.course.id);

  const existingLectures = Array.isArray(lectureRows)
    ? lectureRows.map((r: { lecture_id: string }) => r.lecture_id)
    : [];
  const computed = computeServerCourseProgress(graded.course.id, [], existingLectures);
  const allComplete = Boolean(computed?.allLecturesComplete);
  const courseCompleted = allComplete && graded.passed;

  const { data: enrollment, error } = await serviceClient
    .from('course_enrollments')
    .upsert(
      {
        user_id: auth.user.id,
        user_email: (auth.user.email || 'scholar@neuroaidevelopment.co.za').toLowerCase(),
        user_name:
          cleanText(req.body?.userName ?? req.body?.user_name, 160) ||
          auth.user.email?.split('@')[0] ||
          'Scholar',
        course_id: graded.course.id,
        course_title: graded.course.title,
        progress: computed?.progress ?? 0,
        completed: courseCompleted,
        completed_lectures: computed?.validCompletedLectures ?? [],
        exam_score: graded.score,
        exam_passed: graded.passed,
      },
      { onConflict: 'user_id,course_id' }
    )
    .select()
    .maybeSingle();

  if (error) {
    res.status(502).json({ error: 'Unable to record exam score.' });
    return;
  }

  res.json({
    score: graded.score,
    passed: graded.passed,
    passingScore: graded.passingScore,
    correctCount: graded.correctCount,
    totalQuestions: graded.totalQuestions,
    allLecturesComplete: allComplete,
    completed: courseCompleted,
    enrollment,
  });
});

sqlBackendRouter.get('/academy/certificates', async (req, res) => {
  const auth = await requireAuthenticatedUser(req, res);
  if (!auth) return;

  const userClient = getUserClient(auth.token);
  if (!userClient) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { data, error } = await userClient
    .from('certificates')
    .select('*')
    .eq('user_id', auth.user.id)
    .order('issued_at', { ascending: false });

  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.json({ data: data || [] });
});

// Server-only certificate issuance: verifies completed enrollment, generates unique cryptographic codes
sqlBackendRouter.post('/academy/certificates', async (req, res) => {
  const auth = await requireAuthenticatedUser(req, res);
  if (!auth) return;

  const courseId = cleanText(req.body?.courseId ?? req.body?.course_id, 120);
  const course = getCourseById(courseId);
  if (!course) {
    res.status(400).json({ error: 'Valid courseId is required.' });
    return;
  }

  const serviceClient = getServiceClient();
  if (!serviceClient) {
    res.status(503).json({
      error: 'Verified certificate issuance requires server SUPABASE_SERVICE_ROLE_KEY configuration.',
      code: 'service_role_missing',
    });
    return;
  }

  // Return existing certificate if already issued for this learner & course
  const { data: existingCert } = await serviceClient
    .from('certificates')
    .select('*')
    .eq('user_id', auth.user.id)
    .eq('course_id', course.id)
    .maybeSingle();

  if (existingCert) {
    res.status(200).json({ certificate: existingCert });
    return;
  }

  // Verify authoritative completion status server-side before minting
  const { data: enrollment, error: enrollErr } = await serviceClient
    .from('course_enrollments')
    .select('progress, completed, exam_passed')
    .eq('user_id', auth.user.id)
    .eq('course_id', course.id)
    .maybeSingle();

  if (enrollErr || !enrollment || !enrollment.completed || !enrollment.exam_passed || Number(enrollment.progress) < 100) {
    res.status(403).json({
      error: 'Certificate cannot be issued until all course modules are completed and the capstone exam is passed.',
    });
    return;
  }

  const { certificateId, verificationCode } = generateServerCertificateCodes(course.code);
  const recipientName =
    cleanText(req.body?.recipientName ?? req.body?.recipient_name, 200) ||
    auth.user.email?.split('@')[0] ||
    'Scholar';

  const { data, error } = await serviceClient
    .from('certificates')
    .insert({
      certificate_id: certificateId,
      verification_code: verificationCode,
      user_id: auth.user.id,
      recipient_name: recipientName,
      recipient_email: (auth.user.email || 'scholar@neuroaidevelopment.co.za').toLowerCase(),
      course_id: course.id,
      course_title: course.title,
      revoked: false,
    })
    .select()
    .maybeSingle();

  if (error) {
    res.status(502).json({ error: 'Unable to issue certificate.' });
    return;
  }
  res.status(201).json({ certificate: data });
});

sqlBackendRouter.post('/academy/paper-downloads', async (req, res) => {
  const auth = await requireAuthenticatedUser(req, res);
  if (!auth) return;

  const paperId = cleanText(req.body?.paperId ?? req.body?.paper_id, 160);
  const paperTitle = cleanText(req.body?.paperTitle ?? req.body?.paper_title, 300);
  if (!paperId || !paperTitle) {
    res.status(400).json({ error: 'paperId and paperTitle are required.' });
    return;
  }

  const userClient = getUserClient(auth.token);
  if (!userClient) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { error } = await userClient.from('paper_downloads').insert({
    user_id: auth.user.id,
    user_email: (auth.user.email || 'scholar@neuroaidevelopment.co.za').toLowerCase(),
    paper_id: paperId,
    paper_title: paperTitle,
  });

  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.status(201).json({ logged: true });
});

sqlBackendRouter.post('/academy/notifications', async (req, res) => {
  const auth = await requireAuthenticatedUser(req, res);
  if (!auth) return;

  const type = cleanText(req.body?.type, 40);
  const subject = cleanText(req.body?.subject, 300);
  if (!['enrollment', 'certificate', 'webinar', 'system'].includes(type) || !subject) {
    res.status(400).json({ error: 'Valid notification type and subject are required.' });
    return;
  }

  const userClient = getUserClient(auth.token);
  if (!userClient) {
    sendSupabaseUnconfigured(res);
    return;
  }
  const { error } = await userClient.from('email_notifications').insert({
    user_id: auth.user.id,
    user_email: (auth.user.email || 'scholar@neuroaidevelopment.co.za').toLowerCase(),
    user_name: cleanText(req.body?.userName ?? req.body?.user_name, 160) || 'Scholar',
    type,
    subject,
    course_id: cleanText(req.body?.courseId ?? req.body?.course_id, 120) || null,
    course_code: cleanText(req.body?.courseCode ?? req.body?.course_code, 80) || null,
    course_title: cleanText(req.body?.courseTitle ?? req.body?.course_title, 300) || null,
    status: cleanText(req.body?.status, 32) || 'simulated',
    provider: cleanText(req.body?.provider, 80) || 'sandbox',
  });

  if (error) {
    res.status(502).json({ error: error.message });
    return;
  }
  res.status(201).json({ logged: true });
});

export { hasServiceRoleKey };
