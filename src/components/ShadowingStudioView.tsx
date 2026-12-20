import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookmarkPlus,
  Check,
  Download,
  HardDrive,
  Loader2,
  Mic,
  Pause,
  Play,
  RefreshCw,
  Repeat,
  SkipBack,
  SkipForward,
  Sparkles,
  Square,
  Subtitles,
  Trash2,
  Volume2,
} from 'lucide-react';
import type {
  CefrLevel,
  DialogueLine,
  SceneKey,
  ShadowScoreReport,
  StudyLesson,
  VocabItem,
} from '../types/learning';
import { SCENE_IMAGES } from '../data/seedData';
import {
  lookupWordFreeDictionary,
  lookupWordWithAi,
  scoreShadowingAttempt,
} from '../lib/aiApi';
import {
  countCachedShadowingLines,
  ensureShadowingBatchCached,
  getAiTtsCooldownRemainingSec,
  hydrateShadowingLinesFromPodcastBlob,
  isTtsLineCached,
  playDictionaryAudio,
  playEnglishSpeech,
  stopActiveAudio,
  subscribeAiTtsCooldown,
  subscribeTtsCacheUpdates,
} from '../lib/audioPlayer';
import {
  loadDictEntryFromDb,
  saveDictEntryToDb,
} from '../lib/dictionaryCacheStore';
import {
  loadPodcastAudioFromDb,
  type StoredPodcastAudio,
  type StoredPodcastMeta,
} from '../lib/podcastAudioStore';
import {
  PODCAST_PRESETS,
  type PodcastDurationPreset,
} from '../utils/wavConcat';
import { scoreShadowAttempt } from '../utils/shadowScoring';
import { selectPodcastVocabBySrsPriority } from '../utils/srsEngine';
import { AccentToggle, usePreferredAccent } from './AccentToggle';

interface ShadowingStudioViewProps {
  lessons: StudyLesson[];
  vocab: VocabItem[];
  initialLessonId?: string | null;
  episodeGenBusy: boolean;
  episodeGenProgress: string | null;
  episodeGenError: string | null;
  audioGenLessonId: string | null;
  audioGenProgress: string | null;
  audioGenError: string | null;
  cachedPodcastMeta: Record<string, StoredPodcastMeta>;
  podcastCacheVersion: number;
  onGenerateEpisode: (params: {
    topic?: string;
    level: CefrLevel;
    sceneKey?: SceneKey;
    durationPreset: PodcastDurationPreset;
    synthesizeAudio: boolean;
    selectedVocab?: Array<{ term: string; meaningVi?: string }>;
  }) => Promise<StudyLesson | null>;
  onSynthesizePodcast: (lesson: StudyLesson) => Promise<void>;
  onDeleteCachedPodcast: (lessonId: string) => Promise<void>;
  onClearEpisodeGenError: () => void;
  onSaveWordToVault: (word: {
    term: string;
    ipa: string;
    partOfSpeech: string;
    meaningVi: string;
    exampleEn: string;
    exampleVi: string;
    collocations: string[];
    pronunciationTip: string;
    lessonId: string;
  }) => Promise<void>;
}

const SPEED_OPTIONS = [0.75, 0.9, 1.0, 1.15];
const DURATION_OPTIONS: PodcastDurationPreset[] = ['1m', '3m', '5m'];

