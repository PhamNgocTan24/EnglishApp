import { useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import { Check, Loader2, X } from 'lucide-react';
import { auth, googleProvider } from './lib/firebase';
import {
  deleteLessonInCloud,
  deleteVocabInCloud,
  loadCloudWorkspace,
  loadGuestState,
  saveGuestState,
  saveLessonToCloud,
  saveVocabItemsToCloud,
  updateProfileStatsInCloud,
  updateVocabDetailsInCloud,
  updateVocabSrsInCloud,
} from './lib/storageService';
import { stopActiveAudio } from './lib/audioPlayer';
import {
  createPodcastOnServer,
  enrichManualVocab,
  fetchPodcastAudioBlob,
  generateAiLesson,
  scanWhiteboardImage,
  synthesizePodcastAudioJob,
} from './lib/aiApi';
import {
  deletePodcastAudioFromDb,
  listCachedPodcastLessonIds,
  savePodcastAudioToDb,
  type StoredPodcastMeta,
} from './lib/podcastAudioStore';
import { resolvePodcastPreset, type PodcastDurationPreset } from './utils/wavConcat';
import {
  calculateNextReview,
  getDueVocab,
  getTodayDateKey,
  selectPodcastVocabBySrsPriority,
} from './utils/srsEngine';
import {
  buildInstantDraftFromManualEntries,
  chunkManualEntries,
  mergeEnrichedBatchDraft,
  parseManualVocabInput,
} from './utils/vocabImport';
import type {
  CefrLevel,
  ScannedWhiteboardDraft,
  SceneKey,
  SrsRating,
  StudyLesson,
  UserProfile,
  VocabItem,
} from './types/learning';
import { createSeedLessons, createSeedVocab } from './data/seedData';
import { ErrorBoundary } from './components/ErrorBoundary';
import { TopNav, type AppTab } from './components/TopNav';
import { DashboardView } from './components/DashboardView';
import {
  INITIAL_SCANNER_STATE,
  SAMPLE_WHITEBOARD_FALLBACK_DRAFT,
  WhiteboardScannerView,
  type QueuedScanImage,
  type ScannerWorkspaceState,
} from './components/WhiteboardScannerView';
import { SrsReviewView } from './components/SrsReviewView';
import { ShadowingStudioView } from './components/ShadowingStudioView';
import { PracticeHubView } from './components/PracticeHubView';

interface BackgroundCompletionNotice {
  id: string;
  message: string;
  targetTab: AppTab;
  actionLabel: string;
  lessonId?: string;
}

function BoardLingoApp() {
  const initialGuest = useMemo(() => loadGuestState(), []);

  const [activeTab, setActiveTab] = useState<AppTab>('overview');
  const activeTabRef = useRef<AppTab>('overview');
  const [focusedLessonId, setFocusedLessonId] = useState<string | null>(null);

  const [user, setUser] = useState<User | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

  const [profile, setProfile] = useState<UserProfile>(initialGuest.profile);
  const [vocab, setVocab] = useState<VocabItem[]>(initialGuest.vocab);
  const [lessons, setLessons] = useState<StudyLesson[]>(initialGuest.lessons);

  // Lifted Scanner & Manual Bulk Import state so tab switches never cancel or lose work
  const [scannerState, setScannerState] = useState<ScannerWorkspaceState>(INITIAL_SCANNER_STATE);
  const scannerStateRef = useRef<ScannerWorkspaceState>(INITIAL_SCANNER_STATE);
  scannerStateRef.current = scannerState;

  // Lifted Shadowing AI Episode & Podcast generator state (survives tab switches)
  const [episodeGenBusy, setEpisodeGenBusy] = useState(false);
  const [episodeGenProgress, setEpisodeGenProgress] = useState<string | null>(null);
  const [episodeGenError, setEpisodeGenError] = useState<string | null>(null);

  // Lifted on-demand Podcast synthesis state for existing episodes
  const [audioGenLessonId, setAudioGenLessonId] = useState<string | null>(null);
  const [audioGenProgress, setAudioGenProgress] = useState<string | null>(null);
  const [audioGenError, setAudioGenError] = useState<string | null>(null);

  // Persistent offline Podcast cache metadata (backed by browser IndexedDB)
  const [cachedPodcastMeta, setCachedPodcastMeta] = useState<Record<string, StoredPodcastMeta>>({});
  const [podcastCacheVersion, setPodcastCacheVersion] = useState(0);

  // Persistent completion notification when a background AI job finishes while user is on another tab
  const [bgNotice, setBgNotice] = useState<BackgroundCompletionNotice | null>(null);

  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  // Load persisted Podcast audio index from IndexedDB once on mount
  useEffect(() => {
    let active = true;
    void listCachedPodcastLessonIds().then((meta) => {
      if (active) {
        setCachedPodcastMeta(meta);
      }
    });
    return () => {
      active = false;
    };
  }, []);

  // Persist guest mode changes automatically
  useEffect(() => {
    if (!user) {
      saveGuestState(profile, vocab, lessons);
    }
  }, [user, profile, vocab, lessons]);

  // Listen to Firebase Auth state & load user's cloud workspace when authenticated
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (nextUser) => {
      setUser(nextUser);
      if (!nextUser) {
        const guest = loadGuestState();
        setProfile(guest.profile);
        setVocab(guest.vocab);
        setLessons(guest.lessons);
        return;
      }

      setAuthBusy(true);
      setSyncNotice(null);
      try {
        const cloud = await loadCloudWorkspace(
          nextUser.uid,
          nextUser.displayName || nextUser.email?.split('@')[0] || 'Học viên',
        );

        if (cloud.vocab.length === 0 && cloud.lessons.length === 0) {
          const starterVocab = createSeedVocab(nextUser.uid);
          const starterLessons = createSeedLessons(nextUser.uid);
          await saveVocabItemsToCloud(nextUser.uid, starterVocab);
          for (const l of starterLessons) {
            await saveLessonToCloud(nextUser.uid, l);
          }
          setProfile(cloud.profile);
          setVocab(starterVocab);
          setLessons(starterLessons);
        } else {
          setProfile(cloud.profile);
          setVocab(cloud.vocab);
          setLessons(cloud.lessons);
        }
      } catch (err) {
        setSyncNotice(
          err instanceof Error
            ? 'Không thể đồng bộ Cloud lúc này, dữ liệu cục bộ vẫn được giữ nguyên.'
            : 'Lỗi đồng bộ dữ liệu.',
        );
      } finally {
        setAuthBusy(false);
      }
    });

    return unsubscribe;
  }, []);

  const dueCount = useMemo(() => getDueVocab(vocab, Date.now()).length, [vocab]);

  async function handleSignIn() {
    setAuthBusy(true);
    setSyncNotice(null);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (!msg.includes('popup-closed-by-user')) {
        setSyncNotice('Không thể mở cửa sổ đăng nhập Google. Bạn vẫn có thể học bình thường ở chế độ cục bộ.');
      }
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleSignOut() {
    setAuthBusy(true);
    try {
      await signOut(auth);
    } finally {
      setAuthBusy(false);
    }
  }

  function recordStudyProgress() {
    const today = getTodayDateKey();
    setProfile((prev) => {
      const isNewDay = prev.lastStudyDate !== today;
      const updated: UserProfile = {
        ...prev,
        streakDays: isNewDay ? prev.streakDays + 1 : Math.max(1, prev.streakDays),
        totalReviews: prev.totalReviews + 1,
        lastStudyDate: today,
      };
      if (user) {
        void updateProfileStatsInCloud(user.uid, {
          streakDays: updated.streakDays,
          totalReviews: updated.totalReviews,
          lastStudyDate: updated.lastStudyDate,
        }).catch(() => {});
      }
      return updated;
    });
  }

  function handleRateVocab(vocabId: string, rating: SrsRating) {
    const nowMs = Date.now();
    setVocab((prev) =>
      prev.map((item) => {
        if (item.id !== vocabId) return item;
        const schedule = calculateNextReview(item, rating, nowMs);
        if (user) {
          void updateVocabSrsInCloud(user.uid, vocabId, schedule).catch(() => {});
        }
        return {
          ...item,
          ...schedule,
          updatedAtMs: nowMs,
        };
      }),
    );
    recordStudyProgress();
  }

  function handleBoostVocabMastery(vocabId: string) {
    handleRateVocab(vocabId, 'good');
  }

  async function handleAddManualWord(draft: {
    term: string;
    ipa: string;
    partOfSpeech: string;
    meaningVi: string;
    exampleEn: string;
    exampleVi: string;
  }) {
    const nowMs = Date.now();
    const uid = user?.uid || 'guest';
    const newItem: VocabItem = {
      id: `vocab-${nowMs}-${Math.random().toString(36).slice(2, 6)}`,
      userId: uid,
      lessonId: 'lesson-manual',
      term: draft.term,
      ipa: draft.ipa,
      partOfSpeech: draft.partOfSpeech,
      meaningVi: draft.meaningVi,
      exampleEn: draft.exampleEn,
      exampleVi: draft.exampleVi,
      collocations: [],
      pronunciationTip: 'Chú ý trọng âm và bật rõ âm cuối khi luyện nói.',
      srsLevel: 1,
      easeFactor: 2.5,
      intervalMinutes: 10,
      nextReviewAt: nowMs - 1000,
      reviewCount: 0,
      source: 'manual',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };

    setVocab((prev) => [newItem, ...prev]);
    if (user) {
      await saveVocabItemsToCloud(user.uid, [newItem]);
    }
  }

  function handleDeleteVocab(id: string) {
    setVocab((prev) => prev.filter((item) => item.id !== id));
    if (user) {
      void deleteVocabInCloud(user.uid, id).catch(() => {});
    }
  }

  async function handleUpdateVocab(
    id: string,
    updated: Pick<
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
    const prevVocab = vocab;
    const nowMs = Date.now();
    setSyncNotice(null);
    setVocab((prev) =>
      prev.map((item) =>
        item.id === id
          ? {
              ...item,
              ...updated,
              updatedAtMs: nowMs,
            }
          : item,
      ),
    );
    if (user) {
      try {
        await updateVocabDetailsInCloud(user.uid, id, updated);
      } catch (err) {
        setVocab(prevVocab);
        setSyncNotice('Không thể lưu chỉnh sửa từ vựng lên Cloud lúc này.');
        throw err;
      }
    }
  }

  async function handleSaveExtractedLesson(payload: {
    draft: ScannedWhiteboardDraft;
    selectedIndices: number[];
    source: 'whiteboard' | 'manual';
    generatedDialogue?: {
      title: string;
      dialogueLines: StudyLesson['dialogueLines'];
    };
  }): Promise<string> {
    const nowMs = Date.now();
    const uid = user?.uid || 'guest';
    const lessonId = `lesson-${payload.source === 'manual' ? 'manual' : 'wb'}-${nowMs}`;

    const pickedItems = payload.selectedIndices
      .map((i) => payload.draft.vocabulary[i])
      .filter(Boolean);

    const existingTermsLower = new Set(vocab.map((v) => v.term.toLowerCase()));
    const newVocabItems: VocabItem[] = pickedItems
      .filter((item) => !existingTermsLower.has(item.term.toLowerCase()))
      .map((item, idx) => ({
        id: `vocab-${nowMs}-${idx}`,
        userId: uid,
        lessonId,
        term: item.term,
        ipa: item.ipa,
        partOfSpeech: item.partOfSpeech,
        meaningVi: item.meaningVi,
        exampleEn: item.exampleEn,
        exampleVi: item.exampleVi,
        collocations: item.collocations.slice(0, 6),
        pronunciationTip: item.pronunciationTip,
        srsLevel: 1,
        easeFactor: 2.5,
        intervalMinutes: 10,
        nextReviewAt: nowMs - 1000,
        reviewCount: 0,
        source: payload.source,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      }));

    if (newVocabItems.length > 0) {
      setVocab((prev) => [...newVocabItems, ...prev]);
      if (user) {
        await saveVocabItemsToCloud(user.uid, newVocabItems);
      }
    }

    const fallbackLines: StudyLesson['dialogueLines'] = pickedItems.slice(0, 4).map((v, idx) => ({
      id: `wb-line-${idx + 1}`,
      speaker: idx % 2 === 0 ? 'Alex' : 'Maya',
      textEn: v.exampleEn,
      textVi: v.exampleVi,
      ipaFocus: `${v.term} ${v.ipa}`,
      startSec: idx * 5,
      endSec: (idx + 1) * 5,
    }));

    const newLesson: StudyLesson = {
      id: lessonId,
      userId: uid,
      title: payload.generatedDialogue?.title || payload.draft.lessonTitle,
      topic: payload.draft.topic,
      level: payload.draft.level,
      sceneKey: payload.draft.sceneKey,
      summaryVi: payload.draft.summaryVi,
      grammarNotes: payload.draft.grammarNotes.slice(0, 8),
      targetTerms: pickedItems.map((v) => v.term).slice(0, 30),
      dialogueLines: payload.generatedDialogue?.dialogueLines?.length
        ? payload.generatedDialogue.dialogueLines
        : fallbackLines,
      status: 'active',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };

    setLessons((prev) => [newLesson, ...prev]);
    if (user) {
      await saveLessonToCloud(user.uid, newLesson);
    }

    return lessonId;
  }

  // Background-safe Multi-Image Photo Scan Runner (processes sequentially & merges live)
  async function runPhotoScan(override?: {
    images?: QueuedScanImage[];
    noteContext?: string;
    allowSampleFallback?: boolean;
  }) {
    const current = scannerStateRef.current;
    const queue = (override?.images || current.images).filter(
      (img) => typeof img.imageBase64 === 'string' && img.imageBase64.length > 0,
    );
    const payloadContext = (override?.noteContext ?? current.noteContext).trim() || undefined;

    if (queue.length === 0) {
      setScannerState((prev) => ({
        ...prev,
        scanError: 'Hãy chọn hoặc kéo thả ít nhất một bức ảnh bảng học trước khi quét.',
      }));
      return;
    }

    const totalImages = queue.length;
    let accumulatedDraft: ScannedWhiteboardDraft | null = null;
    let completedCount = 0;
    let failedCount = 0;

    setScannerState((prev) => ({
      ...prev,
      draft: null,
      selectedIndices: [],
      scanBusy: true,
      scanBusyLabel:
        totalImages > 1
          ? `Đang quét ảnh 1/${totalImages} bằng AI...`
          : 'Đang nhận diện chữ viết bảng & tạo thẻ phát âm IPA...',
      batchProgress:
        totalImages > 1
          ? {
              completedItems: 0,
              totalItems: totalImages,
              currentBatch: 1,
              totalBatches: totalImages,
              unitLabel: 'ảnh',
            }
          : null,
      images: (override?.images || prev.images).map((img) => ({
        ...img,
        status: 'ready',
        extractedCount: undefined,
        error: undefined,
      })),
      scanError: null,
      saveNotice: null,
      savedLessonId: null,
    }));

    try {
      for (let idx = 0; idx < queue.length; idx++) {
        const target = queue[idx];
        setScannerState((prev) => ({
          ...prev,
          scanBusyLabel:
            totalImages > 1
              ? `Đang quét ảnh ${idx + 1}/${totalImages} (${completedCount}/${totalImages} ảnh xong)...`
              : 'Đang nhận diện chữ viết bảng & tạo thẻ phát âm IPA...',
          batchProgress:
            totalImages > 1
              ? {
                  completedItems: completedCount,
                  totalItems: totalImages,
                  currentBatch: idx + 1,
                  totalBatches: totalImages,
                  unitLabel: 'ảnh',
                }
              : null,
          images: prev.images.map((img) =>
            img.id === target.id ? { ...img, status: 'scanning' } : img,
          ),
        }));

        try {
          const extracted = await scanWhiteboardImage({
            imageBase64: target.imageBase64!,
            mimeType: target.mimeType || 'image/jpeg',
            noteContext: payloadContext,
          });

          accumulatedDraft = mergeEnrichedBatchDraft(accumulatedDraft, extracted);
          completedCount += 1;

          const nextDraft = accumulatedDraft;
          const nextCompleted = completedCount;
          setScannerState((prev) => ({
            ...prev,
            draft: nextDraft,
            selectedIndices: nextDraft.vocabulary.map((_, i) => i),
            batchProgress:
              totalImages > 1
                ? {
                    completedItems: nextCompleted,
                    totalItems: totalImages,
                    currentBatch: idx + 1,
                    totalBatches: totalImages,
                    unitLabel: 'ảnh',
                  }
                : null,
            images: prev.images.map((img) =>
              img.id === target.id
                ? {
                    ...img,
                    status: 'done',
                    extractedCount: extracted.vocabulary.length,
                  }
                : img,
            ),
          }));
        } catch (err) {
          failedCount += 1;
          const errMsg = err instanceof Error ? err.message : 'Không thể phân tích ảnh bảng.';
          if (override?.allowSampleFallback && totalImages === 1) {
            setScannerState((prev) => ({
              ...prev,
              draft: SAMPLE_WHITEBOARD_FALLBACK_DRAFT,
              selectedIndices: SAMPLE_WHITEBOARD_FALLBACK_DRAFT.vocabulary.map((_, i) => i),
              images: prev.images.map((img) =>
                img.id === target.id
                  ? {
                      ...img,
                      status: 'done',
                      extractedCount: SAMPLE_WHITEBOARD_FALLBACK_DRAFT.vocabulary.length,
                    }
                  : img,
              ),
              scanError: `Lưu ý: Máy chủ AI đang bận (${errMsg}), đã hiển thị bản trích xuất chuẩn của ảnh bảng mẫu để bạn trải nghiệm ngay.`,
            }));
            return;
          }

          setScannerState((prev) => ({
            ...prev,
            images: prev.images.map((img) =>
              img.id === target.id ? { ...img, status: 'error', error: errMsg } : img,
            ),
          }));
        }
      }

      if (failedCount > 0) {
        setScannerState((prev) => ({
          ...prev,
          scanError:
            failedCount === totalImages
              ? 'Không thể phân tích các ảnh đã chọn lúc này. Vui lòng thử lại hoặc chuyển sang Nhập nhanh bằng tay.'
              : `Đã quét thành công ${totalImages - failedCount}/${totalImages} ảnh và gộp tự động từ vựng (${failedCount} ảnh gặp lỗi tạm thời).`,
        }));
      }

      if (accumulatedDraft && activeTabRef.current !== 'scan') {
        setBgNotice({
          id: `scan-${Date.now()}`,
          message: `AI đã quét xong ${totalImages - failedCount}/${totalImages} ảnh bảng (${accumulatedDraft.vocabulary.length} từ vựng sẵn sàng lưu).`,
          targetTab: 'scan',
          actionLabel: 'Xem kết quả quét',
        });
      }
    } finally {
      setScannerState((prev) => ({
        ...prev,
        scanBusy: false,
        batchProgress: null,
      }));
    }
  }

  // Background-safe Manual Bulk Import with Progressive Mini-Batch AI Enrichment
  async function runManualEnrich() {
    const current = scannerStateRef.current;
    const entries = parseManualVocabInput(current.manualText);
    if (entries.length === 0) {
      setScannerState((prev) => ({
        ...prev,
        scanError: 'Hãy nhập ít nhất 1 từ hoặc cụm từ tiếng Anh (mỗi dòng 1 mục).',
      }));
      return;
    }

    const batches = chunkManualEntries(entries, 5);
    const topicContext = current.noteContext.trim() || undefined;
    let accumulatedDraft: ScannedWhiteboardDraft | null = null;
    let completedItems = 0;
    let fallbackBatches = 0;

    setScannerState((prev) => ({
      ...prev,
      draft: null,
      selectedIndices: [],
      scanBusy: true,
      scanBusyLabel:
        batches.length > 1
          ? `AI đang bổ sung IPA, nghĩa & ví dụ theo ${batches.length} đợt ngắn (${entries.length} từ)...`
          : `AI đang tra phiên âm IPA, nghĩa & ví dụ cho ${entries.length} cụm từ...`,
      batchProgress: {
        completedItems: 0,
        totalItems: entries.length,
        currentBatch: 1,
        totalBatches: batches.length,
      },
      scanError: null,
      saveNotice: null,
      savedLessonId: null,
    }));

    try {
      for (let idx = 0; idx < batches.length; idx++) {
        const batch = batches[idx];
        setScannerState((prev) => ({
          ...prev,
          scanBusyLabel:
            batches.length > 1
              ? `Đang xử lý đợt ${idx + 1}/${batches.length} (${completedItems}/${entries.length} từ)...`
              : `AI đang tra phiên âm IPA, nghĩa & ví dụ cho ${entries.length} cụm từ...`,
          batchProgress: {
            completedItems,
            totalItems: entries.length,
            currentBatch: idx + 1,
            totalBatches: batches.length,
          },
        }));

        let batchDraft: ScannedWhiteboardDraft;
        try {
          batchDraft = await enrichManualVocab({
            entries: batch,
            topicContext,
          });
        } catch {
          fallbackBatches += 1;
          batchDraft = buildInstantDraftFromManualEntries(batch, topicContext);
        }

        accumulatedDraft = mergeEnrichedBatchDraft(accumulatedDraft, batchDraft);
        completedItems = Math.min(entries.length, completedItems + batch.length);

        const nextDraft = accumulatedDraft;
        const nextCompleted = completedItems;
        setScannerState((prev) => ({
          ...prev,
          draft: nextDraft,
          selectedIndices: nextDraft.vocabulary.map((_, i) => i),
          batchProgress: {
            completedItems: nextCompleted,
            totalItems: entries.length,
            currentBatch: idx + 1,
            totalBatches: batches.length,
          },
        }));
      }

      if (fallbackBatches > 0) {
        setScannerState((prev) => ({
          ...prev,
          scanError:
            fallbackBatches === batches.length
              ? 'Máy chủ AI tạm thời bận. Đã chuyển nhanh toàn bộ danh sách sang bảng bên phải để bạn chỉnh và lưu ngay.'
              : `Đã hoàn tất ${entries.length} từ (${fallbackBatches}/${batches.length} đợt chuyển sang bản nhập nhanh do máy chủ tạm bận — bạn có thể sửa nhẹ rồi lưu ngay).`,
        }));
      }

      if (accumulatedDraft && activeTabRef.current !== 'scan') {
        setBgNotice({
          id: `enrich-${Date.now()}`,
          message: `AI đã hoàn thiện IPA & ví dụ cho ${accumulatedDraft.vocabulary.length} từ bạn nhập.`,
          targetTab: 'scan',
          actionLabel: 'Xem danh sách từ',
        });
      }
    } finally {
      setScannerState((prev) => ({
        ...prev,
        scanBusy: false,
        batchProgress: null,
      }));
    }
  }

  // Zero-latency Local Manual Import (no AI call required)
  function runManualInstantImport() {
    const current = scannerStateRef.current;
    const entries = parseManualVocabInput(current.manualText);
    if (entries.length === 0) {
      setScannerState((prev) => ({
        ...prev,
        scanError: 'Hãy nhập ít nhất 1 từ hoặc cụm từ tiếng Anh (mỗi dòng 1 mục).',
      }));
      return;
    }
    const instant = buildInstantDraftFromManualEntries(entries, current.noteContext);
    setScannerState((prev) => ({
      ...prev,
      draft: instant,
      selectedIndices: instant.vocabulary.map((_, idx) => idx),
      scanError: null,
      saveNotice: null,
      savedLessonId: null,
    }));
  }

  // Background-safe Save + Optional AI Shadowing Dialogue Generation
  async function runSaveScannerDraft() {
    const current = scannerStateRef.current;
    if (!current.draft || current.selectedIndices.length === 0) {
      setScannerState((prev) => ({
        ...prev,
        scanError: 'Hãy chọn ít nhất 1 từ vựng để lưu vào kho ôn tập.',
      }));
      return;
    }

    const draftSnapshot = current.draft;
    const indicesSnapshot = [...current.selectedIndices];
    const generateDialogue = current.alsoGenerateDialogue;
    const source: 'whiteboard' | 'manual' =
      current.inputMode === 'manual' ? 'manual' : 'whiteboard';

    setScannerState((prev) => ({
      ...prev,
      savingBusy: true,
      scanError: null,
      saveNotice: null,
      savedLessonId: null,
    }));

    try {
      let generatedDialogue:
        | {
            title: string;
            dialogueLines: StudyLesson['dialogueLines'];
          }
        | undefined;

      if (generateDialogue) {
        const picked = indicesSnapshot
          .map((i) => draftSnapshot.vocabulary[i])
          .filter(Boolean)
          .map((v) => ({ term: v.term, meaningVi: v.meaningVi }));
        try {
          const gen = await generateAiLesson({
            vocabTerms: picked,
            topic: draftSnapshot.topic,
            level: draftSnapshot.level,
            sceneKey: draftSnapshot.sceneKey,
          });
          generatedDialogue = {
            title: gen.title,
            dialogueLines: gen.dialogueLines,
          };
        } catch {
          // If dialogue generation fails, still save the vocabulary cleanly
        }
      }

      const newLessonId = await handleSaveExtractedLesson({
        draft: draftSnapshot,
        selectedIndices: indicesSnapshot,
        source,
        generatedDialogue,
      });

      const noticeMsg = `Đã lưu ${indicesSnapshot.length} từ vựng vào Kho ôn tập SRS${
        generatedDialogue ? ' và tạo bài hội thoại Shadowing mới' : ''
      }.`;

      setScannerState((prev) => ({
        ...prev,
        saveNotice: noticeMsg,
        savedLessonId: newLessonId,
      }));

      if (activeTabRef.current !== 'scan') {
        setBgNotice({
          id: `saved-${Date.now()}`,
          message: noticeMsg,
          targetTab: generatedDialogue ? 'shadowing' : 'srs',
          actionLabel: generatedDialogue ? 'Mở bài Shadowing mới' : 'Vào ôn tập SRS',
          lessonId: generatedDialogue ? newLessonId : undefined,
        });
      }
    } catch (err) {
      setScannerState((prev) => ({
        ...prev,
        scanError: err instanceof Error ? err.message : 'Không thể lưu dữ liệu bài học.',
      }));
    } finally {
      setScannerState((prev) => ({ ...prev, savingBusy: false }));
    }
  }

  // Background-safe Server-Owned Podcast Generator (AI writes script & voices directly on server -> saved to IndexedDB)
  async function handleGenerateShadowingEpisode(params: {
    topic?: string;
    level: CefrLevel;
    sceneKey?: SceneKey;
    durationPreset: PodcastDurationPreset;
    synthesizeAudio: boolean;
    selectedVocab?: Array<{ term: string; meaningVi?: string }>;
  }): Promise<StudyLesson | null> {
    if (vocab.length === 0) {
      setEpisodeGenError('Kho từ vựng đang trống. Hãy quét ảnh bảng hoặc thêm từ trước.');
      return null;
    }

    const presetCfg = resolvePodcastPreset(params.durationPreset);
    const chosenTerms =
      params.selectedVocab && params.selectedVocab.length > 0
        ? params.selectedVocab.slice(0, presetCfg.maxVocabCount)
        : selectPodcastVocabBySrsPriority(vocab, presetCfg.targetVocabCount).selected.map((v) => ({
            term: v.term,
            meaningVi: v.meaningVi,
          }));

    const trimmedTopic = params.topic?.trim() || undefined;

    setEpisodeGenBusy(true);
    setEpisodeGenProgress(
      trimmedTopic
        ? `AI trên máy chủ đang lên kịch bản Podcast ${presetCfg.approxMinutesLabel} (${chosenTerms.length} từ SRS)...`
        : `AI trên máy chủ đang tự nghĩ tình huống vui & nối ${chosenTerms.length} từ SRS...`,
    );
    setEpisodeGenError(null);
    try {
      const result = await createPodcastOnServer(
        {
          vocabTerms: chosenTerms,
          topic: trimmedTopic,
          level: params.level,
          sceneKey: params.sceneKey,
          durationPreset: params.durationPreset,
          synthesizeAudio: params.synthesizeAudio,
        },
        (progress) => {
          setEpisodeGenProgress(progress.message);
        },
      );

      const created = result.lesson;
      const uid = user?.uid || 'guest';
      const nowMs = Date.now();
      const newLesson: StudyLesson = {
        id: `lesson-ai-${nowMs}`,
        userId: uid,
        title: created.title,
        topic: created.topic,
        level: created.level,
        sceneKey: created.sceneKey,
        summaryVi: created.summaryVi,
        grammarNotes: created.grammarNotes,
        targetTerms: created.targetTerms,
        dialogueLines: created.dialogueLines,
        status: 'active',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };

      setLessons((prev) => [newLesson, ...prev]);
      setFocusedLessonId(newLesson.id);
      if (user) {
        await saveLessonToCloud(user.uid, newLesson);
      }

      let audioSaved = false;
      if (result.audio?.audioUrl) {
        try {
          setEpisodeGenProgress('Đang lưu file Podcast vào bộ nhớ máy để nghe lại sau khi F5...');
          const blob = await fetchPodcastAudioBlob(result.audio.audioUrl);
          await savePodcastAudioToDb({
            lessonId: newLesson.id,
            blob,
            mimeType: result.audio.mimeType || 'audio/wav',
            durationSec: result.audio.durationSec,
            sizeBytes: blob.size || result.audio.sizeBytes,
            durationPreset: params.durationPreset,
            lineRanges: result.audio.lineRanges,
            createdAtMs: nowMs,
          });
          setCachedPodcastMeta((prev) => ({
            ...prev,
            [newLesson.id]: {
              lessonId: newLesson.id,
              durationSec: result.audio!.durationSec,
              sizeBytes: blob.size || result.audio!.sizeBytes,
              durationPreset: params.durationPreset,
              createdAtMs: nowMs,
            },
          }));
          setPodcastCacheVersion((v) => v + 1);
          audioSaved = true;
        } catch {
          // Script is still saved cleanly; user can synthesize audio later
        }
      }

      if (activeTabRef.current !== 'shadowing') {
        setBgNotice({
          id: `ep-${nowMs}`,
          message: audioSaved
            ? `Đã tạo xong tập Podcast & lưu âm thanh vào máy: "${newLesson.title}".`
            : `Đã tạo xong tập Shadowing mới: "${newLesson.title}".`,
          targetTab: 'shadowing',
          actionLabel: 'Mở nghe ngay',
          lessonId: newLesson.id,
        });
      }
      return newLesson;
    } catch (err) {
      setEpisodeGenError(
        err instanceof Error ? err.message : 'Không thể tạo bài luyện nghe mới.',
      );
      return null;
    } finally {
      setEpisodeGenBusy(false);
      setEpisodeGenProgress(null);
    }
  }

  // Background-safe Chunked Podcast Audio Synthesis for any existing episode (persists in IndexedDB)
  async function handleSynthesizeExistingPodcast(lesson: StudyLesson) {
    if (!lesson || lesson.dialogueLines.length === 0) return;
    setAudioGenLessonId(lesson.id);
    setAudioGenProgress('AI trên máy chủ đang bắt đầu thu âm 2 giọng Podcast...');
    setAudioGenError(null);

    try {
      const audio = await synthesizePodcastAudioJob(
        {
          lines: lesson.dialogueLines.map((l) => ({
            speaker: l.speaker,
            textEn: l.textEn,
          })),
        },
        (progress) => {
          setAudioGenProgress(progress.message);
        },
      );

      setAudioGenProgress('Đang lưu file Podcast vào bộ nhớ máy để nghe lại lâu dài...');
      const blob = await fetchPodcastAudioBlob(audio.audioUrl);
      const nowMs = Date.now();
      await savePodcastAudioToDb({
        lessonId: lesson.id,
        blob,
        mimeType: audio.mimeType || 'audio/wav',
        durationSec: audio.durationSec,
        sizeBytes: blob.size || audio.sizeBytes,
        lineRanges: audio.lineRanges,
        createdAtMs: nowMs,
      });

      setCachedPodcastMeta((prev) => ({
        ...prev,
        [lesson.id]: {
          lessonId: lesson.id,
          durationSec: audio.durationSec,
          sizeBytes: blob.size || audio.sizeBytes,
          createdAtMs: nowMs,
        },
      }));
      setPodcastCacheVersion((v) => v + 1);

      if (activeTabRef.current !== 'shadowing') {
        setBgNotice({
          id: `pod-${nowMs}`,
          message: `Đã thu xong & lưu Podcast 2 giọng cho bài "${lesson.title}".`,
          targetTab: 'shadowing',
          actionLabel: 'Mở nghe Podcast',
          lessonId: lesson.id,
        });
      }
    } catch (err) {
      setAudioGenError(
        err instanceof Error ? err.message : 'Không thể tạo bản audio Podcast 2 giọng.',
      );
    } finally {
      setAudioGenLessonId(null);
      setAudioGenProgress(null);
    }
  }

  async function handleDeleteCachedPodcast(lessonId: string) {
    await deletePodcastAudioFromDb(lessonId);
    setCachedPodcastMeta((prev) => {
      const next = { ...prev };
      delete next[lessonId];
      return next;
    });
    setPodcastCacheVersion((v) => v + 1);
  }

  async function handleDeleteLesson(lessonId: string): Promise<void> {
    stopActiveAudio();
    const prevLessons = lessons;
    setSyncNotice(null);
    setLessons((prev) => prev.filter((item) => item.id !== lessonId));
    if (focusedLessonId === lessonId) {
      setFocusedLessonId(null);
    }
    if (audioGenLessonId === lessonId) {
      setAudioGenLessonId(null);
      setAudioGenProgress(null);
      setAudioGenError(null);
    }
    try {
      if (user) {
        await deleteLessonInCloud(user.uid, lessonId);
      }
      await handleDeleteCachedPodcast(lessonId);
    } catch {
      setLessons(prevLessons);
      setSyncNotice('Không thể xóa bài shadowing trên Cloud lúc này. Vui lòng thử lại.');
    }
  }

  async function handleSaveShadowWordToVault(word: {
    term: string;
    ipa: string;
    partOfSpeech: string;
    meaningVi: string;
    exampleEn: string;
    exampleVi: string;
    collocations: string[];
    pronunciationTip: string;
    lessonId: string;
  }) {
    if (vocab.some((v) => v.term.toLowerCase() === word.term.toLowerCase())) {
      return;
    }
    const nowMs = Date.now();
    const uid = user?.uid || 'guest';
    const item: VocabItem = {
      id: `vocab-sh-${nowMs}`,
      userId: uid,
      lessonId: word.lessonId,
      term: word.term,
      ipa: word.ipa,
      partOfSpeech: word.partOfSpeech,
      meaningVi: word.meaningVi,
      exampleEn: word.exampleEn,
      exampleVi: word.exampleVi,
      collocations: word.collocations.slice(0, 6),
      pronunciationTip: word.pronunciationTip,
      srsLevel: 1,
      easeFactor: 2.5,
      intervalMinutes: 10,
      nextReviewAt: nowMs - 1000,
      reviewCount: 0,
      source: 'shadowing',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    setVocab((prev) => [item, ...prev]);
    if (user) {
      await saveVocabItemsToCloud(user.uid, [item]);
    }
  }

  function handleOpenLessonInShadowing(lessonId: string) {
    setFocusedLessonId(lessonId);
    setActiveTab('shadowing');
  }

  const showScanRunningBanner =
    (scannerState.scanBusy || scannerState.savingBusy) && activeTab !== 'scan';
  const showEpisodeRunningBanner =
    (episodeGenBusy || Boolean(audioGenLessonId)) && activeTab !== 'shadowing';

  return (
    <div className="min-h-screen bg-[#F6F7F9] text-slate-900 flex flex-col">
      <TopNav
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        dueCount={dueCount}
        userEmail={user?.email || null}
        userName={user?.displayName || null}
        authBusy={authBusy}
        onSignIn={handleSignIn}
        onSignOut={handleSignOut}
      />

      {syncNotice && (
        <div className="max-w-[1200px] w-full mx-auto px-4 sm:px-6 pt-4">
          <div className="px-4 py-2.5 text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-lg">
            {syncNotice}
          </div>
        </div>
      )}

      {/* Persistent Background AI Activity / Completion Banner */}
      {(showScanRunningBanner || showEpisodeRunningBanner || bgNotice) && (
        <div className="max-w-[1200px] w-full mx-auto px-4 sm:px-6 pt-4 space-y-2">
          {showScanRunningBanner && (
            <div
              role="status"
              className="px-4 py-2.5 text-xs bg-white border border-sky-200 rounded-lg flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex items-center gap-2 text-slate-800">
                <Loader2 className="w-4 h-4 text-sky-600 animate-spin shrink-0" />
                <span>
                  {scannerState.savingBusy
                    ? 'AI đang lưu từ vựng & tạo bài hội thoại chạy ngầm — bạn cứ học tiếp bình thường.'
                    : scannerState.batchProgress
                      ? scannerState.batchProgress.unitLabel === 'ảnh'
                        ? `AI đang quét nhiều ảnh chạy ngầm (Ảnh ${scannerState.batchProgress.currentBatch}/${scannerState.batchProgress.totalBatches} · ${scannerState.batchProgress.completedItems}/${scannerState.batchProgress.totalItems} ảnh xong)`
                        : `AI đang bổ sung từ vựng chạy ngầm (Đợt ${scannerState.batchProgress.currentBatch}/${scannerState.batchProgress.totalBatches} · ${scannerState.batchProgress.completedItems}/${scannerState.batchProgress.totalItems} từ)`
                      : `${scannerState.scanBusyLabel} (chạy ngầm, không mất dữ liệu khi chuyển tab)`}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('scan')}
                className="font-semibold text-sky-700 hover:underline whitespace-nowrap"
              >
                Về trang Quét bảng
              </button>
            </div>
          )}

          {showEpisodeRunningBanner && (
            <div
              role="status"
              className="px-4 py-2.5 text-xs bg-white border border-sky-200 rounded-lg flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex items-center gap-2 text-slate-800">
                <Loader2 className="w-4 h-4 text-sky-600 animate-spin shrink-0" />
                <span>
                  {episodeGenProgress ||
                    audioGenProgress ||
                    'AI trên máy chủ đang xử lý Podcast 2 giọng chạy ngầm — xong sẽ tự lưu vào máy.'}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('shadowing')}
                className="font-semibold text-sky-700 hover:underline whitespace-nowrap"
              >
                Về phòng Shadowing
              </button>
            </div>
          )}

          {bgNotice && (
            <div
              role="status"
              className="px-4 py-2.5 text-xs bg-emerald-50 border border-emerald-200 text-emerald-950 rounded-lg flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex items-center gap-2">
                <Check className="w-4 h-4 text-emerald-700 shrink-0" />
                <span className="font-medium">{bgNotice.message}</span>
              </div>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    if (bgNotice.lessonId) {
                      setFocusedLessonId(bgNotice.lessonId);
                    }
                    setActiveTab(bgNotice.targetTab);
                    setBgNotice(null);
                  }}
                  className="font-semibold text-sky-800 hover:underline whitespace-nowrap"
                >
                  {bgNotice.actionLabel}
                </button>
                <button
                  type="button"
                  aria-label="Đóng thông báo"
                  onClick={() => setBgNotice(null)}
                  className="text-emerald-700 hover:text-emerald-950 p-0.5"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <main className="flex-1 max-w-[1200px] w-full mx-auto px-4 sm:px-6 py-8">
        {activeTab === 'overview' && (
          <DashboardView
            profile={profile}
            vocab={vocab}
            lessons={lessons}
            onNavigate={setActiveTab}
            onAddManualWord={handleAddManualWord}
            onUpdateVocab={handleUpdateVocab}
            onDeleteVocab={handleDeleteVocab}
            onOpenLessonInShadowing={handleOpenLessonInShadowing}
          />
        )}

        {activeTab === 'scan' && (
          <WhiteboardScannerView
            state={scannerState}
            onUpdateState={setScannerState}
            onRunPhotoScan={runPhotoScan}
            onRunManualEnrich={runManualEnrich}
            onRunManualInstantImport={runManualInstantImport}
            onSaveAll={runSaveScannerDraft}
            onOpenLessonInShadowing={handleOpenLessonInShadowing}
          />
        )}

        {activeTab === 'srs' && (
          <SrsReviewView
            vocab={vocab}
            onRateVocab={handleRateVocab}
            onUpdateVocab={handleUpdateVocab}
            onDeleteVocab={handleDeleteVocab}
            onGoToPractice={() => setActiveTab('practice')}
          />
        )}

        {activeTab === 'shadowing' && (
          <ShadowingStudioView
            lessons={lessons}
            vocab={vocab}
            initialLessonId={focusedLessonId}
            episodeGenBusy={episodeGenBusy}
            episodeGenProgress={episodeGenProgress}
            episodeGenError={episodeGenError}
            audioGenLessonId={audioGenLessonId}
            audioGenProgress={audioGenProgress}
            audioGenError={audioGenError}
            cachedPodcastMeta={cachedPodcastMeta}
            podcastCacheVersion={podcastCacheVersion}
            onGenerateEpisode={handleGenerateShadowingEpisode}
            onSynthesizePodcast={handleSynthesizeExistingPodcast}
            onDeleteCachedPodcast={handleDeleteCachedPodcast}
            onDeleteLesson={handleDeleteLesson}
            onClearEpisodeGenError={() => setEpisodeGenError(null)}
            onSaveWordToVault={handleSaveShadowWordToVault}
          />
        )}

        {activeTab === 'practice' && (
          <PracticeHubView
            vocab={vocab}
            lessons={lessons}
            onBoostVocabMastery={handleBoostVocabMastery}
            onOpenLessonInShadowing={handleOpenLessonInShadowing}
          />
        )}
      </main>

      <footer className="hidden md:block border-t border-slate-200 bg-white py-5">
        <div className="max-w-[1200px] mx-auto px-6 flex items-center justify-between text-xs text-slate-500">
          <span>BoardLingo · Học tiếng Anh từ bảng lớp, SRS Thời điểm vàng & Shadowing AI</span>
          <span>
            {user
              ? 'Đang đồng bộ tự động qua Firebase Cloud'
              : 'Đang lưu cục bộ trên trình duyệt · Đăng nhập Google để đồng bộ đa thiết bị'}
          </span>
        </div>
      </footer>
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <BoardLingoApp />
    </ErrorBoundary>
  );
}
