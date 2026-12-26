import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookmarkPlus,
  BookOpen,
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
  X,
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
  groupVocabByThemeWithAi,
  lookupWordFreeDictionary,
  lookupWordWithAi,
  scoreShadowingAttempt,
} from '../lib/aiApi';
import {
  countCachedShadowingLines,
  ensureShadowingBatchCached,
  getAiTtsCooldownRemainingSec,
  getCachedLineAudioBlob,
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
  clampWordCountForPreset,
  parseWavBuffer,
  PODCAST_PRESETS,
  resolveDurationPresetForWordCount,
  resolveTargetLinesForWordCount,
  type PodcastDurationPreset,
} from '../utils/wavConcat';
import {
  computeBatchLineSampleRanges,
  type LineSampleRange,
} from '../utils/audioBatchSplit';
import {
  pcm16LeToFloat32,
  stripLeadingSpeakerLabel,
} from '../utils/audioHelpers';
import { scoreShadowAttempt } from '../utils/shadowScoring';
import { selectPodcastVocabByTheme } from '../utils/srsEngine';
import {
  alignWordTimingsToPcm,
  alignWordTimingsToWavBytes,
  compareProsodyContours,
  computeWordTimings,
  extractProsodyContour,
  getActiveWordIndexAtProgress,
  type ProsodyComparisonReport,
  type WordTiming,
} from '../utils/prosodyAnalyzer';
import { analyzeSentenceGrammar } from '../utils/grammarAnalyzer';
import { AccentToggle, usePreferredAccent } from './AccentToggle';
import { PitchStressChart } from './PitchStressChart';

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
  onDeleteLesson: (lessonId: string) => Promise<void>;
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
  onDeleteLesson,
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
  const [showGrammarBreakdown, setShowGrammarBreakdown] = useState(false);
  const [autoPauseShadow, setAutoPauseShadow] = useState(true);
  const [loopCurrentLine, setLoopCurrentLine] = useState(false);
  const [shadowCountdown, setShadowCountdown] = useState<number | null>(null);
  const [activeWordIdx, setActiveWordIdx] = useState<number>(-1);
  const [fullPodcastPlaying, setFullPodcastPlaying] = useState(false);

  // Persisted offline multi-speaker Podcast audio (loaded automatically from IndexedDB)
  const [persistedAudioUrl, setPersistedAudioUrl] = useState<string | null>(null);
  const [persistedAudioMeta, setPersistedAudioMeta] = useState<StoredPodcastMeta | null>(null);
  const [persistedPodcastRecord, setPersistedPodcastRecord] =
    useState<StoredPodcastAudio | null>(null);
  const persistedPodcastRef = useRef<StoredPodcastAudio | null>(null);
  persistedPodcastRef.current = persistedPodcastRecord;
  const lastHydratedPodcastKeyRef = useRef<string | null>(null);
  const fullAudioRef = useRef<HTMLAudioElement | null>(null);
  const lineAlignedTimingsCacheRef = useRef<Map<string, WordTiming[]>>(new Map());
  const podcastAlignedCacheRef = useRef<{
    key: string;
    sampleRate: number;
    ranges: LineSampleRange[];
    lineTimings: WordTiming[][];
  } | null>(null);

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

  // Recording & Shadowing pronunciation scoring (Word Match + Local DSP Pitch & Stress Analyzer)
  const [isRecording, setIsRecording] = useState(false);
  const [scoringBusy, setScoringBusy] = useState(false);
  const [prosodyBusy, setProsodyBusy] = useState(false);
  const [manualSpokenInput, setManualSpokenInput] = useState('');
  const [shadowReport, setShadowReport] = useState<ShadowScoreReport | null>(null);
  const [prosodyReport, setProsodyReport] = useState<ProsodyComparisonReport | null>(null);
  const [userRecordingUrl, setUserRecordingUrl] = useState<string | null>(null);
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
  const [genWordCount, setGenWordCount] = useState<number>(6);
  const [genWithAudio, setGenWithAudio] = useState(true);
  const [srsRollSeed, setSrsRollSeed] = useState(0);
  const [aiThemeBusy, setAiThemeBusy] = useState(false);
  const [aiThemeError, setAiThemeError] = useState<string | null>(null);
  const [aiThemeSelection, setAiThemeSelection] = useState<{
    themeLabelVi: string;
    reasonVi: string;
    ids: string[];
  } | null>(null);
  const [confirmDeleteLessonId, setConfirmDeleteLessonId] = useState<string | null>(null);
  const [deletingLessonId, setDeletingLessonId] = useState<string | null>(null);

  const playSessionRef = useRef(0);

  // Pick thematically related SRS-priority vocabulary (local zero-cost grouping by default)
  const localThemePick = useMemo(() => {
    return selectPodcastVocabByTheme(vocab, genWordCount, {
      lessons,
      clusterOffset: srsRollSeed,
      preferredTopic: scenarioMode === 'custom' ? genTopic : undefined,
      nowMs: Date.now(),
    });
  }, [vocab, lessons, genWordCount, srsRollSeed, scenarioMode, genTopic]);

  const srsPodcastPick = useMemo(() => {
    if (aiThemeSelection && aiThemeSelection.ids.length > 0) {
      const idMap = new Map(vocab.map((v) => [v.id, v]));
      const chosen = aiThemeSelection.ids
        .map((id) => idMap.get(id))
        .filter((v): v is VocabItem => Boolean(v));
      if (chosen.length > 0) {
        const now = Date.now();
        const dueCount = chosen.filter((v) => v.nextReviewAt <= now).length;
        return {
          selected: chosen,
          dueCount,
          fillerCount: Math.max(0, chosen.length - dueCount),
          themeLabelVi: `AI chọn: ${aiThemeSelection.themeLabelVi}`,
          reasonVi: aiThemeSelection.reasonVi,
          isAiPicked: true,
        };
      }
    }
    return {
      ...localThemePick,
      reasonVi: '',
      isAiPicked: false,
    };
  }, [aiThemeSelection, vocab, localThemePick]);

  function handleSelectDurationPreset(presetKey: PodcastDurationPreset) {
    setGenDuration(presetKey);
    const nextCount = clampWordCountForPreset(genWordCount, presetKey);
    setGenWordCount(nextCount);
    setAiThemeSelection(null);
    setAiThemeError(null);
  }

  function handleSelectWordCount(rawCount: number) {
    const safeCount = Math.min(30, Math.max(3, Math.round(rawCount)));
    setGenWordCount(safeCount);
    setGenDuration(resolveDurationPresetForWordCount(safeCount));
    setAiThemeSelection(null);
    setAiThemeError(null);
  }

  async function handleFilterThemeWithAi() {
    if (vocab.length === 0 || aiThemeBusy) return;
    setAiThemeBusy(true);
    setAiThemeError(null);
    try {
      const res = await groupVocabByThemeWithAi({
        vocab: vocab.slice(0, 120).map((v) => ({
          id: v.id,
          term: v.term,
          meaningVi: v.meaningVi,
        })),
        targetCount: Math.min(genWordCount, vocab.length),
        preferredTopic: scenarioMode === 'custom' ? genTopic.trim() || undefined : undefined,
      });
      if (res.selectedIds.length === 0) {
        throw new Error('AI chưa tìm được nhóm từ phù hợp.');
      }
      setAiThemeSelection({
        themeLabelVi: res.themeLabelVi,
        reasonVi: res.reasonVi,
        ids: res.selectedIds,
      });
    } catch (err) {
      setAiThemeError(
        err instanceof Error
          ? err.message
          : 'Không thể lọc chủ đề bằng AI lúc này. Đang giữ bộ từ gợi ý sẵn.',
      );
    } finally {
      setAiThemeBusy(false);
    }
  }

  useEffect(() => {
    if (initialLessonId && lessons.some((l) => l.id === initialLessonId)) {
      setSelectedLessonId(initialLessonId);
      setActiveLineIdx(0);
    }
  }, [initialLessonId, lessons]);

  useEffect(() => {
    if (lessons.length === 0) {
      setSelectedLessonId('');
      setActiveLineIdx(0);
      return;
    }
    if (!lessons.some((l) => l.id === selectedLessonId)) {
      setSelectedLessonId(lessons[0].id);
      setActiveLineIdx(0);
    }
  }, [lessons, selectedLessonId]);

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

  // Revoke previous user recording Object URL on unmount or replace
  useEffect(() => {
    return () => {
      if (userRecordingUrl) {
        URL.revokeObjectURL(userRecordingUrl);
      }
    };
  }, [userRecordingUrl]);

  // Precompute waveform-aligned word timings for the full Podcast WAV once on load (0 AI cost, ~15ms)
  useEffect(() => {
    let active = true;
    if (!persistedPodcastRecord || !currentLesson || lines.length === 0) {
      podcastAlignedCacheRef.current = null;
      return;
    }
    if (persistedPodcastRecord.lessonId !== currentLesson.id) return;

    const cacheKey = `${persistedPodcastRecord.lessonId}::${persistedPodcastRecord.createdAtMs}::${lines.length}`;
    if (podcastAlignedCacheRef.current?.key === cacheKey) return;

    void persistedPodcastRecord.blob
      .arrayBuffer()
      .then((buf) => {
        if (!active) return;
        const parsed = parseWavBuffer(new Uint8Array(buf));
        const cleanTexts = lines.map((l) => stripLeadingSpeakerLabel(l.textEn));
        const effectiveRanges =
          Array.isArray(persistedPodcastRecord.lineRanges) &&
          persistedPodcastRecord.lineRanges.length === lines.length
            ? persistedPodcastRecord.lineRanges
            : computeBatchLineSampleRanges(parsed.pcmData, cleanTexts, parsed.sampleRate);

        const totalSamples = Math.floor(parsed.pcmData.byteLength / 2);
        const lineTimings: WordTiming[][] = lines.map((line, i) => {
          const r = effectiveRanges[i];
          if (!r || parsed.bitsPerSample !== 16 || parsed.numChannels !== 1) {
            return computeWordTimings(line.textEn);
          }
          const start = Math.max(0, Math.min(totalSamples - 2, Math.floor(r.startSample)));
          const end = Math.max(start + 2, Math.min(totalSamples, Math.ceil(r.endSample)));
          const sliceBytes = parsed.pcmData.subarray(start * 2, end * 2);
          const samples = pcm16LeToFloat32(sliceBytes);
          return alignWordTimingsToPcm(line.textEn, samples, parsed.sampleRate);
        });

        podcastAlignedCacheRef.current = {
          key: cacheKey,
          sampleRate: parsed.sampleRate,
          ranges: effectiveRanges,
          lineTimings,
        };
      })
      .catch(() => {
        // Keep graceful fallback if WAV parsing fails
      });

    return () => {
      active = false;
    };
  }, [persistedPodcastRecord, currentLesson, lines]);

  // Precompute karaoke word timings & grammar breakdown for active line (0 AI cost)
  const activeWordTimings = useMemo(
    () => computeWordTimings(currentLine?.textEn || ''),
    [currentLine?.textEn],
  );
  const activeLineGrammar = useMemo(
    () => analyzeSentenceGrammar(stripLeadingSpeakerLabel(currentLine?.textEn || '')),
    [currentLine?.textEn],
  );
  const activeGrammarWordIndices = useMemo(() => {
    const set = new Set<number>();
    if (!showGrammarBreakdown) return set;
    for (const g of activeLineGrammar) {
      for (const idx of g.wordIndices) set.add(idx);
    }
    return set;
  }, [showGrammarBreakdown, activeLineGrammar]);

  // Sync karaoke highlight & active line automatically during full Podcast <audio> playback
  useEffect(() => {
    const el = fullAudioRef.current;
    if (!el || !persistedAudioUrl) return;

    let rafId: number | null = null;

    const syncFromAudioTime = () => {
      if (!el || el.paused || el.ended) return;
      const t = el.currentTime;
      const aligned = podcastAlignedCacheRef.current;
      const ranges = aligned?.ranges ?? persistedPodcastRef.current?.lineRanges;
      const sampleRate = aligned?.sampleRate || 24000;

      if (Array.isArray(ranges) && ranges.length === lines.length && lines.length > 0) {
        const samplePos = t * sampleRate;
        let matchedLine = -1;
        for (let i = 0; i < ranges.length; i++) {
          // Resolve any small ±55ms overlap pad cleanly at the midpoint between turns
          const prevMid =
            i > 0 && ranges[i - 1].endSample > ranges[i].startSample
              ? (ranges[i - 1].endSample + ranges[i].startSample) / 2
              : ranges[i].startSample;
          const nextMid =
            i < ranges.length - 1 && ranges[i].endSample > ranges[i + 1].startSample
              ? (ranges[i].endSample + ranges[i + 1].startSample) / 2
              : ranges[i].endSample;

          if (samplePos >= prevMid && samplePos <= nextMid) {
            matchedLine = i;
            break;
          }
          if (
            samplePos > nextMid &&
            (i === ranges.length - 1 || samplePos < ranges[i + 1].startSample)
          ) {
            matchedLine = i;
            break;
          }
        }
        if (matchedLine === -1 && samplePos < ranges[0].startSample) {
          matchedLine = 0;
        }
        if (matchedLine >= 0) {
          setActiveLineIdx((prev) => (prev === matchedLine ? prev : matchedLine));
          const r = ranges[matchedLine];
          const progress = Math.max(
            0,
            Math.min(0.999, (samplePos - r.startSample) / Math.max(1, r.endSample - r.startSample)),
          );
          const timings =
            aligned?.lineTimings[matchedLine] || computeWordTimings(lines[matchedLine].textEn);
          setActiveWordIdx(getActiveWordIndexAtProgress(timings, progress));
        }
      } else if (lines.length > 0 && Number.isFinite(el.duration) && el.duration > 0) {
        const idx = Math.min(
          lines.length - 1,
          Math.max(0, Math.floor((t / el.duration) * lines.length)),
        );
        const segDur = el.duration / lines.length;
        const progress = Math.max(0, Math.min(0.999, (t - idx * segDur) / segDur));
        setActiveLineIdx((prev) => (prev === idx ? prev : idx));
        const timings = computeWordTimings(lines[idx].textEn);
        setActiveWordIdx(getActiveWordIndexAtProgress(timings, progress));
      }

      rafId = requestAnimationFrame(syncFromAudioTime);
    };

    const handlePlay = () => {
      stopActiveAudio();
      setIsPlaying(false);
      setFullPodcastPlaying(true);
      if (rafId === null) rafId = requestAnimationFrame(syncFromAudioTime);
    };
    const handlePauseOrEnd = () => {
      setFullPodcastPlaying(false);
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (el.ended) setActiveWordIdx(-1);
    };

    el.addEventListener('play', handlePlay);
    el.addEventListener('pause', handlePauseOrEnd);
    el.addEventListener('ended', handlePauseOrEnd);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      el.removeEventListener('play', handlePlay);
      el.removeEventListener('pause', handlePauseOrEnd);
      el.removeEventListener('ended', handlePauseOrEnd);
    };
  }, [persistedAudioUrl, lines]);

  function stopPlayback() {
    playSessionRef.current += 1;
    setIsPlaying(false);
    setLineBuffering(false);
    setBatchLoading(false);
    setShadowCountdown(null);
    setActiveWordIdx(-1);
    setFullPodcastPlaying(false);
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
        // 2. No full Podcast yet -> batch-synthesize up to 10 uncached lines in 1 single AI call
        setBatchLoading(true);
        setLineBuffering(true);
        await ensureShadowingBatchCached(lines, idx, accent, 10);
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
            void ensureShadowingBatchCached(lines, idx + 1, accent, 10);
          }
        });
      }

      setLineBuffering(true);
      // Compute waveform-aligned karaoke timings from the cached WAV clip (~1ms, 0 AI calls)
      const cleanLineText = stripLeadingSpeakerLabel(line.textEn);
      const timingCacheKey = `${accent}::${voice}::${cleanLineText}`;
      let lineTimings = lineAlignedTimingsCacheRef.current.get(timingCacheKey);
      if (!lineTimings) {
        const cachedBlob = await getCachedLineAudioBlob(cleanLineText, voice, accent);
        if (playSessionRef.current !== sessionId) break;
        if (cachedBlob) {
          try {
            const wavBytes = new Uint8Array(await cachedBlob.arrayBuffer());
            lineTimings = alignWordTimingsToWavBytes(cleanLineText, wavBytes);
            lineAlignedTimingsCacheRef.current.set(timingCacheKey, lineTimings);
          } catch {
            lineTimings = computeWordTimings(cleanLineText);
          }
        } else {
          lineTimings = computeWordTimings(cleanLineText);
        }
      }
      if (playSessionRef.current !== sessionId) break;
      setActiveWordIdx(-1);
      const resolvedTimings = lineTimings;
      await playEnglishSpeech(cleanLineText, {
        mode: 'ai',
        voice,
        rate: playbackRateRef.current,
        accent,
        onFirstAudio: () => {
          if (playSessionRef.current === sessionId) {
            setLineBuffering(false);
          }
        },
        onProgress: (progress) => {
          if (playSessionRef.current !== sessionId) return;
          if (progress >= 1) {
            setActiveWordIdx(-1);
          } else {
            setActiveWordIdx(getActiveWordIndexAtProgress(resolvedTimings, progress));
          }
        },
      });
      if (playSessionRef.current === sessionId) {
        setLineBuffering(false);
        setActiveWordIdx(-1);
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

  async function analyzeRecordingProsody(userBlob: Blob, line: DialogueLine) {
    setProsodyBusy(true);
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;

      const voice = line.speaker === 'Alex' ? 'Puck' : 'Kore';
      const nativeBlob = await getCachedLineAudioBlob(line.textEn, voice, accent);
      if (!nativeBlob) return;

      const decodeCtx = new AudioCtx();
      try {
        const [userBuf, nativeBuf] = await Promise.all([
          decodeCtx.decodeAudioData(await userBlob.arrayBuffer()),
          decodeCtx.decodeAudioData(await nativeBlob.arrayBuffer()),
        ]);

        const userContour = extractProsodyContour(
          userBuf.getChannelData(0),
          userBuf.sampleRate,
          48,
        );
        const nativeContour = extractProsodyContour(
          nativeBuf.getChannelData(0),
          nativeBuf.sampleRate,
          48,
        );
        setProsodyReport(compareProsodyContours(nativeContour, userContour));
      } finally {
        void decodeCtx.close().catch(() => {});
      }
    } catch {
      // Gracefully skip visual prosody chart if browser cannot decode WebM/audio codec
    } finally {
      setProsodyBusy(false);
    }
  }

  async function handleStartMicRecording() {
    if (!currentLine) return;
    setShadowError(null);
    setShadowReport(null);
    setProsodyReport(null);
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
      const recordedLine = currentLine;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(audioChunksRef.current, { type: recorder.mimeType || 'audio/webm' });

        setUserRecordingUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return URL.createObjectURL(blob);
        });

        // 1. Run instant 0đ local DSP Pitch & Stress comparison vs native cached track
        void analyzeRecordingProsody(blob, recordedLine);

        // 2. Run word-by-word transcription & ending-sound alert check
        const reader = new FileReader();
        reader.onloadend = async () => {
          const base64 = String(reader.result || '');
          setScoringBusy(true);
          try {
            const report = await scoreShadowingAttempt({
              targetText: recordedLine.textEn,
              audioBase64: base64,
              mimeType: blob.type || 'audio/webm',
            });
            setShadowReport(report);
          } catch (err) {
            setShadowError(
              err instanceof Error ? err.message : 'Không thể chấm điểm AI từng từ (biểu đồ ngữ điệu phía trên vẫn sẵn sàng).',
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

  async function handleConfirmDeleteLesson(lessonId: string) {
    if (deletingLessonId) return;
    setDeletingLessonId(lessonId);
    const isDeletingCurrent = currentLesson?.id === lessonId;
    if (isDeletingCurrent) {
      stopPlayback();
      const nextLesson = lessons.find((l) => l.id !== lessonId);
      setSelectedLessonId(nextLesson?.id || '');
      setActiveLineIdx(0);
      setShadowReport(null);
      setProsodyReport(null);
      setUserRecordingUrl(null);
      setLookupWord(null);
      setLookupResult(null);
    }
    try {
      await onDeleteLesson(lessonId);
    } finally {
      setDeletingLessonId(null);
      setConfirmDeleteLessonId(null);
    }
  }

  const targetTermsLower = currentLesson
    ? currentLesson.targetTerms.map((t) => t.toLowerCase())
    : [];

  return (
    <div className="space-y-8 pb-20 md:pb-12">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-sky-700 mb-1.5">
            Phòng Luyện Nghe & Shadowing Phụ Đề Song Ngữ
          </p>
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-slate-950">
            {currentLesson ? currentLesson.title : 'Chưa có bài luyện nghe'}
          </h1>
          {currentLesson ? (
            <>
              <p className="text-xs text-slate-500 mt-1">
                {currentLesson.level} · {currentLesson.topic} · {lines.length} câu thoại · Nhấn vào bất kỳ từ nào trên phụ đề để tra & lưu SRS
              </p>
              {currentLesson.summaryVi && (
                <p className="text-xs text-slate-600 mt-1 max-w-[760px] leading-relaxed">
                  {currentLesson.summaryVi}
                </p>
              )}
            </>
          ) : (
            <p className="text-xs text-slate-500 mt-1">
              Quét ảnh bảng lớp hoặc dùng AI tạo một tập Podcast hội thoại mới để bắt đầu luyện shadowing.
            </p>
          )}
        </div>

        <div className="flex items-center gap-2 self-start shrink-0">
          {currentLesson && (
            confirmDeleteLessonId === currentLesson.id ? (
              <div className="inline-flex items-center gap-1.5 px-2.5 py-2 rounded-lg border border-rose-200 bg-rose-50 text-xs">
                <span className="font-medium text-rose-800 whitespace-nowrap">
                  Xóa bài này?
                </span>
                <button
                  type="button"
                  disabled={deletingLessonId === currentLesson.id}
                  onClick={() => void handleConfirmDeleteLesson(currentLesson.id)}
                  className="px-2 py-0.5 font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded transition-colors disabled:opacity-50 whitespace-nowrap"
                >
                  {deletingLessonId === currentLesson.id ? 'Đang xóa...' : 'Xóa'}
                </button>
                <button
                  type="button"
                  disabled={deletingLessonId === currentLesson.id}
                  onClick={() => setConfirmDeleteLessonId(null)}
                  className="px-1.5 py-0.5 font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap"
                >
                  Hủy
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDeleteLessonId(currentLesson.id)}
                className="inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium text-slate-600 hover:text-rose-700 border border-slate-200 hover:border-rose-200 bg-white rounded-lg transition-colors whitespace-nowrap"
                aria-label={`Xóa bài shadowing ${currentLesson.title}`}
              >
                <Trash2 className="w-3.5 h-3.5" />
                Xóa bài
              </button>
            )
          )}

          <button
            type="button"
            onClick={() => setShowGenerator((prev) => !prev)}
            className="inline-flex items-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors whitespace-nowrap"
          >
            <Sparkles className="w-3.5 h-3.5" />
            {showGenerator ? 'Đóng khung tạo bài' : 'AI tạo tập Shadowing mới'}
          </button>
        </div>
      </div>

      {/* Optional AI Episode & Server-Owned Podcast Generator Drawer */}
      {showGenerator && (
        <form
          onSubmit={handleGenerateEpisode}
          className="bg-white border border-slate-200 rounded-xl p-6 space-y-5"
        >
          <div className="space-y-1">
            <h2 className="font-display text-base font-semibold text-slate-950">
              AI tự viết kịch bản & thu âm Podcast theo cụm từ cùng chủ đề
            </h2>
            <p className="text-xs text-slate-500">
              Tự chọn số lượng từ (3–30 từ) và thời lượng sẽ tự ràng buộc tương ứng: 3–8 từ (~1 phút) · 9–15 từ (~3 phút) · 16–30 từ (5 phút+).
            </p>
          </div>

          {/* Linked Word Count Slider + Quick Picks */}
          <div className="space-y-2.5 p-4 bg-slate-50 border border-slate-200 rounded-lg">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="gen-word-count" className="text-xs font-medium text-slate-700">
                Số lượng từ mục tiêu trong bài
              </label>
              <span className="font-mono text-xs font-semibold text-sky-700 tabular-nums">
                {genWordCount} từ · ~{resolveTargetLinesForWordCount(genDuration, genWordCount)} câu thoại · {PODCAST_PRESETS[genDuration].approxMinutesLabel}
              </span>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center gap-3">
              <input
                id="gen-word-count"
                type="range"
                min={3}
                max={30}
                step={1}
                value={genWordCount}
                onChange={(e) => handleSelectWordCount(Number(e.target.value))}
                className="flex-1 accent-sky-600 cursor-pointer"
              />
              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {[5, 6, 10, 15, 20, 30].map((presetNum) => {
                  const active = genWordCount === presetNum;
                  return (
                    <button
                      key={presetNum}
                      type="button"
                      onClick={() => handleSelectWordCount(presetNum)}
                      className={`px-2.5 py-1 font-mono text-[11px] font-medium rounded-md border transition-colors tabular-nums ${
                        active
                          ? 'bg-sky-600 text-white border-sky-600'
                          : 'bg-white text-slate-700 border-slate-200 hover:border-sky-300'
                      }`}
                    >
                      {presetNum}
                    </button>
                  );
                })}
              </div>
            </div>

            {vocab.length < genWordCount && vocab.length > 0 && (
              <p className="text-[11px] text-amber-800">
                Kho hiện có {vocab.length} từ — AI sẽ dùng toàn bộ {vocab.length} từ sẵn có.
              </p>
            )}
          </div>

          {/* Podcast Duration Selector (1m / 3m / 5m+) linked bidirectionally with Word Count */}
          <div className="space-y-2">
            <span className="block text-xs font-medium text-slate-700">
              Thời lượng Podcast 2 giọng AI (tự động khớp theo số từ)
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
                    onClick={() => handleSelectDurationPreset(presetKey)}
                    className={`text-left px-3.5 py-2.5 rounded-lg border transition-colors ${
                      selected
                        ? 'bg-sky-50 border-sky-600 text-slate-950'
                        : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-white'
                    }`}
                  >
                    <p className="text-xs font-semibold">{cfg.labelVi}</p>
                    <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                      {cfg.vocabCountLabelVi} · ~{cfg.targetLines}+ lượt thoại
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Thematic Word Preview + Local Cluster Switch + Optional Ultra-Light AI Filter */}
          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="font-medium text-slate-800 tabular-nums">
                  {srsPodcastPick.selected.length} từ đã gom
                  {srsPodcastPick.dueCount > 0 ? ` (${srsPodcastPick.dueCount} đến hạn SRS)` : ''}
                </span>
                <span aria-hidden="true" className="text-slate-300">·</span>
                <span className={`font-medium ${srsPodcastPick.isAiPicked ? 'text-sky-700' : 'text-emerald-700'}`}>
                  {srsPodcastPick.themeLabelVi}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setAiThemeSelection(null);
                    setAiThemeError(null);
                    setSrsRollSeed((s) => s + 1);
                  }}
                  disabled={vocab.length <= 1}
                  className="inline-flex items-center gap-1 font-medium text-slate-700 hover:text-slate-950 hover:underline disabled:opacity-40 whitespace-nowrap"
                >
                  <RefreshCw className="w-3 h-3" />
                  Đổi cụm chủ đề
                </button>
                <button
                  type="button"
                  onClick={() => void handleFilterThemeWithAi()}
                  disabled={vocab.length < 3 || aiThemeBusy}
                  className="inline-flex items-center gap-1 font-medium text-sky-700 hover:underline disabled:opacity-40 whitespace-nowrap"
                >
                  {aiThemeBusy ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Sparkles className="w-3 h-3" />
                  )}
                  {aiThemeBusy ? 'Đang lọc...' : 'AI lọc chủ đề'}
                </button>
              </div>
            </div>

            {srsPodcastPick.reasonVi && (
              <p className="text-[11px] text-sky-800">{srsPodcastPick.reasonVi}</p>
            )}
            {aiThemeError && (
              <p className="text-[11px] text-amber-800">{aiThemeError}</p>
            )}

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
      {!currentLesson || !currentLine ? (
        <div className="space-y-6">
          <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-3">
            <p className="text-sm font-medium text-slate-800">
              {lessons.length === 0
                ? 'Danh sách bài shadowing đang trống.'
                : 'Bài nghe này chưa có câu thoại nào.'}
            </p>
            <p className="text-xs text-slate-500">
              Hãy quét ảnh bảng lớp ở mục Quét ảnh hoặc nhấn nút bên dưới để tạo tập hội thoại AI mới.
            </p>
            {!showGenerator && (
              <button
                type="button"
                onClick={() => setShowGenerator(true)}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors"
              >
                <Sparkles className="w-3.5 h-3.5" />
                AI tạo tập Shadowing mới
              </button>
            )}
          </div>
          {lessons.length > 0 && (
            <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
              <h2 className="font-display text-base font-semibold text-slate-950">
                Danh sách bài nghe của bạn
              </h2>
              <div className="divide-y divide-slate-100">
                {lessons.map((lesson) => {
                  const isConfirming = confirmDeleteLessonId === lesson.id;
                  const isDeleting = deletingLessonId === lesson.id;
                  return (
                    <div
                      key={lesson.id}
                      className="flex items-center justify-between gap-2 py-2.5"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          stopPlayback();
                          setSelectedLessonId(lesson.id);
                          setActiveLineIdx(0);
                          setConfirmDeleteLessonId(null);
                        }}
                        className="flex-1 min-w-0 text-left px-2 py-1 rounded-lg hover:bg-slate-50 transition-colors"
                      >
                        <p className="text-sm font-semibold text-slate-900 truncate">
                          {lesson.title}
                        </p>
                        <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                          {lesson.level} · {lesson.topic} · {lesson.dialogueLines.length} câu
                        </p>
                      </button>
                      {isConfirming ? (
                        <div className="flex items-center gap-1 shrink-0 text-xs">
                          <button
                            type="button"
                            disabled={isDeleting}
                            onClick={() => void handleConfirmDeleteLesson(lesson.id)}
                            className="px-2 py-1 font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded transition-colors disabled:opacity-50 whitespace-nowrap"
                          >
                            {isDeleting ? '...' : 'Xóa'}
                          </button>
                          <button
                            type="button"
                            disabled={isDeleting}
                            onClick={() => setConfirmDeleteLessonId(null)}
                            className="px-1.5 py-1 text-slate-500 hover:text-slate-900 whitespace-nowrap"
                          >
                            Hủy
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteLessonId(lesson.id)}
                          aria-label={`Xóa bài nghe ${lesson.title}`}
                          className="p-2 text-slate-400 hover:text-rose-600 rounded-lg transition-colors shrink-0"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      ) : (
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
                  isPlaying || fullPodcastPlaying ? 'animate-ken-burns' : ''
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
                          isPlaying || fullPodcastPlaying ? 'animate-wave-bar' : 'h-1.5 opacity-40'
                        }`}
                        style={{
                          height: isPlaying || fullPodcastPlaying ? '16px' : '6px',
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

              {/* Bottom Overlay: Dual-Layer Karaoke Interactive Subtitles */}
              <div className="absolute bottom-0 left-0 right-0 p-5 sm:p-6 text-white space-y-2.5">
                <p className="font-mono text-xs text-sky-300">
                  Trọng tâm IPA: {currentLine.ipaFocus}
                </p>

                {/* Tappable English Words (Karaoke Sync + Grammar Highlight + Shadow-to-Deck) */}
                <div
                  className="flex flex-wrap gap-x-1.5 gap-y-1 text-lg sm:text-xl font-medium leading-snug"
                  aria-label="Phụ đề tiếng Anh tương tác karaoke"
                >
                  {activeWordTimings.map((wt) => {
                    const cleanLower = wt.clean.toLowerCase();
                    const isTarget = targetTermsLower.some(
                      (t) => t === cleanLower || t.split(' ').includes(cleanLower),
                    );
                    const isKaraokeActive = activeWordIdx === wt.index;
                    const isKaraokePassed = activeWordIdx > wt.index && activeWordIdx >= 0;
                    const isGrammarToken = activeGrammarWordIndices.has(wt.index);

                    let tokenCls = 'text-white';
                    if (isKaraokeActive) {
                      tokenCls =
                        'bg-sky-400 text-slate-950 font-semibold shadow-sm -translate-y-0.5';
                    } else if (isTarget) {
                      tokenCls =
                        'text-amber-300 underline decoration-amber-300/70 underline-offset-4 font-semibold';
                    } else if (isGrammarToken) {
                      tokenCls =
                        'text-emerald-200 underline decoration-emerald-300/80 decoration-2 underline-offset-4';
                    } else if (isKaraokePassed) {
                      tokenCls = 'text-sky-100';
                    } else if (activeWordIdx >= 0) {
                      tokenCls = 'text-white/65';
                    }

                    return (
                      <button
                        key={`${currentLine.id}-${wt.index}`}
                        type="button"
                        onClick={() => handleTapWord(wt.token)}
                        className={`rounded-md px-1 py-0.5 transition-all duration-100 hover:bg-sky-500/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 ${tokenCls}`}
                      >
                        {wt.token}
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
                          ? 'Đang tải lô 10 câu AI...'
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

                  <button
                    type="button"
                    onClick={() => setShowGrammarBreakdown((v) => !v)}
                    aria-pressed={showGrammarBreakdown}
                    className={`inline-flex items-center gap-1.5 font-medium transition-colors whitespace-nowrap ${
                      showGrammarBreakdown
                        ? 'text-emerald-700'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    <BookOpen className="w-3.5 h-3.5" />
                    Ngữ pháp: {showGrammarBreakdown ? 'Hiện' : 'Ẩn'}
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

              {/* Grammar Breakdown Panel (Intermediate sentence structures & daily communication intent) */}
              {showGrammarBreakdown && (
                <div className="pt-3 border-t border-slate-100 space-y-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <p className="text-xs font-semibold text-emerald-800">
                      Cấu trúc ngữ pháp & giao tiếp · Câu {activeLineIdx + 1}
                    </p>
                    <span className="text-[11px] text-slate-500">
                      Cụm gạch chân xanh lá trên phụ đề
                    </span>
                  </div>

                  {activeLineGrammar.length > 0 ? (
                    <div className="divide-y divide-slate-100">
                      {activeLineGrammar.map((item) => (
                        <div key={item.id} className="py-2 first:pt-0 last:pb-0 space-y-0.5">
                          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
                            <span className="font-semibold text-slate-900">
                              {item.patternNameVi}
                            </span>
                            <span className="text-slate-300" aria-hidden="true">·</span>
                            <span className="font-mono text-[11px] text-emerald-700">
                              "{item.matchedText}"
                            </span>
                            <span className="text-slate-300" aria-hidden="true">·</span>
                            <span className="text-slate-500">{item.commIntentVi}</span>
                          </div>
                          <p className="font-mono text-[11px] text-slate-600">
                            {item.formula}
                          </p>
                          <p className="text-xs text-slate-600 leading-relaxed">
                            {item.usageVi}
                          </p>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500">
                      Câu giao tiếp ngắn tự nhiên — chú ý ngữ điệu và nối âm. Chọn các câu dài hơn trong kịch bản để xem cấu trúc nổi bật.
                    </p>
                  )}

                  {currentLesson.grammarNotes && currentLesson.grammarNotes.length > 0 && (
                    <div className="pt-2 border-t border-slate-100 space-y-1">
                      <p className="text-[11px] font-medium text-slate-500">
                        Ghi chú ngữ pháp của cả bài:
                      </p>
                      {currentLesson.grammarNotes.slice(0, 3).map((note, nIdx) => (
                        <p key={nIdx} className="text-xs text-slate-600 leading-relaxed">
                          • {note}
                        </p>
                      ))}
                    </div>
                  )}
                </div>
              )}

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
            <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
              {/* Top Row: Source Kicker + Word Lockup on Left, Save CTA + Close on Right */}
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <p className="text-xs font-medium text-sky-700">
                    Tra nhanh từ phụ đề ·{' '}
                    {lookupResult?.source === 'vault'
                      ? 'Trong Kho SRS'
                      : lookupResult?.source === 'ai'
                        ? 'Phân tích ngữ cảnh AI'
                        : 'Từ điển miễn phí · 0đ'}
                  </p>
                  {lookupLoading ? (
                    <div className="flex items-center gap-2 text-sm text-slate-600 pt-1">
                      <Loader2 className="w-4 h-4 animate-spin text-sky-600" />
                      Đang tra từ điển miễn phí cho "{lookupWord}"...
                    </div>
                  ) : lookupResult ? (
                    <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
                      <h3 className="font-display text-2xl font-bold text-slate-950 tracking-tight">
                        {lookupResult.term}
                      </h3>
                      <span className="font-mono text-sm text-slate-500">
                        {lookupResult.ipa}
                      </span>
                      <span className="text-xs text-slate-300" aria-hidden="true">
                        ·
                      </span>
                      <span className="text-xs font-medium text-slate-500">
                        {lookupResult.partOfSpeech}
                      </span>
                    </div>
                  ) : null}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {lookupResult && (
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
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      lookupReqIdRef.current += 1;
                      setLookupWord(null);
                      setLookupResult(null);
                      setLookupLoading(false);
                      setLookupAiUpgradeBusy(false);
                      setLookupAiUpgradeError(null);
                    }}
                    aria-label="Đóng khung tra từ"
                    className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition-colors shrink-0"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Full-Width Meaning, Example & Pronunciation Body */}
              {!lookupLoading && lookupResult && (
                <>
                  <div className="space-y-3 pt-3 border-t border-slate-100">
                    <div className="space-y-1">
                      <p className="text-[15px] font-semibold text-slate-900 leading-relaxed">
                        {lookupResult.meaningVi}
                      </p>
                      {lookupResult.definitionEn && (
                        <p className="text-xs text-slate-500 leading-relaxed">
                          {lookupResult.definitionEn}
                        </p>
                      )}
                    </div>

                    {lookupResult.exampleEn && (
                      <div className="space-y-0.5 text-sm leading-relaxed">
                        <p className="text-slate-700">
                          <span className="text-xs font-medium text-slate-400 mr-1.5">
                            Ví dụ
                          </span>
                          "{lookupResult.exampleEn}"
                        </p>
                        {lookupResult.exampleVi && (
                          <p className="text-xs text-slate-500">
                            {lookupResult.exampleVi}
                          </p>
                        )}
                      </div>
                    )}

                    {lookupResult.collocations.length > 0 && (
                      <p className="text-xs text-slate-600 leading-relaxed">
                        <span className="font-medium text-slate-500 mr-1.5">
                          Từ liên quan:
                        </span>
                        {lookupResult.collocations.join(' · ')}
                      </p>
                    )}

                    <p className="text-xs text-amber-800 leading-relaxed">
                      <span className="font-semibold">Mẹo phát âm:</span>{' '}
                      {lookupResult.pronunciationTip}
                    </p>

                    {lookupAiUpgradeError && (
                      <p className="text-xs text-rose-700">{lookupAiUpgradeError}</p>
                    )}
                  </div>

                  {/* Bottom Action Bar: Pronunciation on Left, Optional AI Context on Right */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100">
                    <div className="flex flex-wrap items-center gap-2">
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
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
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
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-sky-700 hover:bg-sky-50 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                      >
                        {lookupAiLoading ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-600" />
                        ) : (
                          <Sparkles className="w-3.5 h-3.5" />
                        )}
                        Nghe AI
                      </button>
                    </div>

                    {lookupResult.source !== 'ai' && (
                      <button
                        type="button"
                        disabled={lookupAiUpgradeBusy}
                        onClick={() => void handleUpgradeLookupWithAi()}
                        title="Dùng AI giải thích sâu nghĩa của từ trong đúng câu thoại này"
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 hover:border-sky-300 hover:text-sky-700 hover:bg-sky-50 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                      >
                        {lookupAiUpgradeBusy ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-600" />
                        ) : (
                          <Sparkles className="w-3.5 h-3.5" />
                        )}
                        Giải thích ngữ cảnh (AI)
                      </button>
                    )}
                  </div>
                </>
              )}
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

            {/* Playback user's own recording side-by-side */}
            {userRecordingUrl && (
              <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-100">
                <div className="flex items-center gap-2 text-xs text-slate-600">
                  <span className="font-medium text-slate-800">Bản ghi âm của bạn</span>
                  <audio controls src={userRecordingUrl} className="h-8 max-w-[240px]" />
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const voice = currentLine.speaker === 'Alex' ? 'Puck' : 'Kore';
                    void playEnglishSpeech(currentLine.textEn, {
                      mode: 'ai',
                      voice,
                      accent,
                    });
                  }}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-700 hover:underline whitespace-nowrap"
                >
                  <Volume2 className="w-3.5 h-3.5" />
                  Nghe đối chiếu bản gốc
                </button>
              </div>
            )}

            {/* Instant Local DSP Pitch & Stress Visual Feedback */}
            {prosodyBusy && (
              <p className="text-xs text-slate-500 flex items-center gap-2">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-600" />
                Đang phân tích đường cao độ & trọng âm...
              </p>
            )}
            {prosodyReport && <PitchStressChart report={prosodyReport} />}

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
                      {stripLeadingSpeakerLabel(line.textEn)}
                    </p>
                    {showViSub && (
                      <p className="text-xs text-slate-500 mt-1">{line.textVi}</p>
                    )}
                    {showGrammarBreakdown && (() => {
                      const lineGrammar = analyzeSentenceGrammar(stripLeadingSpeakerLabel(line.textEn));
                      if (lineGrammar.length === 0) return null;
                      return (
                        <p className="text-[11px] text-emerald-700 mt-1">
                          {lineGrammar.map((g) => g.patternNameVi).join(' · ')}
                        </p>
                      );
                    })()}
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
                const isConfirming = confirmDeleteLessonId === lesson.id;
                const isDeleting = deletingLessonId === lesson.id;
                return (
                  <div
                    key={lesson.id}
                    className={`flex items-center justify-between gap-2 py-2.5 px-2.5 rounded-lg transition-colors ${
                      isSelected ? 'bg-slate-100' : 'hover:bg-slate-50'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        stopPlayback();
                        setSelectedLessonId(lesson.id);
                        setActiveLineIdx(0);
                        setShadowReport(null);
                        setConfirmDeleteLessonId(null);
                      }}
                      className="flex-1 min-w-0 text-left"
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

                    {isConfirming ? (
                      <div className="flex items-center gap-1 shrink-0 text-xs">
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => void handleConfirmDeleteLesson(lesson.id)}
                          className="px-2 py-1 font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded transition-colors disabled:opacity-50 whitespace-nowrap"
                        >
                          {isDeleting ? '...' : 'Xóa'}
                        </button>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => setConfirmDeleteLessonId(null)}
                          className="px-1.5 py-1 text-slate-500 hover:text-slate-900 whitespace-nowrap"
                        >
                          Hủy
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteLessonId(lesson.id)}
                        aria-label={`Xóa bài nghe ${lesson.title}`}
                        title="Xóa bài shadowing"
                        className="p-2 text-slate-400 hover:text-rose-600 rounded-lg transition-colors shrink-0"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        </aside>
      </div>
      )}
    </div>
  );
};
