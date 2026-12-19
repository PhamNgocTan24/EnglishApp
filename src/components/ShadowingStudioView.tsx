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
import { lookupWordWithAi, scoreShadowingAttempt } from '../lib/aiApi';
import { playEnglishSpeech, stopActiveAudio } from '../lib/audioPlayer';
import {
  loadPodcastAudioFromDb,
  type StoredPodcastMeta,
} from '../lib/podcastAudioStore';
import {
  PODCAST_PRESETS,
  type PodcastDurationPreset,
} from '../utils/wavConcat';
import { scoreShadowAttempt } from '../utils/shadowScoring';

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
    topic: string;
    level: CefrLevel;
    sceneKey: SceneKey;
    durationPreset: PodcastDurationPreset;
    synthesizeAudio: boolean;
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
  const [activeLineIdx, setActiveLineIdx] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1.0);
  const [showViSub, setShowViSub] = useState(true);
  const [autoPauseShadow, setAutoPauseShadow] = useState(true);
  const [loopCurrentLine, setLoopCurrentLine] = useState(false);
  const [shadowCountdown, setShadowCountdown] = useState<number | null>(null);

  // Persisted offline multi-speaker Podcast audio (loaded automatically from IndexedDB)
  const [persistedAudioUrl, setPersistedAudioUrl] = useState<string | null>(null);
  const [persistedAudioMeta, setPersistedAudioMeta] = useState<StoredPodcastMeta | null>(null);
  const fullAudioRef = useRef<HTMLAudioElement | null>(null);

  // Tap-to-lookup word (Shadow-to-Deck)
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupWord, setLookupWord] = useState<string | null>(null);
  const [lookupResult, setLookupResult] = useState<{
    term: string;
    ipa: string;
    partOfSpeech: string;
    meaningVi: string;
    exampleEn: string;
    exampleVi: string;
    collocations: string[];
    pronunciationTip: string;
    alreadyInVault?: boolean;
  } | null>(null);
  const [lookupSaved, setLookupSaved] = useState(false);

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
  const [genTopic, setGenTopic] = useState('Thảo luận dự án & thuyết trình');
  const [genLevel, setGenLevel] = useState<CefrLevel>('B1');
  const [genScene, setGenScene] = useState<SceneKey>('office');
  const [genDuration, setGenDuration] = useState<PodcastDurationPreset>('1m');
  const [genWithAudio, setGenWithAudio] = useState(true);

  const playSessionRef = useRef(0);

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
      return;
    }

    void loadPodcastAudioFromDb(targetLessonId).then((record) => {
      if (!active) return;
      if (record && record.blob) {
        objectUrl = URL.createObjectURL(record.blob);
        setPersistedAudioUrl(objectUrl);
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
  const currentLine = lines[activeLineIdx] || lines[0] || null;
  const sceneMeta = SCENE_IMAGES[currentLesson?.sceneKey || 'office'] || SCENE_IMAGES.office;
  const isSynthesizingCurrentLesson =
    Boolean(currentLesson) && audioGenLessonId === currentLesson.id;

  function stopPlayback() {
    playSessionRef.current += 1;
    setIsPlaying(false);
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

      await playEnglishSpeech(line.textEn, {
        voice,
        rate: playbackRate,
      });

      if (playSessionRef.current !== sessionId) break;

      if (autoPauseShadow) {
        // Pause 3 seconds for learner to shadow aloud
        for (let sec = 3; sec >= 1; sec--) {
          if (playSessionRef.current !== sessionId) break;
          setShadowCountdown(sec);
          await new Promise((r) => setTimeout(r, 1000));
        }
        setShadowCountdown(null);
        if (playSessionRef.current !== sessionId) break;
      }

      if (loopCurrentLine) {
        continue;
      }
      idx += 1;
    }

    if (playSessionRef.current === sessionId) {
      setIsPlaying(false);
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
    setLookupWord(clean);
    setLookupSaved(false);

    // Check local vault first for instant zero-latency definition
    const existing = vocab.find(
      (v) =>
        v.term.toLowerCase() === clean.toLowerCase() ||
        v.term.toLowerCase().includes(clean.toLowerCase()),
    );
    if (existing) {
      setLookupResult({
        term: existing.term,
        ipa: existing.ipa,
        partOfSpeech: existing.partOfSpeech,
        meaningVi: existing.meaningVi,
        exampleEn: existing.exampleEn,
        exampleVi: existing.exampleVi,
        collocations: existing.collocations,
        pronunciationTip: existing.pronunciationTip,
        alreadyInVault: true,
      });
      return;
    }

    setLookupLoading(true);
    setLookupResult(null);
    try {
      const data = await lookupWordWithAi({
        word: clean,
        contextSentence: currentLine?.textEn,
      });
      setLookupResult({ ...data, alreadyInVault: false });
    } catch {
      setLookupResult({
        term: clean,
        ipa: '/.../',
        partOfSpeech: 'word',
        meaningVi: `Từ xuất hiện trong câu: "${currentLine?.textVi || ''}"`,
        exampleEn: currentLine?.textEn || '',
        exampleVi: currentLine?.textVi || '',
        collocations: [],
        pronunciationTip: 'Chú ý bật rõ âm cuối khi đọc nối câu.',
        alreadyInVault: false,
      });
    } finally {
      setLookupLoading(false);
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
    const created = await onGenerateEpisode({
      topic: genTopic.trim() || 'Workplace & Daily English',
      level: genLevel,
      sceneKey: genScene,
      durationPreset: genDuration,
      synthesizeAudio: genWithAudio,
    });
    if (created) {
      setSelectedLessonId(created.id);
      setActiveLineIdx(0);
      setShowGenerator(false);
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
            {currentLesson.level} · {sceneMeta.location} · {lines.length} câu thoại · Nhấn vào bất kỳ từ nào trên phụ đề để tra & lưu SRS
          </p>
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
              AI trên máy chủ tự viết kịch bản & thu âm Podcast từ {Math.min(10, vocab.length)} từ vựng gần nhất
            </h2>
            <p className="text-xs text-slate-500">
              Toàn bộ kịch bản và ghép giọng Alex + Maya được xử lý trực tiếp trên server, sau đó lưu tự động vào bộ nhớ máy để bạn nghe lại sau khi F5.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label htmlFor="gen-topic" className="block text-xs font-medium text-slate-700 mb-1">
                Tình huống hội thoại
              </label>
              <input
                id="gen-topic"
                type="text"
                value={genTopic}
                onChange={(e) => setGenTopic(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-slate-50 border border-slate-300 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
            </div>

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
                      {cfg.targetLines} lượt thoại · tự động chia đoạn nối mượt
                    </p>
                  </button>
                );
              })}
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
                disabled={episodeGenBusy}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors disabled:opacity-60 whitespace-nowrap"
              >
                {episodeGenBusy ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    Đang tạo Podcast trên server...
                  </>
                ) : genWithAudio ? (
                  `Tạo tập Podcast ${PODCAST_PRESETS[genDuration].approxMinutesLabel}`
                ) : (
                  'Chỉ tạo kịch bản thoại'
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
                        <Pause className="w-4 h-4" />
                        Tạm dừng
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

                {/* Speed Segmented Control */}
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

          {/* Tap-to-Lookup Dictionary Card (Shadow-to-Deck) */}
          {(lookupWord || lookupLoading) && (
            <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <p className="text-xs font-medium text-sky-700 mb-0.5">
                    Tra nhanh từ phụ đề · Shadow-to-Deck
                  </p>
                  {lookupLoading ? (
                    <div className="flex items-center gap-2 text-sm text-slate-600 py-2">
                      <Loader2 className="w-4 h-4 animate-spin text-sky-600" />
                      Đang tra cứu từ "{lookupWord}"...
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
                      <p className="text-xs text-amber-800">
                        Mẹo phát âm: {lookupResult.pronunciationTip}
                      </p>
                    </div>
                  ) : null}
                </div>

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
            <div className="flex items-baseline justify-between gap-2 pb-3 border-b border-slate-100">
              <h2 className="font-display text-base font-semibold text-slate-950">
                Kịch bản thoại từng câu
              </h2>
              <span className="text-xs text-slate-500 font-mono tabular-nums">
                {lines.length} câu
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
                      stopPlayback();
                      setActiveLineIdx(idx);
                      setShadowReport(null);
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
