import { ACADEMY_COURSES, type Course } from '../../src/data/academyData.ts';

export interface ServerCourseProgressResult {
  course: Course;
  validCompletedLectures: string[];
  totalModules: number;
  progress: number;
  allLecturesComplete: boolean;
}

export interface ServerExamGradeResult {
  course: Course;
  score: number;
  passed: boolean;
  passingScore: number;
  correctCount: number;
  totalQuestions: number;
}

export function getCourseById(courseId: string): Course | undefined {
  return ACADEMY_COURSES.find((c) => c.id === courseId);
}

export function getValidModuleIds(courseId: string): Set<string> {
  const course = getCourseById(courseId);
  if (!course) return new Set();
  return new Set(course.modules.map((m) => m.id));
}

export function computeServerCourseProgress(
  courseId: string,
  submittedLectures: string[],
  existingLectures: string[] = []
): ServerCourseProgressResult | null {
  const course = getCourseById(courseId);
  if (!course) return null;

  const validIds = new Set(course.modules.map((m) => m.id));
  const merged = new Set<string>();

  for (const id of existingLectures) {
    if (typeof id === 'string' && validIds.has(id)) {
      merged.add(id);
    }
  }
  for (const id of submittedLectures) {
    if (typeof id === 'string' && validIds.has(id)) {
      merged.add(id);
    }
  }

  const validCompletedLectures = Array.from(merged);
  const totalModules = Math.max(course.modules.length, 1);
  const progress = Math.min(100, Math.round((validCompletedLectures.length / totalModules) * 10000) / 100);

  return {
    course,
    validCompletedLectures,
    totalModules: course.modules.length,
    progress,
    allLecturesComplete: course.modules.length > 0 && validCompletedLectures.length >= course.modules.length,
  };
}

export function gradeCourseExamOnServer(
  courseId: string,
  answers: Record<string, unknown>
): ServerExamGradeResult | null {
  const course = getCourseById(courseId);
  if (!course) return null;

  const questions = course.finalAssignment.questions || [];
  const totalQuestions = questions.length;
  if (totalQuestions === 0) {
    return null;
  }

  let correctCount = 0;
  for (const q of questions) {
    const chosen = answers[q.id];
    if (typeof chosen === 'number' && chosen === q.correctIndex) {
      correctCount += 1;
    }
  }

  const score = Math.round((correctCount / totalQuestions) * 100);
  const passingScore = course.finalAssignment.passingScorePercent || 70;

  return {
    course,
    score,
    passed: score >= passingScore,
    passingScore,
    correctCount,
    totalQuestions,
  };
}
