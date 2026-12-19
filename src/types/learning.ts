export type SrsRating = 'again' | 'hard' | 'good' | 'easy';

export type VocabSource = 'whiteboard' | 'shadowing' | 'manual' | 'seed';

export type CefrLevel = 'A2' | 'B1' | 'B2' | 'C1';

export type SceneKey = 'office' | 'coffee' | 'airport';

export interface VocabItem {
  id: string;
  userId: string;
  lessonId: string;
  term: string;
  ipa: string;
  partOfSpeech: string;
  meaningVi: string;
  exampleEn: string;
  exampleVi: string;
  collocations: string[];
  pronunciationTip: string;
  srsLevel: number; // 1..5
  easeFactor: number; // 1.3..3.5
  intervalMinutes: number;
  nextReviewAt: number; // epoch ms
  reviewCount: number;
  source: VocabSource;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface DialogueLine {
  id: string;
  speaker: 'Alex' | 'Maya';
  textEn: string;
  textVi: string;
  ipaFocus: string;
  startSec: number;
  endSec: number;
}

export interface StudyLesson {
  id: string;
  userId: string;
  title: string;
  topic: string;
  level: CefrLevel;
  sceneKey: SceneKey;
  summaryVi: string;
  grammarNotes: string[];
  targetTerms: string[];
  dialogueLines: DialogueLine[];
  status: 'active' | 'archived';
  createdAtMs: number;
  updatedAtMs: number;
}

export interface UserProfile {
  userId: string;
  displayName: string;
  dailyGoal: number;
  streakDays: number;
  totalReviews: number;
  lastStudyDate: string; // YYYY-MM-DD
}

export interface ScannedWhiteboardDraft {
  lessonTitle: string;
  topic: string;
  level: CefrLevel;
  sceneKey: SceneKey;
  summaryVi: string;
  grammarNotes: string[];
  vocabulary: Array<{
    term: string;
    ipa: string;
    partOfSpeech: string;
    meaningVi: string;
    exampleEn: string;
    exampleVi: string;
    collocations: string[];
    pronunciationTip: string;
  }>;
}

export interface ShadowWordResult {
  word: string;
  status: 'matched' | 'close' | 'missed';
  heard?: string;
}

export interface ShadowScoreReport {
  scorePercent: number;
  matchedCount: number;
  totalWords: number;
  transcript: string;
  wordResults: ShadowWordResult[];
  endingSoundAlerts: string[];
  coachingTipVi?: string;
}

export type ExerciseKind = 'cloze' | 'listening' | 'sentence_order' | 'collocation';

export interface ExerciseQuestion {
  id: string;
  kind: ExerciseKind;
  vocabId: string;
  term: string;
  promptVi: string;
  promptEn: string;
  options?: string[];
  chunks?: string[];
  correctAnswer: string;
  explanationVi: string;
  ipa: string;
}

export interface RoleplayMessage {
  id: string;
  role: 'user' | 'assistant';
  textEn: string;
  textVi?: string;
  nativeRewrite?: string;
  coachingTipVi?: string;
  usedTerms?: string[];
}

export interface RoleplayScenario {
  id: string;
  titleVi: string;
  subtitleEn: string;
  sceneKey: SceneKey;
  level: CefrLevel;
  aiRole: string;
  openingEn: string;
  openingVi: string;
  promptContext: string;
}
