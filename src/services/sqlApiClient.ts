import { supabase } from '../supabase';
import { safeFetchJson } from '../utils/safeFetchJson';

let memoryServerAdminToken: string | null = null;

export function setServerAdminToken(token: string | null) {
  memoryServerAdminToken = token && token.trim() ? token.trim() : null;
}

export function getServerAdminToken(): string | null {
  return memoryServerAdminToken;
}

export async function getActiveAccessToken(): Promise<string | null> {
  if (memoryServerAdminToken) {
    return memoryServerAdminToken;
  }
  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    return session?.access_token || null;
  } catch {
    return null;
  }
}

export interface AdminAuthStatus {
  envConfigured: boolean;
  claimed: boolean;
  ready: boolean;
  needsClaim: boolean;
}

export interface ServerAdminUser {
  uid: string;
  id: string;
  email: string;
  displayName: string;
  country: string;
  role: 'super_admin';
}

export async function getAdminAuthStatus(): Promise<AdminAuthStatus | null> {
  const res = await safeFetchJson<AdminAuthStatus>('/api/v1/sql/admin/auth/status');
  return res.ok ? res.data : null;
}

export async function claimAdminPasscode(
  email: string,
  passcode: string
): Promise<{ token: string; user: ServerAdminUser }> {
  const res = await safeFetchJson<{ token?: string; user?: ServerAdminUser }>(
    '/api/v1/sql/admin/auth/claim',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email.trim().toLowerCase(), passcode }),
    }
  );

  if (!res.ok) {
    const errMsg = 'error' in res ? res.error : 'Unable to initialize Super Admin passcode.';
    throw new Error(errMsg);
  }

  const payload = 'data' in res ? res.data : undefined;
  if (!payload?.token || !payload?.user) {
    throw new Error('Unable to initialize Super Admin passcode.');
  }

  setServerAdminToken(payload.token);
  return { token: payload.token, user: payload.user };
}

export async function loginAdminViaServer(
  email: string,
  password: string
): Promise<{ token: string; user: ServerAdminUser }> {
  const res = await safeFetchJson<{
    token?: string;
    user?: ServerAdminUser;
    needsClaim?: boolean;
  }>('/api/v1/sql/admin/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: email.trim().toLowerCase(), password }),
  });

  if (!res.ok) {
    const errMsg = 'error' in res ? res.error : 'Invalid super admin credentials.';
    const err = new Error(errMsg) as Error & {
      needsClaim?: boolean;
    };
    if (res.status === 409) {
      err.needsClaim = true;
    }
    throw err;
  }

  const payload = 'data' in res ? res.data : undefined;
  if (!payload?.token || !payload?.user) {
    throw new Error('Invalid super admin credentials.');
  }

  setServerAdminToken(payload.token);
  return { token: payload.token, user: payload.user };
}

export async function postNewsletterSubscription(email: string, source = 'footer_newsletter'): Promise<{ ok: boolean }> {
  const cleanEmail = email.trim().toLowerCase();
  const res = await safeFetchJson<{ subscription?: unknown; alreadySubscribed?: boolean }>(
    '/api/v1/sql/subscriptions',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: cleanEmail, source }),
    }
  );

  if (res.ok) {
    return { ok: true };
  }

  const { error } = await supabase.from('subscriptions').insert({
    email: cleanEmail,
    status: 'active',
    source,
  });
  if (error && error.code !== '23505') {
    throw error;
  }
  return { ok: true };
}

export async function postContactSubmission(payload: {
  fullName: string;
  organization?: string;
  email: string;
  teamScale?: string;
  goal?: string;
  message: string;
  inquiryType?: string;
}): Promise<{ ok: boolean }> {
  const res = await safeFetchJson('/api/v1/sql/contact-submissions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (res.ok) {
    return { ok: true };
  }

  const { error } = await supabase.from('contact_submissions').insert({
    full_name: payload.fullName,
    organization: payload.organization || null,
    email: payload.email.trim().toLowerCase(),
    team_scale: payload.teamScale || null,
    goal: payload.goal || null,
    message: payload.message,
    inquiry_type: payload.inquiryType || 'General Inquiries',
    status: 'unread',
  });
  if (error) throw error;
  return { ok: true };
}

