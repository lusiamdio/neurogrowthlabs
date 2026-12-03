export interface ScopedUserLike {
  uid?: string | null;
  id?: string | null;
  email?: string | null;
}

const ENROLLED_KEY = 'ngl_enrolled_courses_map';
const COMPLETED_KEY = 'ngl_completed_modules_map';
const EXAM_SCORES_KEY = 'ngl_course_exam_scores_map';
const DOWNLOADED_PAPERS_KEY = 'ngl_downloaded_papers_map';
const CERT_DATES_KEY = 'ngl_certificate_dates_map';

export function getLearnerScopeKey(user: ScopedUserLike | null | undefined): string {
  const email = (user?.email || '').trim().toLowerCase();
  if (email) return email;
  const uid = (user?.uid || user?.id || '').trim();
  if (uid) return uid;
  return 'guest';
}

function readScopedMap<T>(storageKey: string): Record<string, T> {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeScopedMap<T>(storageKey: string, map: Record<string, T>) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

export function readScopedEnrolledCourses(scope: string): string[] {
  const map = readScopedMap<string[]>(ENROLLED_KEY);
  return Array.isArray(map[scope]) ? map[scope] : [];
}

export function writeScopedEnrolledCourses(scope: string, courseIds: string[]) {
  const map = readScopedMap<string[]>(ENROLLED_KEY);
  map[scope] = Array.from(new Set(courseIds));
  writeScopedMap(ENROLLED_KEY, map);
}

export function readScopedCompletedModules(scope: string): Record<string, string[]> {
  const map = readScopedMap<Record<string, string[]>>(COMPLETED_KEY);
  const entry = map[scope];
  return entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
}

export function writeScopedCompletedModules(scope: string, completedByCourse: Record<string, string[]>) {
  const map = readScopedMap<Record<string, string[]>>(COMPLETED_KEY);
  map[scope] = completedByCourse;
  writeScopedMap(COMPLETED_KEY, map);
}

export function readScopedExamScores(scope: string): Record<string, number> {
  const map = readScopedMap<Record<string, number>>(EXAM_SCORES_KEY);
  const entry = map[scope];
  return entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : {};
}

export function writeScopedExamScores(scope: string, scores: Record<string, number>) {
  const map = readScopedMap<Record<string, number>>(EXAM_SCORES_KEY);
  map[scope] = scores;
  writeScopedMap(EXAM_SCORES_KEY, map);
}

export function readScopedDownloadedPapers(scope: string): string[] {
  const map = readScopedMap<string[]>(DOWNLOADED_PAPERS_KEY);
  return Array.isArray(map[scope]) ? map[scope] : [];
}

export function writeScopedDownloadedPapers(scope: string, paperIds: string[]) {
  const map = readScopedMap<string[]>(DOWNLOADED_PAPERS_KEY);
  map[scope] = Array.from(new Set(paperIds));
  writeScopedMap(DOWNLOADED_PAPERS_KEY, map);
}

export function getOrCreateScopedCertificateDate(scope: string, courseId: string): string {
  const map = readScopedMap<Record<string, string>>(CERT_DATES_KEY);
  const scopeDates = map[scope] && typeof map[scope] === 'object' ? map[scope] : {};
  if (scopeDates[courseId]) {
    return scopeDates[courseId];
  }
  const formatted = new Date().toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  map[scope] = { ...scopeDates, [courseId]: formatted };
  writeScopedMap(CERT_DATES_KEY, map);
  return formatted;
}

export function clearSessionLearnerArtifacts() {
  try {
    localStorage.removeItem('local_admin_session');
    localStorage.removeItem('ngl_learner_session');
    // Remove any legacy unscoped keys so they cannot bleed between sessions
    localStorage.removeItem('ngl_enrolled_courses');
    localStorage.removeItem('ngl_completed_modules');
    localStorage.removeItem('ngl_course_exam_scores');
    localStorage.removeItem('ngl_downloaded_papers');
    localStorage.removeItem('ngl_certificate_dates');
    window.dispatchEvent(new Event('ngl_auth_changed'));
  } catch {
    // Non-blocking cleanup
  }
}
