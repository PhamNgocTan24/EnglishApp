import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from './firebase';
import type { StudyLesson, UserProfile, VocabItem } from '../types/learning';
import { createSeedLessons, createSeedVocab } from '../data/seedData';
import { getTodayDateKey } from '../utils/srsEngine';

const LS_KEYS = {
  vocab: 'boardlingo_vocab_v1',
  lessons: 'boardlingo_lessons_v1',
  profile: 'boardlingo_profile_v1',
};

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 120);
  return cleaned.length > 0 ? cleaned : `id-${Date.now()}`;
}

function clampStr(val: string | undefined, maxLen: number, fallback = ''): string {
  const s = (val ?? fallback).trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function clampNum(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.min(max, Math.max(min, val));
}

// --- Local Storage Guest Helpers ---
export function loadGuestState(): {
  profile: UserProfile;
  vocab: VocabItem[];
  lessons: StudyLesson[];
} {
  try {
    const rawProfile = localStorage.getItem(LS_KEYS.profile);
    const rawVocab = localStorage.getItem(LS_KEYS.vocab);
    const rawLessons = localStorage.getItem(LS_KEYS.lessons);

    const profile: UserProfile = rawProfile
      ? JSON.parse(rawProfile)
      : {
          userId: 'guest',
          displayName: 'Học viên BoardLingo',
          dailyGoal: 15,
          streakDays: 4,
          totalReviews: 28,
          lastStudyDate: getTodayDateKey(),
        };

    const vocab: VocabItem[] = rawVocab ? JSON.parse(rawVocab) : createSeedVocab('guest');
    const lessons: StudyLesson[] = rawLessons ? JSON.parse(rawLessons) : createSeedLessons('guest');

    if (!rawVocab) localStorage.setItem(LS_KEYS.vocab, JSON.stringify(vocab));
    if (!rawLessons) localStorage.setItem(LS_KEYS.lessons, JSON.stringify(lessons));
    if (!rawProfile) localStorage.setItem(LS_KEYS.profile, JSON.stringify(profile));

    return { profile, vocab, lessons };
  } catch {
    return {
      profile: {
        userId: 'guest',
        displayName: 'Học viên BoardLingo',
        dailyGoal: 15,
        streakDays: 4,
        totalReviews: 28,
        lastStudyDate: getTodayDateKey(),
      },
      vocab: createSeedVocab('guest'),
      lessons: createSeedLessons('guest'),
    };
  }
}

export function saveGuestState(
  profile: UserProfile,
  vocab: VocabItem[],
  lessons: StudyLesson[],
): void {
  try {
    localStorage.setItem(LS_KEYS.profile, JSON.stringify(profile));
    localStorage.setItem(LS_KEYS.vocab, JSON.stringify(vocab));
    localStorage.setItem(LS_KEYS.lessons, JSON.stringify(lessons));
  } catch {
    // Ignore storage quota exceptions in restricted sandboxes
  }
}

// --- Firestore Authenticated Sync Helpers ---
export async function ensureUserProfileInCloud(
  uid: string,
  displayName: string,
): Promise<UserProfile> {
  const userPath = `users/${uid}`;
  const ref = doc(db, 'users', uid);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      const d = snap.data();
      return {
        userId: uid,
        displayName: String(d.displayName || displayName || 'Học viên'),
        dailyGoal: Number(d.dailyGoal || 15),
        streakDays: Number(d.streakDays || 1),
        totalReviews: Number(d.totalReviews || 0),
        lastStudyDate: String(d.lastStudyDate || getTodayDateKey()),
      };
    }

    const today = getTodayDateKey();
    const safeName = clampStr(displayName, 100, 'Học viên BoardLingo') || 'Học viên BoardLingo';
    await setDoc(ref, {
      userId: uid,
      displayName: safeName,
      dailyGoal: 15,
      streakDays: 1,
      totalReviews: 0,
      lastStudyDate: today,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    return {
      userId: uid,
      displayName: safeName,
      dailyGoal: 15,
      streakDays: 1,
      totalReviews: 0,
      lastStudyDate: today,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, userPath);
  }
}

export async function loadCloudWorkspace(
  uid: string,
  displayName: string,
): Promise<{ profile: UserProfile; vocab: VocabItem[]; lessons: StudyLesson[] }> {
  const profile = await ensureUserProfileInCloud(uid, displayName);

  const vocabPath = `users/${uid}/vocab`;
  const lessonsPath = `users/${uid}/lessons`;

  const fetchVocab = async (): Promise<VocabItem[]> => {
    try {
      const vq = query(collection(db, vocabPath), where('userId', '==', uid), limit(300));
      const vsnap = await getDocs(vq);
      return vsnap.docs.map((docSnap) => {
        const d = docSnap.data();
        return {
          id: docSnap.id,
          userId: uid,
          lessonId: String(d.lessonId || 'manual'),
          term: String(d.term || ''),
          ipa: String(d.ipa || ''),
          partOfSpeech: String(d.partOfSpeech || 'word'),
          meaningVi: String(d.meaningVi || ''),
          exampleEn: String(d.exampleEn || ''),
          exampleVi: String(d.exampleVi || ''),
          collocations: Array.isArray(d.collocations) ? d.collocations.slice(0, 6) : [],
          pronunciationTip: String(d.pronunciationTip || ''),
          srsLevel: Number(d.srsLevel || 1),
          easeFactor: Number(d.easeFactor || 2.5),
          intervalMinutes: Number(d.intervalMinutes || 10),
          nextReviewAt: Number(d.nextReviewAt || Date.now()),
          reviewCount: Number(d.reviewCount || 0),
          source: (d.source || 'whiteboard') as VocabItem['source'],
          createdAtMs: d.createdAt?.toMillis?.() ?? Date.now(),
          updatedAtMs: d.updatedAt?.toMillis?.() ?? Date.now(),
        };
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, vocabPath);
    }
  };

  const fetchLessons = async (): Promise<StudyLesson[]> => {
    try {
      const lq = query(collection(db, lessonsPath), where('userId', '==', uid), limit(60));
      const lsnap = await getDocs(lq);
      return lsnap.docs.map((docSnap) => {
        const d = docSnap.data();
        return {
          id: docSnap.id,
          userId: uid,
          title: String(d.title || ''),
          topic: String(d.topic || 'General'),
          level: (d.level || 'B1') as StudyLesson['level'],
          sceneKey: (d.sceneKey || 'office') as StudyLesson['sceneKey'],
          summaryVi: String(d.summaryVi || ''),
          grammarNotes: Array.isArray(d.grammarNotes) ? d.grammarNotes.slice(0, 8) : [],
          targetTerms: Array.isArray(d.targetTerms) ? d.targetTerms.slice(0, 30) : [],
          dialogueLines: Array.isArray(d.dialogueLines) ? d.dialogueLines.slice(0, 32) : [],
          status: (d.status || 'active') as StudyLesson['status'],
          createdAtMs: d.createdAt?.toMillis?.() ?? Date.now(),
          updatedAtMs: d.updatedAt?.toMillis?.() ?? Date.now(),
        };
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, lessonsPath);
    }
  };

  const [vocab, lessons] = await Promise.all([fetchVocab(), fetchLessons()]);
  return { profile, vocab, lessons };
}

export async function saveVocabItemsToCloud(uid: string, items: VocabItem[]): Promise<void> {
  if (items.length === 0) return;
  const vocabPath = `users/${uid}/vocab`;
  try {
    for (let i = 0; i < items.length; i += 100) {
      const batch = writeBatch(db);
      const chunk = items.slice(i, i + 100);
      for (const item of chunk) {
        const safeId = sanitizeId(item.id);
        const ref = doc(db, vocabPath, safeId);
        batch.set(ref, {
          userId: uid,
          lessonId: sanitizeId(item.lessonId || 'lesson-custom'),
          term: clampStr(item.term, 120, 'term'),
          ipa: clampStr(item.ipa, 120),
          partOfSpeech: clampStr(item.partOfSpeech, 40, 'word'),
          meaningVi: clampStr(item.meaningVi, 300, 'Nghĩa tiếng Việt'),
          exampleEn: clampStr(item.exampleEn, 400),
          exampleVi: clampStr(item.exampleVi, 400),
          collocations: (item.collocations || [])
            .map((c) => clampStr(c, 120))
            .filter(Boolean)
            .slice(0, 6),
          pronunciationTip: clampStr(item.pronunciationTip, 300),
          srsLevel: clampNum(Math.round(item.srsLevel || 1), 1, 5),
          easeFactor: clampNum(item.easeFactor || 2.5, 1.3, 3.5),
          intervalMinutes: clampNum(Math.round(item.intervalMinutes || 10), 0, 525600),
          nextReviewAt: Math.max(0, Math.round(item.nextReviewAt || Date.now())),
          reviewCount: clampNum(Math.round(item.reviewCount || 0), 0, 100000),
          source: ['whiteboard', 'shadowing', 'manual', 'seed'].includes(item.source)
            ? item.source
            : 'whiteboard',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, vocabPath);
  }
}

export async function updateVocabSrsInCloud(
  uid: string,
  vocabId: string,
  update: Pick<VocabItem, 'srsLevel' | 'easeFactor' | 'intervalMinutes' | 'nextReviewAt' | 'reviewCount'>,
): Promise<void> {
  const safeId = sanitizeId(vocabId);
  const path = `users/${uid}/vocab/${safeId}`;
  try {
    await updateDoc(doc(db, `users/${uid}/vocab`, safeId), {
      srsLevel: clampNum(Math.round(update.srsLevel), 1, 5),
      easeFactor: clampNum(update.easeFactor, 1.3, 3.5),
      intervalMinutes: clampNum(Math.round(update.intervalMinutes), 0, 525600),
      nextReviewAt: Math.max(0, Math.round(update.nextReviewAt)),
      reviewCount: clampNum(Math.round(update.reviewCount), 0, 100000),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateVocabDetailsInCloud(
  uid: string,
  vocabId: string,
  details: Pick<
    VocabItem,
    | 'term'
    | 'ipa'
    | 'partOfSpeech'
    | 'meaningVi'
    | 'exampleEn'
    | 'exampleVi'
    | 'collocations'
    | 'pronunciationTip'
  >,
): Promise<void> {
  const safeId = sanitizeId(vocabId);
  const path = `users/${uid}/vocab/${safeId}`;
  try {
    await updateDoc(doc(db, `users/${uid}/vocab`, safeId), {
      term: clampStr(details.term, 120, 'term'),
      ipa: clampStr(details.ipa, 120),
      partOfSpeech: clampStr(details.partOfSpeech, 40, 'word'),
      meaningVi: clampStr(details.meaningVi, 300, 'Nghĩa tiếng Việt'),
      exampleEn: clampStr(details.exampleEn, 400),
      exampleVi: clampStr(details.exampleVi, 400),
      collocations: (details.collocations || [])
        .map((c) => clampStr(c, 120))
        .filter(Boolean)
        .slice(0, 6),
      pronunciationTip: clampStr(details.pronunciationTip, 300),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteVocabInCloud(uid: string, vocabId: string): Promise<void> {
  const safeId = sanitizeId(vocabId);
  const path = `users/${uid}/vocab/${safeId}`;
  try {
    await deleteDoc(doc(db, `users/${uid}/vocab`, safeId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function saveLessonToCloud(uid: string, lesson: StudyLesson): Promise<void> {
  const safeId = sanitizeId(lesson.id);
  const path = `users/${uid}/lessons/${safeId}`;
  try {
    await setDoc(doc(db, `users/${uid}/lessons`, safeId), {
      userId: uid,
      title: clampStr(lesson.title, 160, 'Untitled Lesson'),
      topic: clampStr(lesson.topic, 100, 'General'),
      level: ['A2', 'B1', 'B2', 'C1'].includes(lesson.level) ? lesson.level : 'B1',
      sceneKey: ['office', 'coffee', 'airport'].includes(lesson.sceneKey)
        ? lesson.sceneKey
        : 'office',
      summaryVi: clampStr(lesson.summaryVi, 600),
      grammarNotes: (lesson.grammarNotes || [])
        .map((n) => clampStr(n, 300))
        .filter(Boolean)
        .slice(0, 8),
      targetTerms: (lesson.targetTerms || [])
        .map((t) => clampStr(t, 120))
        .filter(Boolean)
        .slice(0, 30),
      dialogueLines: (lesson.dialogueLines || []).slice(0, 32),
      status: 'active',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function deleteLessonInCloud(uid: string, lessonId: string): Promise<void> {
  const safeId = sanitizeId(lessonId);
  const path = `users/${uid}/lessons/${safeId}`;
  try {
    await deleteDoc(doc(db, `users/${uid}/lessons`, safeId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function updateProfileStatsInCloud(
  uid: string,
  stats: Pick<UserProfile, 'streakDays' | 'totalReviews' | 'lastStudyDate'>,
): Promise<void> {
  const path = `users/${uid}`;
  try {
    await updateDoc(doc(db, 'users', uid), {
      streakDays: clampNum(Math.round(stats.streakDays), 0, 36500),
      totalReviews: clampNum(Math.round(stats.totalReviews), 0, 10000000),
      lastStudyDate: stats.lastStudyDate,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}