export async function postPartnerApplication(payload: {
  company: string;
  type?: string;
  country?: string;
  interest?: string;
  objectives?: string;
  email: string;
}): Promise<{ ok: boolean }> {
  const res = await safeFetchJson('/api/v1/sql/partner-applications', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (res.ok) {
    return { ok: true };
  }

  const { error } = await supabase.from('partner_applications').insert({
    company: payload.company,
    type: payload.type || null,
    country: payload.country || null,
    interest: payload.interest || null,
    objectives: payload.objectives || null,
    email: payload.email.trim().toLowerCase(),
    status: 'pending',
  });
  if (error) throw error;
  return { ok: true };
}

export async function fetchPublishedWebinars(): Promise<any[]> {
  const res = await safeFetchJson<{ data?: any[] }>('/api/v1/sql/webinars');
  if (res.ok && Array.isArray(res.data?.data)) {
    return res.data.data;
  }

  const { data, error } = await supabase
    .from('webinars')
    .select('*')
    .eq('is_published', true)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function postWebinarRegistration(payload: {
  fullName: string;
  email: string;
  organization?: string;
  title?: string;
  country?: string;
  interestSector?: string;
  comments?: string;
  track: string;
}): Promise<{ ok: boolean }> {
  const res = await safeFetchJson('/api/v1/sql/webinar-registrations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (res.ok) {
    return { ok: true };
  }

  const { error } = await supabase.from('webinar_registrations').insert({
    full_name: payload.fullName,
    email: payload.email.trim().toLowerCase(),
    organization: payload.organization || null,
    title: payload.title || null,
    country: payload.country || null,
    interest_sector: payload.interestSector || 'Fintech Infrastructure',
    comments: payload.comments || null,
    track: payload.track,
    status: 'registered',
  });
  if (error) throw error;
  return { ok: true };
}

export async function verifyCertificateInRegistry(code: string): Promise<{
  verified: boolean;
  credential?: {
    certificate_id: string;
    verification_code: string;
    recipient_name: string;
    course_id: string;
    course_title: string;
    issued_at: string;
    is_valid: boolean;
  };
} | null> {
  if (!code.trim()) return null;

  const res = await safeFetchJson<{ verified: boolean; credential?: any }>(
    `/api/v1/sql/academy/certificates/verify/${encodeURIComponent(code.trim())}`
  );
  if (res.ok && res.data?.credential) {
    return res.data;
  }

  try {
    const { data, error } = await supabase.rpc('verify_certificate', { p_code: code.trim() });
    if (error) return null;
    const match = Array.isArray(data) ? data[0] : data;
    if (!match) return null;
    return { verified: Boolean(match.is_valid), credential: match };
  } catch {
    return null;
  }
}

export async function syncCourseEnrollmentToSql(payload: {
  courseId: string;
  courseTitle: string;
  userName?: string;
  progress: number;
  completed?: boolean;
  completedLectures: string[];
}): Promise<void> {
  const token = await getActiveAccessToken();
  if (!token) return;

  await safeFetchJson('/api/v1/sql/academy/enrollments', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
}

export async function fetchUserEnrollmentsFromSql(): Promise<any[]> {
  const token = await getActiveAccessToken();
  if (!token) return [];

  const res = await safeFetchJson<{ data?: any[] }>('/api/v1/sql/academy/enrollments', {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (res.ok && Array.isArray(res.data?.data)) {
    return res.data.data;
  }
  return [];
}

export async function fetchUserCertificatesFromSql(): Promise<any[]> {
  const token = await getActiveAccessToken();
  if (!token) return [];

  const res = await safeFetchJson<{ data?: any[] }>('/api/v1/sql/academy/certificates', {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (res.ok && Array.isArray(res.data?.data)) {
    return res.data.data;
  }
  return [];
}

export async function syncCertificateToSql(payload: {
  courseId: string;
  courseTitle: string;
  certificateId: string;
  verificationCode: string;
  recipientName?: string;
}): Promise<void> {
  const token = await getActiveAccessToken();
  if (!token) return;

  await safeFetchJson('/api/v1/sql/academy/certificates', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
}

export async function toggleReviewHelpfulInSql(
  reviewId: string,
  isRemoving: boolean
): Promise<{ updated: boolean; helpfulCount?: number } | null> {
  const token = await getActiveAccessToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await safeFetchJson<{ updated: boolean; helpfulCount?: number }>(
    `/api/v1/sql/academy/reviews/${encodeURIComponent(reviewId)}/helpful`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: isRemoving ? 'decrement' : 'increment' }),
    }
  );
  return res.ok ? res.data : null;
}

export async function logPaperDownloadToSql(paperId: string, paperTitle: string): Promise<void> {
  const token = await getActiveAccessToken();
  if (!token) return;

  await safeFetchJson('/api/v1/sql/academy/paper-downloads', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ paperId, paperTitle }),
  });
}

export async function logEmailNotificationToSql(payload: {
  type: 'enrollment' | 'certificate' | 'webinar' | 'system';
  subject: string;
  userName?: string;
  courseId?: string;
  courseCode?: string;
  courseTitle?: string;
  status: 'delivered' | 'simulated' | 'failed';
  provider: string;
}): Promise<void> {
  const token = await getActiveAccessToken();
  if (!token) return;

  await safeFetchJson('/api/v1/sql/academy/notifications', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(payload),
  });
}

// =========================================================================
// Portal Super Admin SQL API Operations
// =========================================================================

async function fetchAdminJson<T>(url: string, init?: RequestInit): Promise<T | null> {
  const token = await getActiveAccessToken();
  if (!token) return null;
  const res = await safeFetchJson<T>(url, {
    ...init,
    headers: {
      ...(init?.headers || {}),
      Authorization: `Bearer ${token}`,
    },
  });
  return res.ok ? res.data : null;
}

export async function fetchPortalRegistrationsFromSql(): Promise<any[] | null> {
  const data = await fetchAdminJson<{ data?: any[] }>('/api/v1/sql/webinar-registrations');
  return data && Array.isArray(data.data) ? data.data : null;
}

export async function fetchPortalPartnersFromSql(): Promise<any[] | null> {
  const data = await fetchAdminJson<{ data?: any[] }>('/api/v1/sql/partner-applications');
  return data && Array.isArray(data.data) ? data.data : null;
}

export async function fetchPortalContactsFromSql(): Promise<any[] | null> {
  const data = await fetchAdminJson<{ data?: any[] }>('/api/v1/sql/contact-submissions');
  return data && Array.isArray(data.data) ? data.data : null;
}

export async function fetchPortalSubscriptionsFromSql(): Promise<any[] | null> {
  const data = await fetchAdminJson<{ data?: any[] }>('/api/v1/sql/subscriptions');
  return data && Array.isArray(data.data) ? data.data : null;
}

export async function createWebinarViaSql(payload: {
  date: string;
  track: string;
  duration: string;
  focus: string;
  team: string;
}): Promise<any | null> {
  const data = await fetchAdminJson<{ webinar?: any }>('/api/v1/sql/webinars', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return data?.webinar || null;
}

export async function deleteWebinarViaSql(id: string | number): Promise<boolean> {
  const data = await fetchAdminJson<{ deleted?: boolean }>(
    `/api/v1/sql/webinars/${encodeURIComponent(String(id))}`,
    { method: 'DELETE' }
  );
  return Boolean(data?.deleted);
}

export async function updatePartnerStatusViaSql(id: string | number, status: string): Promise<boolean> {
  const data = await fetchAdminJson<{ application?: any }>(
    `/api/v1/sql/partner-applications/${encodeURIComponent(String(id))}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    }
  );
  return Boolean(data?.application);
}

export async function deletePartnerViaSql(id: string | number): Promise<boolean> {
  const data = await fetchAdminJson<{ deleted?: boolean }>(
    `/api/v1/sql/partner-applications/${encodeURIComponent(String(id))}`,
    { method: 'DELETE' }
  );
  return Boolean(data?.deleted);
}

export async function updateContactStatusViaSql(id: string | number, status: string): Promise<boolean> {
  const data = await fetchAdminJson<{ submission?: any }>(
    `/api/v1/sql/contact-submissions/${encodeURIComponent(String(id))}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    }
  );
  return Boolean(data?.submission);
}

export async function deleteContactViaSql(id: string | number): Promise<boolean> {
  const data = await fetchAdminJson<{ deleted?: boolean }>(
    `/api/v1/sql/contact-submissions/${encodeURIComponent(String(id))}`,
    { method: 'DELETE' }
  );
  return Boolean(data?.deleted);
}

export async function deleteSubscriberViaSql(id: string | number): Promise<boolean> {
  const data = await fetchAdminJson<{ deleted?: boolean }>(
    `/api/v1/sql/subscriptions/${encodeURIComponent(String(id))}`,
    { method: 'DELETE' }
  );
  return Boolean(data?.deleted);
}