function formatSecClock(totalSec: number): string {
  const safe = Math.max(0, Math.round(totalSec));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export const ShadowingStudioView: React.FC<ShadowingStudioViewProps> = ({
  lessons,
  vocab,
  initialLessonId,
  episodeGenBusy,
  episodeGenProgress,
  episodeGenError,
  audioGenLessonId,
  audioGenProgress,
  audioGenError,
  cachedPodcastMeta,
  podcastCacheVersion,
  onGenerateEpisode,
  onSynthesizePodcast,
  onDeleteCachedPodcast,
  onClearEpisodeGenError,
  onSaveWordToVault,
}) => {
  const [selectedLessonId, setSelectedLessonId] = useState<string>(
    initialLessonId || lessons[0]?.id || '',
  );
  const [accent] = usePreferredAccent();
  const [activeLineIdx, setActiveLineIdx] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [lineBuffering, setLineBuffering] = useState(false);
  const [batchLoading, setBatchLoading] = useState(false);
  const [aiCooldownSec, setAiCooldownSec] = useState<number>(() =>
    getAiTtsCooldownRemainingSec(),
  );
  const [cachedLineCount, setCachedLineCount] = useState(0);
  const [lookupAiLoading, setLookupAiLoading] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1.0);
  const [showViSub, setShowViSub] = useState(true);
  const [autoPauseShadow, setAutoPauseShadow] = useState(true);
  const [loopCurrentLine, setLoopCurrentLine] = useState(false);
  const [shadowCountdown, setShadowCountdown] = useState<number | null>(null);

  // Persisted offline multi-speaker Podcast audio (loaded automatically from IndexedDB)
  const [persistedAudioUrl, setPersistedAudioUrl] = useState<string | null>(null);
  const [persistedAudioMeta, setPersistedAudioMeta] = useState<StoredPodcastMeta | null>(null);
  const [persistedPodcastRecord, setPersistedPodcastRecord] =
    useState<StoredPodcastAudio | null>(null);
  const persistedPodcastRef = useRef<StoredPodcastAudio | null>(null);
  persistedPodcastRef.current = persistedPodcastRecord;
  const lastHydratedPodcastKeyRef = useRef<string | null>(null);
  const fullAudioRef = useRef<HTMLAudioElement | null>(null);

  // Tap-to-lookup word (Shadow-to-Deck — AI-free free dictionary default + optional AI context)
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupAiUpgradeBusy, setLookupAiUpgradeBusy] = useState(false);
  const [lookupAiUpgradeError, setLookupAiUpgradeError] = useState<string | null>(null);
  const [lookupWord, setLookupWord] = useState<string | null>(null);
  const [lookupResult, setLookupResult] = useState<{
    term: string;
    ipa: string;
    partOfSpeech: string;
    meaningVi: string;
    definitionEn?: string;
    exampleEn: string;
    exampleVi: string;
    collocations: string[];
    pronunciationTip: string;
    audioUrl?: string;
    source?: 'vault' | 'dictionary' | 'ai';
    alreadyInVault?: boolean;
  } | null>(null);
  const [lookupSaved, setLookupSaved] = useState(false);
  const lookupReqIdRef = useRef(0);

  // Recording & Shadowing pronunciation scoring
  const [isRecording, setIsRecording] = useState(false);
  const [scoringBusy, setScoringBusy] = useState(false);
  const [manualSpokenInput, setManualSpokenInput] = useState('');
  const [shadowReport, setShadowReport] = useState<ShadowScoreReport | null>(null);
  const [shadowError, setShadowError] = useState<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);

  // Generate new AI episode modal/drawer state
  const [showGenerator, setShowGenerator] = useState(false);
  const [scenarioMode, setScenarioMode] = useState<'auto' | 'custom'>('auto');
  const [genTopic, setGenTopic] = useState('');
  const [genLevel, setGenLevel] = useState<CefrLevel>('B1');
  const [genScene, setGenScene] = useState<SceneKey>('office');
  const [genDuration, setGenDuration] = useState<PodcastDurationPreset>('1m');
  const [genWithAudio, setGenWithAudio] = useState(true);
  const [srsRollSeed, setSrsRollSeed] = useState(0);

  const playSessionRef = useRef(0);

  // Pick SRS-priority vocabulary matched to the chosen podcast duration (6 / 10 / 15 words)
  const srsPodcastPick = useMemo(() => {
    void srsRollSeed;
    const presetCfg = PODCAST_PRESETS[genDuration];
    return selectPodcastVocabBySrsPriority(vocab, presetCfg.targetVocabCount, Date.now());
  }, [vocab, genDuration, srsRollSeed]);

  useEffect(() => {
    if (initialLessonId && lessons.some((l) => l.id === initialLessonId)) {
      setSelectedLessonId(initialLessonId);
      setActiveLineIdx(0);
    }
  }, [initialLessonId, lessons]);

  useEffect(() => {
    return () => {
      playSessionRef.current += 1;
      stopActiveAudio();
    };
  }, []);

  const currentLesson = useMemo(
    () => lessons.find((l) => l.id === selectedLessonId) || lessons[0] || null,
    [lessons, selectedLessonId],
  );

  // Load persisted Podcast WAV Blob from IndexedDB whenever active lesson or cache updates
  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    const targetLessonId = currentLesson?.id;

    if (!targetLessonId) {
      setPersistedAudioUrl(null);
      setPersistedAudioMeta(null);
      setPersistedPodcastRecord(null);
      return;
    }

    void loadPodcastAudioFromDb(targetLessonId).then((record) => {
      if (!active) return;
      if (record && record.blob) {
        objectUrl = URL.createObjectURL(record.blob);
        setPersistedAudioUrl(objectUrl);
        setPersistedPodcastRecord(record);
        setPersistedAudioMeta({
          lessonId: record.lessonId,
          durationSec: record.durationSec,
          sizeBytes: record.sizeBytes,
          durationPreset: record.durationPreset,
          createdAtMs: record.createdAtMs,
        });
      } else {
        setPersistedAudioUrl(null);
        setPersistedAudioMeta(null);
        setPersistedPodcastRecord(null);
      }
    });

    return () => {
      active = false;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [currentLesson?.id, podcastCacheVersion]);

  const lines: DialogueLine[] = currentLesson?.dialogueLines || [];

  // Whenever this lesson already has a saved full Podcast WAV, slice all lines locally in ~15ms
  // so clicking Play on any line reuses the exact Podcast audio with 0 extra AI API calls!
  useEffect(() => {
    if (!persistedPodcastRecord || !currentLesson || lines.length === 0) return;
    if (persistedPodcastRecord.lessonId !== currentLesson.id) return;

    const hydrateKey = `${persistedPodcastRecord.lessonId}::${persistedPodcastRecord.createdAtMs}::${accent}`;
    if (lastHydratedPodcastKeyRef.current === hydrateKey) return;
    lastHydratedPodcastKeyRef.current = hydrateKey;

    void hydrateShadowingLinesFromPodcastBlob({
      podcastBlob: persistedPodcastRecord.blob,
      lines,
      accent,
      lineRanges: persistedPodcastRecord.lineRanges,
      forceOverwrite: true,
    });
  }, [persistedPodcastRecord, currentLesson, lines, accent]);
  const currentLine = lines[activeLineIdx] || lines[0] || null;
  const sceneMeta = SCENE_IMAGES[currentLesson?.sceneKey || 'office'] || SCENE_IMAGES.office;
  const isSynthesizingCurrentLesson =
    Boolean(currentLesson) && audioGenLessonId === currentLesson.id;

  // Keep latest playback toggles available inside the active shadowing playback loop
  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;
  const autoPauseShadowRef = useRef(autoPauseShadow);
  autoPauseShadowRef.current = autoPauseShadow;
  const loopCurrentLineRef = useRef(loopCurrentLine);
  loopCurrentLineRef.current = loopCurrentLine;

  // Track how many lines in the current lesson are persisted in L1 RAM / L2 IndexedDB cache
  useEffect(() => {
    let active = true;
    const refreshCount = () => {
      if (!currentLesson || lines.length === 0) {
        if (active) setCachedLineCount(0);
        return;
      }
      void countCachedShadowingLines(lines, accent).then((count) => {
        if (active) setCachedLineCount(count);
      });
    };
    refreshCount();
    const unsub = subscribeTtsCacheUpdates(() => {
      refreshCount();
    });
    return () => {
      active = false;
      unsub();
    };
  }, [currentLesson, lines, accent]);

  // Subscribe to AI TTS 429 cooldown state so UI shows a calm inline notice while falling back
  useEffect(() => {
    setAiCooldownSec(getAiTtsCooldownRemainingSec());
    return subscribeAiTtsCooldown((remaining) => {
      setAiCooldownSec(remaining);
    });
  }, []);

  function stopPlayback() {
    playSessionRef.current += 1;
    setIsPlaying(false);
    setLineBuffering(false);
    setBatchLoading(false);
    setShadowCountdown(null);
    stopActiveAudio();
    if (fullAudioRef.current) {
      fullAudioRef.current.pause();
    }
  }

  async function playFromLine(startIdx: number) {
    if (!currentLesson || lines.length === 0) return;
    const sessionId = ++playSessionRef.current;
    setIsPlaying(true);
    setShadowCountdown(null);

    let idx = startIdx;
    while (idx < lines.length && playSessionRef.current === sessionId) {
      setActiveLineIdx(idx);
      const line = lines[idx];
      const voice = line.speaker === 'Alex' ? 'Puck' : 'Kore';

      // 1. ZERO-AI REUSE: if a saved full Podcast WAV exists for this lesson, slice all lines locally
      // from that Podcast file so we NEVER call Gemini AI again for the exact same script!
      const alreadyCached = await isTtsLineCached(line.textEn, voice, accent);
      if (playSessionRef.current !== sessionId) break;

      const savedPodcast = persistedPodcastRef.current;
      const hasSavedPodcast =
        Boolean(savedPodcast) && savedPodcast?.lessonId === currentLesson.id;

      if (!alreadyCached && hasSavedPodcast && savedPodcast) {
        await hydrateShadowingLinesFromPodcastBlob({
          podcastBlob: savedPodcast.blob,
          lines,
          accent,
          lineRanges: savedPodcast.lineRanges,
          forceOverwrite: false,
        });
      } else if (!alreadyCached && !hasSavedPodcast && getAiTtsCooldownRemainingSec() === 0) {
        // 2. No full Podcast yet -> batch-synthesize up to 5 uncached lines in 1 single AI call
        setBatchLoading(true);
        setLineBuffering(true);
        await ensureShadowingBatchCached(lines, idx, accent, 5);
        if (playSessionRef.current === sessionId) {
          setBatchLoading(false);
        }
      }
      if (playSessionRef.current !== sessionId) break;

      // Batch-boundary lookahead (only needed when NO full Podcast exists yet)
      if (
        !hasSavedPodcast &&
        !loopCurrentLineRef.current &&
        idx + 1 < lines.length &&
        getAiTtsCooldownRemainingSec() === 0
      ) {
        const nextLine = lines[idx + 1];
        const nextVoice = nextLine.speaker === 'Alex' ? 'Puck' : 'Kore';
        void isTtsLineCached(nextLine.textEn, nextVoice, accent).then((nextCached) => {
          if (
            !nextCached &&
            playSessionRef.current === sessionId &&
            getAiTtsCooldownRemainingSec() === 0
          ) {
            void ensureShadowingBatchCached(lines, idx + 1, accent, 5);
          }
        });
      }

      setLineBuffering(true);
      await playEnglishSpeech(line.textEn, {
        mode: 'ai',
        voice,
        rate: playbackRateRef.current,
        accent,
        onFirstAudio: () => {
          if (playSessionRef.current === sessionId) {
            setLineBuffering(false);
          }
        },
      });
      if (playSessionRef.current === sessionId) {
        setLineBuffering(false);
      }

      if (playSessionRef.current !== sessionId) break;

      if (autoPauseShadowRef.current) {
        // Pause 3 seconds for learner to shadow aloud
        for (let sec = 3; sec >= 1; sec--) {
          if (playSessionRef.current !== sessionId) break;
          setShadowCountdown(sec);
          await new Promise((r) => setTimeout(r, 1000));
        }
        setShadowCountdown(null);
        if (playSessionRef.current !== sessionId) break;
      }

      if (loopCurrentLineRef.current) {
        continue;
      }
      idx += 1;
    }

    if (playSessionRef.current === sessionId) {
      setIsPlaying(false);
      setLineBuffering(false);
      setBatchLoading(false);
      setShadowCountdown(null);
    }
  }

  function handleTogglePlay() {
    if (isPlaying) {
      stopPlayback();
    } else {
      void playFromLine(activeLineIdx);
    }
  }

  function handleGenerateFullDialogueAudio() {
    if (!currentLesson || lines.length === 0 || audioGenLessonId) return;
    void onSynthesizePodcast(currentLesson);
  }

  async function handleTapWord(rawWord: string) {
    const clean = rawWord.replace(/[^a-zA-Z'-]/g, '').trim();
    if (!clean) return;
    const reqId = ++lookupReqIdRef.current;
    const cleanLower = clean.toLowerCase();

    setLookupWord(clean);
    setLookupSaved(false);
    setLookupAiUpgradeBusy(false);
    setLookupAiUpgradeError(null);

    // 1. Check local SRS vault first (0ms, 0 API calls)
    const existing = vocab.find((v) => {
      const termLower = v.term.toLowerCase();
      if (termLower === cleanLower) return true;
      return cleanLower.length >= 3 && termLower.split(/\s+/).includes(cleanLower);
    });
    if (existing) {
      setLookupLoading(false);
      setLookupResult({
        term: existing.term,
        ipa: existing.ipa,
        partOfSpeech: existing.partOfSpeech,
        meaningVi: existing.meaningVi,
        exampleEn: existing.exampleEn,
        exampleVi: existing.exampleVi,
        collocations: existing.collocations,
        pronunciationTip: existing.pronunciationTip,
        source: 'vault',
        alreadyInVault: true,
      });
      return;
    }

    // 2. Check persistent IndexedDB dictionary cache (0ms, 0 API calls, survives F5)
    const cachedDict = await loadDictEntryFromDb(cleanLower);
    if (lookupReqIdRef.current !== reqId) return;
    if (cachedDict) {
      setLookupLoading(false);
      setLookupResult({
        term: cachedDict.term,
        ipa: cachedDict.ipa,
        partOfSpeech: cachedDict.partOfSpeech,
        meaningVi: cachedDict.meaningVi,
        definitionEn: cachedDict.definitionEn,
        exampleEn: cachedDict.exampleEn || currentLine?.textEn || '',
        exampleVi: cachedDict.exampleVi || currentLine?.textVi || '',
        collocations: cachedDict.collocations,
        pronunciationTip: cachedDict.pronunciationTip,
        audioUrl: cachedDict.audioUrl,
        source: cachedDict.source,
        alreadyInVault: false,
      });
      return;
    }

    // 3. AI-Free Dictionary Lookup (Free Dictionary API + MyMemory EN->VI + Rule-based pronunciation tip)
    setLookupLoading(true);
    setLookupResult(null);
    try {
      const data = await lookupWordFreeDictionary({ word: clean, accent });
      if (lookupReqIdRef.current !== reqId) return;

      const resolvedEntry = {
        term: data.term || clean,
        ipa: data.ipa || '/.../',
        partOfSpeech: data.partOfSpeech || 'word',
        meaningVi:
          data.meaningVi || `Từ xuất hiện trong câu: "${currentLine?.textVi || ''}"`,
        definitionEn: data.definitionEn,
        exampleEn: data.exampleEn || currentLine?.textEn || '',
        exampleVi: data.exampleVi || currentLine?.textVi || '',
        collocations: Array.isArray(data.collocations) ? data.collocations : [],
        pronunciationTip:
          data.pronunciationTip || 'Chú ý bật rõ âm cuối và trọng âm chính khi đọc nối câu.',
        audioUrl: data.audioUrl,
        source: 'dictionary' as const,
      };

      void saveDictEntryToDb(clean, resolvedEntry);
      setLookupResult({ ...resolvedEntry, alreadyInVault: false });
    } catch {
      if (lookupReqIdRef.current !== reqId) return;
      setLookupResult({
        term: clean,
        ipa: '/.../',
        partOfSpeech: 'word',
        meaningVi: `Chưa có trong từ điển miễn phí — nhấn "Giải thích ngữ cảnh (AI)" để phân tích theo câu thoại.`,
        exampleEn: currentLine?.textEn || '',
        exampleVi: currentLine?.textVi || '',
        collocations: [],
        pronunciationTip: 'Chú ý bật rõ âm cuối khi đọc nối câu.',
        source: 'dictionary',
        alreadyInVault: false,
      });
    } finally {
      if (lookupReqIdRef.current === reqId) {
        setLookupLoading(false);
      }
    }
  }

  async function handleUpgradeLookupWithAi() {
    if (!lookupResult || lookupAiUpgradeBusy) return;
    const reqId = lookupReqIdRef.current;
    const targetWord = lookupWord || lookupResult.term;
    setLookupAiUpgradeBusy(true);
    setLookupAiUpgradeError(null);

    try {
      const aiData = await lookupWordWithAi({
        word: targetWord,
        contextSentence: currentLine?.textEn,
      });
      if (lookupReqIdRef.current !== reqId) return;

      const enriched = {
        term: aiData.term || lookupResult.term,
        ipa: aiData.ipa || lookupResult.ipa,
        partOfSpeech: aiData.partOfSpeech || lookupResult.partOfSpeech,
        meaningVi: aiData.meaningVi || lookupResult.meaningVi,
        definitionEn: lookupResult.definitionEn,
        exampleEn: aiData.exampleEn || lookupResult.exampleEn,
        exampleVi: aiData.exampleVi || lookupResult.exampleVi,
        collocations:
          Array.isArray(aiData.collocations) && aiData.collocations.length > 0
            ? aiData.collocations
            : lookupResult.collocations,
        pronunciationTip: aiData.pronunciationTip || lookupResult.pronunciationTip,
        audioUrl: lookupResult.audioUrl,
        source: 'ai' as const,
      };

      void saveDictEntryToDb(targetWord, enriched);
      setLookupResult((prev) =>
        prev
          ? {
              ...enriched,
              alreadyInVault: prev.alreadyInVault,
            }
          : prev,
      );
    } catch (err) {
      if (lookupReqIdRef.current === reqId) {
        setLookupAiUpgradeError(
          err instanceof Error
            ? err.message
            : 'AI đang bận tạm thời, bạn vẫn có thể dùng nghĩa từ điển phía trên.',
        );
      }
    } finally {
      if (lookupReqIdRef.current === reqId) {
        setLookupAiUpgradeBusy(false);
      }
    }
  }

  async function handleSaveLookedUpWord() {
    if (!lookupResult || !currentLesson) return;
    await onSaveWordToVault({
      term: lookupResult.term,
      ipa: lookupResult.ipa,
      partOfSpeech: lookupResult.partOfSpeech,
      meaningVi: lookupResult.meaningVi,
      exampleEn: lookupResult.exampleEn,
      exampleVi: lookupResult.exampleVi,
      collocations: lookupResult.collocations,
      pronunciationTip: lookupResult.pronunciationTip,
      lessonId: currentLesson.id,
    });
    setLookupSaved(true);
    setLookupResult((prev) => (prev ? { ...prev, alreadyInVault: true } : prev));
  }

  async function handleStartMicRecording() {
    if (!currentLine) return;
    setShadowError(null);
    setShadowReport(null);
    stopPlayback();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setShadowError(
        'Trình duyệt không hỗ trợ micro trực tiếp. Bạn có thể nhập câu bạn vừa đọc ở ô bên dưới để kiểm tra âm cuối.',
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      audioChunksRef.current = [];

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        const reader = new FileReader();
        reader.onloadend = async () => {
          const base64 = String(reader.result || '');
          setScoringBusy(true);
          try {
            const report = await scoreShadowingAttempt({
              targetText: currentLine.textEn,
              audioBase64: base64,
              mimeType: blob.type || 'audio/webm',
            });
            setShadowReport(report);
          } catch (err) {
            setShadowError(
              err instanceof Error ? err.message : 'Không thể chấm điểm bản ghi âm.',
            );
          } finally {
            setScoringBusy(false);
          }
        };
        reader.readAsDataURL(blob);
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setIsRecording(true);
    } catch {
      setShadowError(
        'Chưa được cấp quyền micro. Bạn có thể cấp quyền micro hoặc gõ câu vừa đọc để kiểm tra ngay.',
      );
    }
  }

  function handleStopMicRecording() {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setIsRecording(false);
  }

  async function handleCheckTypedShadow(e: React.FormEvent) {
    e.preventDefault();
    if (!currentLine || !manualSpokenInput.trim()) return;
    setShadowError(null);
    setScoringBusy(true);
    try {
      const report = await scoreShadowingAttempt({
        targetText: currentLine.textEn,
        spokenText: manualSpokenInput.trim(),
      });
      setShadowReport(report);
    } catch {
      // Deterministic local scoring fallback so user always gets instant word-level feedback
      setShadowReport(scoreShadowAttempt(currentLine.textEn, manualSpokenInput.trim()));
    } finally {
      setScoringBusy(false);
    }
  }

  async function handleGenerateEpisode(e: React.FormEvent) {
    e.preventDefault();
    const customTopic = scenarioMode === 'custom' ? genTopic.trim() : '';
    const created = await onGenerateEpisode({
      topic: customTopic || undefined,
      level: genLevel,
      sceneKey: customTopic ? genScene : undefined,
      durationPreset: genDuration,
      synthesizeAudio: genWithAudio,
      selectedVocab: srsPodcastPick.selected.map((v) => ({
        term: v.term,
        meaningVi: v.meaningVi,
      })),
    });
    if (created) {
      setSelectedLessonId(created.id);
      setActiveLineIdx(0);
      setShowGenerator(false);
      setSrsRollSeed((s) => s + 1);
    }
  }

  if (!currentLesson || !currentLine) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-sm text-slate-600">
        Chưa có bài luyện nghe nào. Hãy quét ảnh bảng lớp để tạo bài học đầu tiên.
      </div>
    );
  }

  const targetTermsLower = currentLesson.targetTerms.map((t) => t.toLowerCase());

  return (
    <div className="space-y-8 pb-20 md:pb-12">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-sky-700 mb-1.5">
            Phòng Luyện Nghe & Shadowing Phụ Đề Song Ngữ
          </p>
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-slate-950">
            {currentLesson.title}
          </h1>
          <p className="text-xs text-slate-500 mt-1">
            {currentLesson.level} · {currentLesson.topic} · {lines.length} câu thoại · Nhấn vào bất kỳ từ nào trên phụ đề để tra & lưu SRS
          </p>
          {currentLesson.summaryVi && (
            <p className="text-xs text-slate-600 mt-1 max-w-[760px] leading-relaxed">
              {currentLesson.summaryVi}
            </p>
          )}
        </div>

        <button
          type="button"
          onClick={() => setShowGenerator((prev) => !prev)}
          className="inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors whitespace-nowrap self-start"
        >
          <Sparkles className="w-3.5 h-3.5" />
          {showGenerator ? 'Đóng khung tạo bài' : 'AI tạo tập Shadowing mới'}
        </button>
      </div>

      {/* Optional AI Episode & Server-Owned Podcast Generator Drawer */}
      {showGenerator && (
        <form
          onSubmit={handleGenerateEpisode}
          className="bg-white border border-slate-200 rounded-xl p-6 space-y-5"
        >
          <div className="space-y-1">
            <h2 className="font-display text-base font-semibold text-slate-950">
              AI tự viết kịch bản & thu âm Podcast theo từ ưu tiên SRS
            </h2>
            <p className="text-xs text-slate-500">
              Số lượng từ tự động theo thời lượng (6 / 10 / 15 từ), ưu tiên các từ đến hạn ôn tập hoặc cấp thấp nhất trong kho SRS của bạn.
            </p>
          </div>

          {/* Podcast Duration Selector (1m / 3m / 5m) */}
          <div className="space-y-2">
            <span className="block text-xs font-medium text-slate-700">
              Thời lượng Podcast 2 giọng AI
            </span>
            <div
              role="radiogroup"
              aria-label="Chọn thời lượng Podcast"
              className="grid grid-cols-1 sm:grid-cols-3 gap-2.5"
            >
              {DURATION_OPTIONS.map((presetKey) => {
                const cfg = PODCAST_PRESETS[presetKey];
                const selected = genDuration === presetKey;
                return (
                  <button
                    key={presetKey}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setGenDuration(presetKey)}
                    className={`text-left px-3.5 py-2.5 rounded-lg border transition-colors ${
                      selected
                        ? 'bg-sky-50 border-sky-600 text-slate-950'
                        : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-white'
                    }`}
                  >
                    <p className="text-xs font-semibold">{cfg.labelVi}</p>
                    <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                      ~{cfg.vocabCountLabelVi} ưu tiên SRS · {cfg.targetLines} lượt thoại
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Selected SRS Priority Words Preview + Re-roll */}
          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-slate-800 tabular-nums">
                Bộ từ ưu tiên ôn tập ({srsPodcastPick.selected.length} từ
                {srsPodcastPick.dueCount > 0 ? ` · ${srsPodcastPick.dueCount} đến hạn SRS` : ''}
                {srsPodcastPick.fillerCount > 0 ? ` · ${srsPodcastPick.fillerCount} từ cấp thấp` : ''})
              </span>
              <button
                type="button"
                onClick={() => setSrsRollSeed((s) => s + 1)}
                disabled={vocab.length <= 1}
                className="inline-flex items-center gap-1 font-medium text-sky-700 hover:underline disabled:opacity-40 whitespace-nowrap"
              >
                <RefreshCw className="w-3 h-3" />
                Chọn lại ngẫu nhiên
              </button>
            </div>
            {srsPodcastPick.selected.length > 0 ? (
              <p className="text-xs text-slate-600 leading-relaxed">
                {srsPodcastPick.selected.map((item, idx) => (
                  <React.Fragment key={item.id}>
                    {idx > 0 && <span className="text-slate-400"> · </span>}
                    <span className="font-medium text-slate-900">{item.term}</span>
                    <span className="text-slate-400 font-mono text-[11px]"> C{item.srsLevel}</span>
                  </React.Fragment>
                ))}
              </p>
            ) : (
              <p className="text-xs text-amber-800">
                Kho SRS chưa có từ vựng nào. Hãy quét ảnh bảng hoặc nhập từ trước.
              </p>
            )}
          </div>

          {/* Scenario Mode: AI Auto-Scenario (default) vs Custom User Context */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <div className="lg:col-span-8 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-slate-700">
                  Tình huống hội thoại
                </span>
                <div
                  role="group"
                  aria-label="Cách chọn tình huống Podcast"
                  className="inline-flex items-center gap-1 p-0.5 bg-slate-100 rounded-lg text-[11px]"
                >
                  <button
                    type="button"
                    onClick={() => setScenarioMode('auto')}
                    className={`px-2.5 py-1 font-medium rounded-md transition-colors whitespace-nowrap ${
                      scenarioMode === 'auto'
                        ? 'bg-white text-slate-950 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    AI tự nghĩ tình huống
                  </button>
                  <button
                    type="button"
                    onClick={() => setScenarioMode('custom')}
                    className={`px-2.5 py-1 font-medium rounded-md transition-colors whitespace-nowrap ${
                      scenarioMode === 'custom'
                        ? 'bg-white text-slate-950 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Tự nhập bối cảnh
                  </button>
                </div>
              </div>

              {scenarioMode === 'auto' ? (
                <p className="px-3.5 py-2.5 text-xs text-slate-600 bg-slate-50 border border-dashed border-slate-300 rounded-lg leading-relaxed">
                  AI sẽ tự sáng tạo một câu chuyện đời thường thú vị, hài hước để nối liền mạch cả {srsPodcastPick.selected.length} từ vựng (dù khác lĩnh vực) và tự chọn bối cảnh phù hợp nhất.
                </p>
              ) : (
                <div className="space-y-1.5">
                  <label htmlFor="gen-topic" className="sr-only">
                    Tự nhập bối cảnh hoặc tình huống Podcast
                  </label>
                  <input
                    id="gen-topic"
                    type="text"
                    value={genTopic}
                    onChange={(e) => setGenTopic(e.target.value)}
                    placeholder="Ví dụ: Hai đồng nghiệp trễ chuyến bay và ngồi tán gẫu ở quán cà phê (để trống AI tự nghĩ)"
                    className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-300 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                </div>
              )}
            </div>

            <div className={`lg:col-span-4 grid gap-3 ${scenarioMode === 'custom' ? 'grid-cols-2 lg:grid-cols-1' : 'grid-cols-1'}`}>
              <div>
                <label htmlFor="gen-level" className="block text-xs font-medium text-slate-700 mb-1">
                  Trình độ CEFR
                </label>
                <select
                  id="gen-level"
                  value={genLevel}
                  onChange={(e) => setGenLevel(e.target.value as CefrLevel)}
                  className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-300 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-600"
                >
                  <option value="A2">A2 · Cơ bản</option>
                  <option value="B1">B1 · Trung cấp giao tiếp</option>
                  <option value="B2">B2 · Khá tự tin</option>
                  <option value="C1">C1 · Nâng cao công sở</option>
                </select>
              </div>

              {scenarioMode === 'custom' && (
                <div>
                  <label htmlFor="gen-scene" className="block text-xs font-medium text-slate-700 mb-1">
                    Bối cảnh hình ảnh
                  </label>
                  <select
                    id="gen-scene"
                    value={genScene}
                    onChange={(e) => setGenScene(e.target.value as SceneKey)}
                    className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-300 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-600"
                  >
                    <option value="office">Văn phòng & Họp nhóm</option>
                    <option value="coffee">Quán cà phê London</option>
                    <option value="airport">Sân bay quốc tế</option>
                  </select>
                </div>
              )}
            </div>
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={genWithAudio}
              onChange={(e) => setGenWithAudio(e.target.checked)}
              className="w-4 h-4 rounded border-slate-300 text-sky-600 focus:ring-sky-600"
            />
            <span>
              Thu âm luôn Podcast 2 giọng AI trên server (tự lưu vào bộ nhớ máy, F5 không bị mất)
            </span>
          </label>

          {episodeGenBusy && episodeGenProgress && (
            <div
              role="status"
              className="px-3.5 py-2.5 bg-sky-50 border border-sky-200 rounded-lg flex items-center gap-2.5 text-xs text-sky-900"
            >
              <Loader2 className="w-4 h-4 text-sky-600 animate-spin shrink-0" />
              <span className="font-medium">{episodeGenProgress}</span>
            </div>
          )}

          {episodeGenError && (
            <p className="text-xs font-medium text-rose-700">{episodeGenError}</p>
          )}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
            <p className="text-xs text-slate-500">
              Tác vụ chạy ngầm trên server — bạn chuyển sang tab SRS hay Luyện tập vẫn không bị hủy.
            </p>
            <div className="flex items-center justify-end gap-3 shrink-0">
              <button
                type="button"
                onClick={() => {
                  onClearEpisodeGenError();
                  setShowGenerator(false);
                }}
                className="px-3.5 py-2 text-xs font-medium text-slate-600 hover:text-slate-900"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={episodeGenBusy || srsPodcastPick.selected.length === 0}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors disabled:opacity-60 whitespace-nowrap"
              >
                {episodeGenBusy ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    Đang tạo Podcast trên server...
                  </>
                ) : genWithAudio ? (
                  `Tạo tập Podcast ${PODCAST_PRESETS[genDuration].approxMinutesLabel} (${srsPodcastPick.selected.length} từ)`
                ) : (
                  `Chỉ tạo kịch bản (${srsPodcastPick.selected.length} từ)`
                )}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Two-Zone Educational Stage */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Stage (7 cols): Cinematic 16:9 Player + Pronunciation Grader */}
        <div className="lg:col-span-7 space-y-6">
          <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            {/* 16:9 Video-style Stage */}
            <div className="relative aspect-video bg-slate-950 overflow-hidden">
              <img
                src={sceneMeta.url}
                alt={`Bối cảnh luyện nghe: ${sceneMeta.labelVi}`}
                referrerPolicy="no-referrer"
                className={`w-full h-full object-cover opacity-90 ${
                  isPlaying ? 'animate-ken-burns' : ''
                }`}
              />
              {/* Measured Contrast Scrim */}
              <div className="absolute inset-0 bg-gradient-to-t from-slate-950/95 via-slate-950/65 to-slate-950/25" />

              {/* Top Overlay: Active Speaker + Waveform + Progress */}
              <div className="absolute top-4 left-4 right-4 flex items-center justify-between text-white">
                <div className="flex items-center gap-3">
                  <span className="text-xs font-semibold tracking-wide bg-slate-950/70 backdrop-blur-xs px-3 py-1 rounded-md">
                    {currentLine.speaker} đang nói · Câu {activeLineIdx + 1}/{lines.length}
                  </span>

                  {/* Audio Waveform Visual */}
                  <div className="flex items-end gap-0.5 h-4" aria-hidden="true">
                    {[0, 1, 2, 3, 4].map((bar) => (
                      <span
                        key={bar}
                        className={`w-0.5 bg-sky-400 rounded-full origin-bottom ${
                          isPlaying ? 'animate-wave-bar' : 'h-1.5 opacity-40'
                        }`}
                        style={{
                          height: isPlaying ? '16px' : '6px',
                          animationDelay: `${bar * 140}ms`,
                        }}
                      />
                    ))}
                  </div>
                </div>

                {shadowCountdown !== null && (
                  <span className="font-mono text-xs font-semibold text-amber-300 bg-slate-950/80 px-3 py-1 rounded-md tabular-nums">
                    Lượt bạn nhại lại: {shadowCountdown}s
                  </span>
                )}
              </div>

              {/* Bottom Overlay: Dual-Layer Interactive Subtitles */}
              <div className="absolute bottom-0 left-0 right-0 p-5 sm:p-6 text-white space-y-2.5">
                <p className="font-mono text-xs text-sky-300">
                  Trọng tâm IPA: {currentLine.ipaFocus}
                </p>

                {/* Tappable English Words (Shadow-to-Deck) */}
                <div
                  className="flex flex-wrap gap-x-1.5 gap-y-1 text-lg sm:text-xl font-medium leading-snug"
                  aria-label="Phụ đề tiếng Anh tương tác"
                >
                  {currentLine.textEn.split(/\s+/).map((token, idx) => {
                    const cleanLower = token.replace(/[^a-zA-Z'-]/g, '').toLowerCase();
                    const isTarget = targetTermsLower.some(
                      (t) => t === cleanLower || t.split(' ').includes(cleanLower),
                    );
                    return (
                      <button
                        key={`${currentLine.id}-${idx}`}
                        type="button"
                        onClick={() => handleTapWord(token)}
                        className={`rounded px-0.5 transition-colors hover:bg-sky-500/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${
                          isTarget
                            ? 'text-amber-300 underline decoration-amber-300/60 underline-offset-4 font-semibold'
                            : 'text-white'
                        }`}
                      >
                        {token}
                      </button>
                    );
                  })}
                </div>

                {showViSub && (
                  <p className="text-sm text-slate-200 leading-relaxed">
                    {currentLine.textVi}
                  </p>
                )}
              </div>
            </div>

            {/* Playback & Shadowing Controls */}
            <div className="p-4 sm:p-5 bg-white border-t border-slate-200 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      stopPlayback();
                      setActiveLineIdx((i) => Math.max(0, i - 1));
                    }}
                    disabled={activeLineIdx === 0}
                    aria-label="Câu trước"
                    className="p-2.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 disabled:opacity-40 transition-colors"
                  >
                    <SkipBack className="w-4 h-4" />
                  </button>

                  <button
                    type="button"
                    onClick={handleTogglePlay}
                    className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors whitespace-nowrap"
                  >
                    {isPlaying ? (
                      <>
                        {batchLoading || lineBuffering ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <Pause className="w-4 h-4" />
                        )}
                        {batchLoading
                          ? 'Đang tải lô 5 câu AI...'
                          : lineBuffering
                            ? 'Đang nối giọng AI...'
                            : 'Tạm dừng'}
                      </>
                    ) : (
                      <>
                        <Play className="w-4 h-4" />
                        Phát luyện nghe
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      stopPlayback();
                      setActiveLineIdx((i) => Math.min(lines.length - 1, i + 1));
                    }}
                    disabled={activeLineIdx >= lines.length - 1}
                    aria-label="Câu tiếp theo"
                    className="p-2.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 disabled:opacity-40 transition-colors"
                  >
                    <SkipForward className="w-4 h-4" />
                  </button>
                </div>

                {/* US/UK Accent + Speed Segmented Controls */}
                <div className="flex flex-wrap items-center gap-2">
                  <AccentToggle />
                  <div
                    role="group"
                    aria-label="Tốc độ phát âm"
                    className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg"
                  >
                    {SPEED_OPTIONS.map((spd) => (
                      <button
                        key={spd}
                        type="button"
                        onClick={() => setPlaybackRate(spd)}
                        className={`px-2.5 py-1 font-mono text-xs font-medium rounded-md transition-colors tabular-nums ${
                          playbackRate === spd
                            ? 'bg-white text-slate-950 shadow-xs'
                            : 'text-slate-600 hover:text-slate-950'
                        }`}
                      >
                        {spd}x
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {aiCooldownSec > 0 && (
                <p className="text-xs text-amber-800 tabular-nums">
                  AI tạm chạm giới hạn · đang phát tạm giọng thiết bị (tự bật lại AI sau {aiCooldownSec}s)
                </p>
              )}

              {/* Shadowing Mode Toggles + Multi-Speaker Podcast Audio */}
              <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-100 text-xs">
                <div className="flex flex-wrap items-center gap-4">
                  <button
                    type="button"
                    onClick={() => setAutoPauseShadow((v) => !v)}
                    aria-pressed={autoPauseShadow}
                    className={`inline-flex items-center gap-1.5 font-medium transition-colors ${
                      autoPauseShadow ? 'text-sky-700' : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <Pause className="w-3.5 h-3.5" />
                    Tự dừng 3s để nhại: {autoPauseShadow ? 'Bật' : 'Tắt'}
                  </button>

                  <button
                    type="button"
                    onClick={() => setLoopCurrentLine((v) => !v)}
                    aria-pressed={loopCurrentLine}
                    className={`inline-flex items-center gap-1.5 font-medium transition-colors ${
                      loopCurrentLine ? 'text-sky-700' : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <Repeat className="w-3.5 h-3.5" />
                    Lặp câu hiện tại: {loopCurrentLine ? 'Bật' : 'Tắt'}
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowViSub((v) => !v)}
                    aria-pressed={showViSub}
                    className={`inline-flex items-center gap-1.5 font-medium transition-colors ${
                      showViSub ? 'text-sky-700' : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <Subtitles className="w-3.5 h-3.5" />
                    Phụ đề Việt: {showViSub ? 'Hiện' : 'Ẩn'}
                  </button>
                </div>

                {!persistedAudioUrl && (
                  <button
                    type="button"
                    onClick={handleGenerateFullDialogueAudio}
                    disabled={Boolean(audioGenLessonId)}
                    className="inline-flex items-center gap-1.5 font-semibold text-slate-800 hover:text-sky-700 whitespace-nowrap disabled:opacity-50"
                  >
                    {isSynthesizingCurrentLesson ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-600" />
                        Đang thu Podcast 2 giọng...
                      </>
                    ) : (
                      <>
                        <Volume2 className="w-3.5 h-3.5" />
                        Thu & lưu Podcast 2 giọng AI
                      </>
                    )}
                  </button>
                )}
              </div>

              {isSynthesizingCurrentLesson && audioGenProgress && (
                <div
                  role="status"
                  className="px-3.5 py-2.5 bg-sky-50 border border-sky-200 rounded-lg flex items-center gap-2 text-xs text-sky-900"
                >
                  <Loader2 className="w-3.5 h-3.5 text-sky-600 animate-spin shrink-0" />
                  <span>{audioGenProgress}</span>
                </div>
              )}

              {persistedAudioUrl && (
                <div className="pt-3 border-t border-slate-100 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="inline-flex items-center gap-1.5 text-emerald-800 font-medium tabular-nums">
                      <HardDrive className="w-3.5 h-3.5 shrink-0" />
                      <span>
                        Đã lưu trên máy (F5 không mất)
                        {persistedAudioMeta
                          ? ` · ${formatSecClock(persistedAudioMeta.durationSec)} · ${formatByteSize(persistedAudioMeta.sizeBytes)}`
                          : ''}
                      </span>
                    </div>

                    <div className="flex items-center gap-3">
                      <a
                        href={persistedAudioUrl}
                        download={`${currentLesson.id}.wav`}
                        className="inline-flex items-center gap-1 font-medium text-sky-700 hover:underline whitespace-nowrap"
                      >
                        <Download className="w-3.5 h-3.5" />
                        Tải file .wav
                      </a>
                      <button
                        type="button"
                        onClick={handleGenerateFullDialogueAudio}
                        disabled={Boolean(audioGenLessonId)}
                        className="inline-flex items-center gap-1 font-medium text-slate-600 hover:text-slate-900 disabled:opacity-40 whitespace-nowrap"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        Thu lại
                      </button>
                      <button
                        type="button"
                        onClick={() => void onDeleteCachedPodcast(currentLesson.id)}
                        className="inline-flex items-center gap-1 font-medium text-slate-500 hover:text-rose-700 whitespace-nowrap"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Xóa bản lưu
                      </button>
                    </div>
                  </div>

                  <audio
                    ref={fullAudioRef}
                    controls
                    src={persistedAudioUrl}
                    className="w-full h-10"
                  />
                </div>
              )}

              {audioGenError && (
                <p className="text-xs text-amber-800">{audioGenError}</p>
              )}
            </div>
          </section>

          {/* Tap-to-Lookup Dictionary Card (Shadow-to-Deck — AI-Free Default + Optional AI Context) */}
          {(lookupWord || lookupLoading) && (
            <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-sky-700 mb-0.5">
                    Tra nhanh từ phụ đề ·{' '}
                    {lookupResult?.source === 'vault'
                      ? 'Trong Kho SRS'
                      : lookupResult?.source === 'ai'
                        ? 'Phân tích ngữ cảnh AI'
                        : 'Từ điển miễn phí · 0đ'}
                  </p>
                  {lookupLoading ? (
                    <div className="flex items-center gap-2 text-sm text-slate-600 py-2">
                      <Loader2 className="w-4 h-4 animate-spin text-sky-600" />
                      Đang tra từ điển miễn phí cho "{lookupWord}"...
                    </div>
                  ) : lookupResult ? (
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-baseline gap-2">
                        <h3 className="font-display text-lg font-bold text-slate-950">
                          {lookupResult.term}
                        </h3>
                        <span className="font-mono text-xs text-slate-500">
                          {lookupResult.ipa}
                        </span>
                        <span className="text-xs text-slate-400">·</span>
                        <span className="text-xs text-slate-500">
                          {lookupResult.partOfSpeech}
                        </span>
                      </div>
                      <p className="text-sm font-medium text-slate-800">
                        {lookupResult.meaningVi}
                      </p>
                      {lookupResult.definitionEn && (
                        <p className="text-xs text-slate-500 leading-relaxed">
                          EN: {lookupResult.definitionEn}
                        </p>
                      )}
                      {lookupResult.exampleEn && (
                        <p className="text-xs text-slate-600 leading-relaxed">
                          Ví dụ: "{lookupResult.exampleEn}"
                          {lookupResult.exampleVi ? ` — ${lookupResult.exampleVi}` : ''}
                        </p>
                      )}
                      {lookupResult.collocations.length > 0 && (
                        <p className="text-xs text-slate-500">
                          Từ liên quan / cụm từ: {lookupResult.collocations.join(' · ')}
                        </p>
                      )}
                      <p className="text-xs text-amber-800">
                        Mẹo phát âm: {lookupResult.pronunciationTip}
                      </p>
                      {lookupAiUpgradeError && (
                        <p className="text-xs text-rose-700">{lookupAiUpgradeError}</p>
                      )}
                    </div>
                  ) : null}
                </div>

                {lookupResult && (
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() =>
                        void playDictionaryAudio(
                          lookupResult.audioUrl,
                          lookupResult.term,
                          accent,
                        )
                      }
                      aria-label={`Nghe phát âm từ ${lookupResult.term}`}
                      title={
                        lookupResult.audioUrl
                          ? 'Nghe giọng người thật từ từ điển miễn phí'
                          : 'Nghe nhanh giọng thiết bị'
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap"
                    >
                      <Volume2 className="w-3.5 h-3.5" />
                      Nghe
                    </button>
                    <button
                      type="button"
                      disabled={lookupAiLoading}
                      onClick={async () => {
                        setLookupAiLoading(true);
                        try {
                          await playEnglishSpeech(lookupResult.term, {
                            mode: 'ai',
                            voice: 'Kore',
                            accent,
                            onFirstAudio: () => setLookupAiLoading(false),
                          });
                        } finally {
                          setLookupAiLoading(false);
                        }
                      }}
                      title="Nghe phát âm bằng giọng AI (tự lưu cache cứng)"
                      aria-label={`Nghe AI từ ${lookupResult.term}`}
                      className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-600 hover:text-sky-700 hover:bg-sky-50 rounded-lg transition-colors whitespace-nowrap disabled:opacity-60"
                    >
                      {lookupAiLoading ? (
                        <Loader2 className="w-3 h-3 animate-spin text-sky-600" />
                      ) : (
                        <Sparkles className="w-3 h-3" />
                      )}
                      Nghe AI
                    </button>
                    {lookupResult.source !== 'ai' && (
                      <button
                        type="button"
                        disabled={lookupAiUpgradeBusy}
                        onClick={() => void handleUpgradeLookupWithAi()}
                        title="Dùng AI giải thích sâu nghĩa của từ trong đúng câu thoại này"
                        className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-700 border border-slate-200 hover:border-sky-300 hover:text-sky-700 hover:bg-sky-50 rounded-lg transition-colors whitespace-nowrap disabled:opacity-60"
                      >
                        {lookupAiUpgradeBusy ? (
                          <Loader2 className="w-3 h-3 animate-spin text-sky-600" />
                        ) : (
                          <Sparkles className="w-3 h-3" />
                        )}
                        Giải thích ngữ cảnh (AI)
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleSaveLookedUpWord}
                      disabled={lookupSaved || lookupResult.alreadyInVault}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 bg-sky-600 text-white hover:bg-sky-700 disabled:bg-emerald-50 disabled:text-emerald-800 disabled:border disabled:border-emerald-200"
                    >
                      {lookupSaved || lookupResult.alreadyInVault ? (
                        <>
                          <Check className="w-3.5 h-3.5" />
                          Đã có trong Kho SRS
                        </>
                      ) : (
                        <>
                          <BookmarkPlus className="w-3.5 h-3.5" />
                          Lưu vào Kho SRS
                        </>
                      )}
                    </button>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* AI Shadowing Pronunciation Check */}
          <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-lg font-semibold text-slate-950">
                  Chấm điểm Shadowing & kiểm tra nuốt âm cuối
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Đọc nhại câu đang chọn rồi ghi âm để AI đánh giá độ khớp từng từ và cảnh báo âm cuối /t/, /k/, /s/, /ed/
                </p>
              </div>

              {isRecording ? (
                <button
                  type="button"
                  onClick={handleStopMicRecording}
                  className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-lg transition-colors whitespace-nowrap"
                >
                  <Square className="w-3.5 h-3.5" />
                  Dừng ghi âm & chấm điểm
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleStartMicRecording}
                  disabled={scoringBusy}
                  className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap disabled:opacity-60"
                >
                  <Mic className="w-3.5 h-3.5" />
                  Ghi âm đọc nhại câu này
                </button>
              )}
            </div>

            {/* Text rehearsal / dictation check fallback (also great for noisy rooms or headless testing) */}
            <form onSubmit={handleCheckTypedShadow} className="flex flex-col sm:flex-row gap-2">
              <label htmlFor="shadow-rehearsal-input" className="sr-only">
                Hoặc nhập câu bạn nghe và đọc lại để kiểm tra độ khớp từng từ
              </label>
              <input
                id="shadow-rehearsal-input"
                type="text"
                value={manualSpokenInput}
                onChange={(e) => setManualSpokenInput(e.target.value)}
                placeholder="Hoặc gõ lại câu bạn vừa nghe/đọc (Dictation & kiểm tra âm cuối)..."
                className="flex-1 px-3.5 py-2 text-sm bg-slate-50 border border-slate-300 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
              <button
                type="submit"
                disabled={scoringBusy || !manualSpokenInput.trim()}
                className="px-4 py-2 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
              >
                {scoringBusy ? 'Đang chấm...' : 'Kiểm tra độ khớp'}
              </button>
            </form>

            {shadowError && (
              <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-3">
                {shadowError}
              </p>
            )}

            {shadowReport && (
              <div className="pt-4 border-t border-slate-200 space-y-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-sm font-semibold text-slate-950">
                    Độ khớp phát âm:{' '}
                    <span className="font-mono text-lg text-sky-700 tabular-nums">
                      {shadowReport.scorePercent}%
                    </span>{' '}
                    <span className="text-xs font-normal text-slate-500">
                      ({shadowReport.matchedCount}/{shadowReport.totalWords} từ khớp chuẩn)
                    </span>
                  </p>
                  <p className="text-xs text-slate-500">
                    Xanh: Khớp · Vàng: Gần đúng · Đỏ: Thiếu từ
                  </p>
                </div>

                {/* Word-by-word highlight */}
                <div className="flex flex-wrap gap-1.5 text-sm leading-relaxed">
                  {shadowReport.wordResults.map((w, idx) => {
                    const cls =
                      w.status === 'matched'
                        ? 'text-emerald-800 bg-emerald-50 border-emerald-200'
                        : w.status === 'close'
                          ? 'text-amber-900 bg-amber-50 border-amber-200'
                          : 'text-rose-800 bg-rose-50 border-rose-200 line-through';
                    return (
                      <span
                        key={idx}
                        className={`px-2 py-0.5 rounded border font-medium ${cls}`}
                      >
                        {w.word}
                      </span>
                    );
                  })}
                </div>

                {shadowReport.endingSoundAlerts.length > 0 && (
                  <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg space-y-1">
                    <p className="text-xs font-semibold text-amber-900">
                      Cảnh báo âm cuối cho người Việt:
                    </p>
                    <ul className="list-disc pl-4 text-xs text-amber-900 space-y-0.5">
                      {shadowReport.endingSoundAlerts.map((alert, i) => (
                        <li key={i}>{alert}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {shadowReport.coachingTipVi && (
                  <p className="text-xs text-slate-700 leading-relaxed">
                    Nhận xét AI: {shadowReport.coachingTipVi}
                  </p>
                )}
              </div>
            )}
          </section>
        </div>

        {/* Right Deck (5 cols): Interactive Script + Episode Selector */}
        <aside className="lg:col-span-5 space-y-6">
          {/* Interactive Script Navigator */}
          <section className="bg-white border border-slate-200 rounded-xl p-5">
            <div className="flex flex-wrap items-baseline justify-between gap-2 pb-3 border-b border-slate-100">
              <h2 className="font-display text-base font-semibold text-slate-950">
                Kịch bản thoại từng câu
              </h2>
              <span className="text-xs text-slate-500 font-mono tabular-nums">
                {persistedAudioUrl
                  ? `${lines.length} câu · Cắt từ Podcast (0 gọi AI)`
                  : `${lines.length} câu · ${cachedLineCount} lưu sẵn · AI ${accent === 'en-GB' ? 'UK' : 'US'}`}
              </span>
            </div>

            <div className="divide-y divide-slate-100 max-h-[420px] overflow-y-auto pr-1">
              {lines.map((line, idx) => {
                const active = idx === activeLineIdx;
                return (
                  <button
                    key={line.id}
                    type="button"
                    onClick={() => {
                      setShadowReport(null);
                      if (isPlaying) {
                        void playFromLine(idx);
                      } else {
                        stopPlayback();
                        setActiveLineIdx(idx);
                      }
                    }}
                    className={`w-full text-left py-3 px-2.5 rounded-lg transition-colors my-0.5 ${
                      active ? 'bg-sky-50' : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center justify-between text-xs mb-1">
                      <span
                        className={`font-semibold ${
                          active ? 'text-sky-800' : 'text-slate-700'
                        }`}
                      >
                        {line.speaker}
                      </span>
                      <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                        {formatSecClock(line.startSec)}
                      </span>
                    </div>
                    <p
                      className={`text-sm leading-snug ${
                        active ? 'font-semibold text-slate-950' : 'text-slate-800'
                      }`}
                    >
                      {line.textEn}
                    </p>
                    {showViSub && (
                      <p className="text-xs text-slate-500 mt-1">{line.textVi}</p>
                    )}
                  </button>
                );
              })}
            </div>
          </section>

          {/* Episode Switcher */}
          <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
            <h2 className="font-display text-base font-semibold text-slate-950">
              Danh sách bài nghe của bạn
            </h2>
            <div className="divide-y divide-slate-100">
              {lessons.map((lesson) => {
                const isSelected = lesson.id === currentLesson.id;
                const cached = cachedPodcastMeta[lesson.id];
                return (
                  <button
                    key={lesson.id}
                    type="button"
                    onClick={() => {
                      stopPlayback();
                      setSelectedLessonId(lesson.id);
                      setActiveLineIdx(0);
                      setShadowReport(null);
                    }}
                    className={`w-full text-left py-3 px-2.5 rounded-lg transition-colors ${
                      isSelected ? 'bg-slate-100' : 'hover:bg-slate-50'
                    }`}
                  >
                    <p className="text-sm font-semibold text-slate-900">
                      {lesson.title}
                    </p>
                    <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                      {lesson.level} · {lesson.topic} · {lesson.dialogueLines.length} câu
                      {cached ? (
                        <span className="text-emerald-700 font-medium">
                          {' '}
                          · Đã lưu Podcast ({formatSecClock(cached.durationSec)})
                        </span>
                      ) : null}
                    </p>
                  </button>
                );
              })}
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
};
