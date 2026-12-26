import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Eye,
  Loader2,
  Mic,
  Pencil,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { ShadowScoreReport, SrsRating, VocabItem } from '../types/learning';
import {
  calculateNextReview,
  formatIntervalVi,
  getDueVocab,
  SRS_LEVEL_LABELS,
} from '../utils/srsEngine';
import { buildVoicemailPromptForVocab } from '../utils/grammarAnalyzer';
import { scoreShadowingAttempt } from '../lib/aiApi';
import { playEnglishSpeech } from '../lib/audioPlayer';
import { AccentToggle } from './AccentToggle';
import { VocabEditForm, type VocabEditableFields } from './VocabEditForm';

interface SrsReviewViewProps {
  vocab: VocabItem[];
  onRateVocab: (vocabId: string, rating: SrsRating) => void;
  onUpdateVocab: (vocabId: string, updated: VocabEditableFields) => Promise<void>;
  onDeleteVocab: (vocabId: string) => void;
  onGoToPractice: () => void;
}

type ReviewMode = 'flashcard' | 'typing' | 'voicemail';

export const SrsReviewView: React.FC<SrsReviewViewProps> = ({
  vocab,
  onRateVocab,
  onUpdateVocab,
  onDeleteVocab,
  onGoToPractice,
}) => {
  const [mode, setMode] = useState<ReviewMode>('flashcard');
  const [practiceAllOverride, setPracticeAllOverride] = useState(false);
  const [sessionReviewed, setSessionReviewed] = useState(0);
  const [sessionIndex, setSessionIndex] = useState(0);
  const [revealed, setRevealed] = useState(false);
  const [typedInput, setTypedInput] = useState('');
  const [typingChecked, setTypingChecked] = useState<'idle' | 'correct' | 'wrong'>('idle');
  const [speaking, setSpeaking] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [autoPronounce, setAutoPronounce] = useState(true);
  const [isEditingCard, setIsEditingCard] = useState(false);
  const [confirmDeleteCard, setConfirmDeleteCard] = useState(false);
  const lastAutoSpokenKeyRef = useRef<string | null>(null);

  // Voicemail speaking challenge state
  const [vmRecording, setVmRecording] = useState(false);
  const [vmElapsedSec, setVmElapsedSec] = useState(0);
  const [vmLevel, setVmLevel] = useState(0);
  const [vmAudioUrl, setVmAudioUrl] = useState<string | null>(null);
  const [vmBlob, setVmBlob] = useState<Blob | null>(null);
  const [vmError, setVmError] = useState<string | null>(null);
  const [vmChecking, setVmChecking] = useState(false);
  const [vmReport, setVmReport] = useState<ShadowScoreReport | null>(null);
  const vmRecorderRef = useRef<MediaRecorder | null>(null);
  const vmChunksRef = useRef<Blob[]>([]);
  const vmTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const vmRafRef = useRef<number | null>(null);
  const vmAudioCtxRef = useRef<AudioContext | null>(null);

  const dueQueue = useMemo(() => getDueVocab(vocab, Date.now()), [vocab]);
  const activeQueue = practiceAllOverride ? vocab : dueQueue;
  const currentCard = activeQueue[sessionIndex % Math.max(activeQueue.length, 1)] || null;

  const voicemailPrompt = useMemo(
    () => (currentCard ? buildVoicemailPromptForVocab(currentCard) : null),
    [currentCard],
  );

  const intervalPreviews = useMemo(() => {
    if (!currentCard) return null;
    const now = Date.now();
    return {
      again: formatIntervalVi(calculateNextReview(currentCard, 'again', now).intervalMinutes),
      hard: formatIntervalVi(calculateNextReview(currentCard, 'hard', now).intervalMinutes),
      good: formatIntervalVi(calculateNextReview(currentCard, 'good', now).intervalMinutes),
      easy: formatIntervalVi(calculateNextReview(currentCard, 'easy', now).intervalMinutes),
    };
  }, [currentCard]);

  function stopVoicemailTimers() {
    if (vmTimerRef.current) {
      clearInterval(vmTimerRef.current);
      vmTimerRef.current = null;
    }
    if (vmRafRef.current !== null) {
      cancelAnimationFrame(vmRafRef.current);
      vmRafRef.current = null;
    }
    if (vmAudioCtxRef.current) {
      void vmAudioCtxRef.current.close().catch(() => {});
      vmAudioCtxRef.current = null;
    }
    setVmLevel(0);
  }

  function resetVoicemailState() {
    if (vmRecorderRef.current && vmRecorderRef.current.state !== 'inactive') {
      vmRecorderRef.current.stop();
    }
    stopVoicemailTimers();
    setVmRecording(false);
    setVmElapsedSec(0);
    setVmError(null);
    setVmReport(null);
    setVmBlob(null);
    setVmAudioUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });
  }

  useEffect(() => {
    return () => {
      stopVoicemailTimers();
      if (vmRecorderRef.current && vmRecorderRef.current.state !== 'inactive') {
        vmRecorderRef.current.stop();
      }
    };
  }, []);

  useEffect(() => {
    return () => {
      if (vmAudioUrl) URL.revokeObjectURL(vmAudioUrl);
    };
  }, [vmAudioUrl]);

  // Reset inline edit & delete confirmation whenever the active card changes
  useEffect(() => {
    setIsEditingCard(false);
    setConfirmDeleteCard(false);
  }, [currentCard?.id]);

  // Automatically pronounce the target word right as it appears (skip typing prompt until revealed)
  useEffect(() => {
    if (!autoPronounce || !currentCard || isEditingCard) return;
    if (mode === 'typing' && !revealed) return;
    const speakKey = `${currentCard.id}:${currentCard.term}:${mode}:${mode === 'typing' ? revealed : 'front'}`;
    if (lastAutoSpokenKeyRef.current === speakKey) return;
    lastAutoSpokenKeyRef.current = speakKey;

    const timer = window.setTimeout(() => {
      void handleSpeak(currentCard.term, 'fast');
    }, 120);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPronounce, currentCard?.id, currentCard?.term, mode, revealed, isEditingCard]);

  async function handleStartVoicemailRecording() {
    setVmError(null);
    setVmReport(null);
    setVmBlob(null);
    setVmAudioUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev);
      return null;
    });

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setVmError(
        'Trình duyệt chưa hỗ trợ micro trực tiếp. Bạn vẫn có thể luyện nói thành tiếng theo gợi ý phía trên rồi lật thẻ.',
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      vmChunksRef.current = [];

      // Live mic level bar using Web Audio AnalyserNode
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        const ctx = new AudioCtx();
        vmAudioCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        source.connect(analyser);
        const buf = new Uint8Array(analyser.frequencyBinCount);
        const sampleLevel = () => {
          analyser.getByteFrequencyData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) sum += buf[i];
          const avg = sum / Math.max(1, buf.length);
          setVmLevel(Math.min(100, Math.round((avg / 110) * 100)));
          vmRafRef.current = requestAnimationFrame(sampleLevel);
        };
        vmRafRef.current = requestAnimationFrame(sampleLevel);
      }

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) vmChunksRef.current.push(ev.data);
      };

      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        stopVoicemailTimers();
        const blob = new Blob(vmChunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        setVmBlob(blob);
        setVmAudioUrl(URL.createObjectURL(blob));
        setVmRecording(false);
        setRevealed(true);
      };

      vmRecorderRef.current = recorder;
      recorder.start();
      setVmRecording(true);
      setVmElapsedSec(0);
      vmTimerRef.current = setInterval(() => {
        setVmElapsedSec((sec) => {
          const next = sec + 1;
          if (next >= 30 && vmRecorderRef.current?.state !== 'inactive') {
            vmRecorderRef.current?.stop();
          }
          return next;
        });
      }, 1000);
    } catch {
      stopVoicemailTimers();
      setVmError(
        'Chưa được cấp quyền micro. Bạn có thể cấp quyền để ghi âm voicemail hoặc tự nói nhẩm rồi xem đáp án.',
      );
    }
  }

  function handleStopVoicemailRecording() {
    if (vmRecorderRef.current && vmRecorderRef.current.state !== 'inactive') {
      vmRecorderRef.current.stop();
    } else {
      stopVoicemailTimers();
      setVmRecording(false);
    }
  }

  async function handleCheckVoicemailWithAi() {
    if (!vmBlob || !currentCard || vmChecking) return;
    setVmChecking(true);
    setVmError(null);
    try {
      const reader = new FileReader();
      const base64: string = await new Promise((resolve, reject) => {
        reader.onloadend = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Không đọc được file ghi âm.'));
        reader.readAsDataURL(vmBlob);
      });
      const report = await scoreShadowingAttempt({
        targetText: currentCard.exampleEn || currentCard.term,
        audioBase64: base64,
        mimeType: vmBlob.type || 'audio/webm',
      });
      setVmReport(report);
    } catch (err) {
      setVmError(
        err instanceof Error
          ? err.message
          : 'Không thể chấm điểm AI lúc này. Bạn vẫn có thể tự nghe lại bản ghi âm phía trên.',
      );
    } finally {
      setVmChecking(false);
    }
  }

  async function handleSpeak(text: string, speakMode: 'fast' | 'ai' = 'fast') {
    if (speakMode === 'ai') {
      setAiLoading(true);
    } else {
      setSpeaking(true);
    }
    try {
      await playEnglishSpeech(text, {
        mode: speakMode,
        voice: 'Kore',
        onFirstAudio: () => setAiLoading(false),
      });
    } finally {
      setSpeaking(false);
      setAiLoading(false);
    }
  }

  function handleCheckTyping(e: React.FormEvent) {
    e.preventDefault();
    if (!currentCard) return;
    const normUser = typedInput.trim().toLowerCase();
    const normTarget = currentCard.term.trim().toLowerCase();
    setTypingChecked(normUser === normTarget ? 'correct' : 'wrong');
    setRevealed(true);
  }

  function handleRate(rating: SrsRating) {
    if (!currentCard) return;
    onRateVocab(currentCard.id, rating);
    setSessionReviewed((c) => c + 1);
    setRevealed(false);
    setTypedInput('');
    setTypingChecked('idle');
    setIsEditingCard(false);
    setConfirmDeleteCard(false);
    resetVoicemailState();
    if (practiceAllOverride) {
      setSessionIndex((idx) => idx + 1);
    } else {
      setSessionIndex(0);
    }
  }

  function handleConfirmDeleteCard() {
    if (!currentCard) return;
    const idToDelete = currentCard.id;
    setRevealed(false);
    setTypedInput('');
    setTypingChecked('idle');
    setIsEditingCard(false);
    setConfirmDeleteCard(false);
    resetVoicemailState();
    onDeleteVocab(idToDelete);
    if (!practiceAllOverride) {
      setSessionIndex(0);
    }
  }

  return (
    <div className="space-y-8 pb-20 md:pb-12">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-amber-700 mb-1.5">
            Thời điểm vàng · Spaced Repetition (SM-2)
          </p>
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-slate-950">
            Ôn tập từ vựng hàng ngày
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            {dueQueue.length > 0
              ? `Hiện có ${dueQueue.length} từ đang ở Thời điểm vàng trước khi não bắt đầu quên.`
              : 'Tuyệt vời! Bạn đã ôn hết các từ đến hạn trong hôm nay.'}
          </p>
        </div>

        {/* Interactive Mode Switch + US/UK Accent Switcher */}
        <div className="flex flex-wrap items-center gap-2.5 self-start">
          <AccentToggle />
          <div
            role="tablist"
            aria-label="Chế độ ôn tập"
            className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'flashcard'}
              onClick={() => {
                setMode('flashcard');
                setRevealed(false);
                setTypingChecked('idle');
                resetVoicemailState();
              }}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                mode === 'flashcard'
                  ? 'bg-white text-slate-950 shadow-xs'
                  : 'text-slate-600 hover:text-slate-950'
              }`}
            >
              Thẻ lật nhanh
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'typing'}
              onClick={() => {
                setMode('typing');
                setRevealed(false);
                setTypingChecked('idle');
                resetVoicemailState();
              }}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                mode === 'typing'
                  ? 'bg-white text-slate-950 shadow-xs'
                  : 'text-slate-600 hover:text-slate-950'
              }`}
            >
              Gõ gợi nhớ chủ động
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'voicemail'}
              onClick={() => {
                setMode('voicemail');
                setRevealed(false);
                setTypingChecked('idle');
                resetVoicemailState();
              }}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                mode === 'voicemail'
                  ? 'bg-white text-slate-950 shadow-xs'
                  : 'text-slate-600 hover:text-slate-950'
              }`}
            >
              Nhắn thoại (Voicemail)
            </button>
          </div>
        </div>
      </div>

      {/* Review Stage */}
      {!currentCard ? (
        <section className="max-w-2xl mx-auto bg-white border border-slate-200 rounded-xl p-10 text-center space-y-5">
          <div className="w-12 h-12 rounded-full bg-emerald-50 text-emerald-700 flex items-center justify-center mx-auto">
            <CheckCircle2 className="w-6 h-6" />
          </div>
          <div>
            <h2 className="font-display text-2xl font-bold text-slate-950">
              Hoàn thành phiên ôn Thời điểm vàng
            </h2>
            <p className="text-sm text-slate-600 mt-2">
              Bạn vừa hoàn tất <span className="font-mono font-semibold tabular-nums">{sessionReviewed}</span> lượt ôn tập. Các từ vựng đã được dời lịch sang chu kỳ ghi nhớ tiếp theo.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
            <button
              type="button"
              onClick={() => {
                setPracticeAllOverride(true);
                setSessionIndex(0);
              }}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors"
            >
              <RotateCcw className="w-4 h-4" />
              Ôn tăng cường toàn bộ kho ({vocab.length} từ)
            </button>
            <button
              type="button"
              onClick={onGoToPractice}
              className="px-5 py-2.5 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors"
            >
              Chuyển sang Bài tập & Hội thoại
            </button>
          </div>
        </section>
      ) : (
        <section className="max-w-2xl mx-auto space-y-4">
          {/* Quiet Session Progress Line */}
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span>
              {practiceAllOverride ? 'Chế độ ôn tăng cường' : 'Hàng đợi Thời điểm vàng'} · Còn{' '}
              <span className="font-mono font-semibold text-slate-800 tabular-nums">
                {activeQueue.length}
              </span>{' '}
              từ
            </span>
            <span className="font-mono tabular-nums">
              Đã ôn phiên này: {sessionReviewed}
            </span>
          </div>

          {/* Primary Review Card */}
          <div className="bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-6">
            {/* Top Row: Stage metadata on left, Audio controls grouped on right */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
              <span>
                {SRS_LEVEL_LABELS[currentCard.srsLevel]?.title || 'Cấp 1'} · {currentCard.partOfSpeech}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handleSpeak(currentCard.term, 'fast')}
                  aria-label={`Nghe phát âm nhanh từ ${currentCard.term}`}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-sky-700 bg-sky-50 hover:bg-sky-100 rounded-md transition-colors whitespace-nowrap"
                >
                  <Volume2 className="w-3.5 h-3.5" />
                  {speaking ? 'Đang phát...' : 'Nghe'}
                </button>
                <button
                  type="button"
                  onClick={() => handleSpeak(currentCard.term, 'ai')}
                  disabled={aiLoading}
                  title="Nghe phát âm bằng giọng Gemini AI bản ngữ (tự lưu cache vào máy)"
                  aria-label={`Nghe phát âm AI từ ${currentCard.term}`}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-sky-700 hover:bg-slate-100 rounded-md transition-colors whitespace-nowrap disabled:opacity-60"
                >
                  {aiLoading ? (
                    <Loader2 className="w-3 h-3 animate-spin text-sky-600" />
                  ) : (
                    <Sparkles className="w-3 h-3" />
                  )}
                  AI
                </button>
                <span aria-hidden="true" className="w-px h-4 bg-slate-200 mx-0.5" />
                <button
                  type="button"
                  onClick={() => setAutoPronounce((prev) => !prev)}
                  title={
                    autoPronounce
                      ? 'Đang bật tự động phát âm khi hiện từ mới'
                      : 'Đã tắt tự động phát âm'
                  }
                  aria-pressed={autoPronounce}
                  className={`inline-flex items-center gap-1 px-2 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    autoPronounce
                      ? 'text-emerald-700 hover:bg-emerald-50'
                      : 'text-slate-400 hover:text-slate-700 hover:bg-slate-100'
                  }`}
                >
                  {autoPronounce ? (
                    <Volume2 className="w-3.5 h-3.5" />
                  ) : (
                    <VolumeX className="w-3.5 h-3.5" />
                  )}
                  Tự đọc
                </button>
              </div>
            </div>

            {isEditingCard && (
              <VocabEditForm
                item={currentCard}
                onSave={onUpdateVocab}
                onCancel={() => setIsEditingCard(false)}
              />
            )}

            {mode === 'flashcard' ? (
              <div className="py-4 text-center space-y-2">
                <h2 className="font-display text-3xl sm:text-4xl font-bold text-slate-950">
                  {currentCard.term}
                </h2>
                <p className="font-mono text-sm text-slate-500">{currentCard.ipa}</p>
              </div>
            ) : mode === 'typing' ? (
              <form onSubmit={handleCheckTyping} className="space-y-4 py-2">
                <div className="text-center space-y-1.5">
                  <p className="text-xs text-slate-500">Nghĩa tiếng Việt</p>
                  <h2 className="font-display text-2xl font-bold text-slate-950">
                    {currentCard.meaningVi}
                  </h2>
                  <p className="text-xs text-slate-500">
                    Gợi ý: {currentCard.partOfSpeech} · bắt đầu bằng chữ{' '}
                    <span className="font-mono font-semibold text-slate-800">
                      "{currentCard.term.slice(0, 2)}..."
                    </span>
                  </p>
                </div>

                <div className="flex gap-2">
                  <input
                    type="text"
                    aria-label="Nhập từ tiếng Anh tương ứng"
                    value={typedInput}
                    onChange={(e) => setTypedInput(e.target.value)}
                    disabled={revealed}
                    placeholder="Gõ từ tiếng Anh..."
                    className="flex-1 px-4 py-2.5 text-sm bg-slate-50 border border-slate-300 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-600"
                  />
                  {!revealed && (
                    <button
                      type="submit"
                      className="px-5 py-2.5 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors whitespace-nowrap"
                    >
                      Kiểm tra
                    </button>
                  )}
                </div>

                {typingChecked === 'correct' && (
                  <p className="text-xs font-semibold text-emerald-700">
                    Chính xác! Bạn đã nhớ đúng chính tả từ "{currentCard.term}".
                  </p>
                )}
                {typingChecked === 'wrong' && (
                  <p className="text-xs font-semibold text-rose-700">
                    Chưa chính xác. Đáp án đúng là "{currentCard.term}" ({currentCard.ipa}).
                  </p>
                )}
              </form>
            ) : voicemailPrompt ? (
              <div className="space-y-5 py-1">
                <div className="space-y-1.5 text-center">
                  <p className="text-xs font-medium text-sky-700">
                    {voicemailPrompt.contextLabelVi} · Gửi {voicemailPrompt.recipientVi}
                  </p>
                  <h2 className="font-display text-3xl font-bold text-slate-950">
                    {currentCard.term}
                  </h2>
                  <p className="font-mono text-xs text-slate-500">{currentCard.ipa}</p>
                </div>

                <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2.5 text-sm">
                  <p className="text-slate-800 leading-relaxed">
                    {voicemailPrompt.scenarioVi}
                  </p>
                  <p className="text-xs text-slate-600">
                    {voicemailPrompt.targetHintVi}
                  </p>
                  <div className="pt-2 border-t border-slate-200 flex flex-wrap items-start justify-between gap-2 text-xs">
                    <div className="space-y-1 text-slate-700">
                      <p>
                        <span className="font-medium text-slate-500">Mở đầu:</span>{' '}
                        "{voicemailPrompt.starterEn}"
                      </p>
                      <p>
                        <span className="font-medium text-slate-500">Kết câu:</span>{' '}
                        "{voicemailPrompt.closingEn}"
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        void handleSpeak(
                          `${voicemailPrompt.starterEn} ${voicemailPrompt.closingEn}`,
                          'fast',
                        )
                      }
                      className="inline-flex items-center gap-1 font-medium text-sky-700 hover:underline whitespace-nowrap shrink-0"
                    >
                      <Volume2 className="w-3.5 h-3.5" />
                      Nghe gợi ý
                    </button>
                  </div>
                </div>

                {/* Voicemail Recorder Controls */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-center gap-3">
                    {vmRecording ? (
                      <button
                        type="button"
                        onClick={handleStopVoicemailRecording}
                        className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-lg transition-colors whitespace-nowrap"
                      >
                        <Square className="w-3.5 h-3.5" />
                        Dừng ghi âm
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleStartVoicemailRecording()}
                        className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap"
                      >
                        <Mic className="w-3.5 h-3.5" />
                        {vmAudioUrl ? 'Ghi lại tin nhắn' : 'Bắt đầu ghi voicemail'}
                      </button>
                    )}

                    <span className="font-mono text-xs text-slate-600 tabular-nums">
                      0:{String(vmElapsedSec).padStart(2, '0')} / 0:30
                    </span>
                  </div>

                  {vmRecording && (
                    <div
                      className="flex-1 max-w-[180px] h-2 bg-slate-200 rounded-full overflow-hidden"
                      aria-label="Mức âm lượng micro"
                    >
                      <div
                        className="h-full bg-rose-500 transition-all duration-75"
                        style={{ width: `${Math.max(8, vmLevel)}%` }}
                      />
                    </div>
                  )}
                </div>

                {vmAudioUrl && (
                  <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
                    <audio controls src={vmAudioUrl} className="h-9 flex-1 min-w-[200px]" />
                    <button
                      type="button"
                      disabled={vmChecking}
                      onClick={() => void handleCheckVoicemailWithAi()}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 border border-slate-200 hover:border-sky-300 hover:text-sky-700 hover:bg-sky-50 rounded-lg transition-colors whitespace-nowrap disabled:opacity-60"
                    >
                      {vmChecking ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-600" />
                      ) : (
                        <Sparkles className="w-3.5 h-3.5" />
                      )}
                      Nhận xét AI
                    </button>
                  </div>
                )}

                {vmReport && (
                  <div className="p-3 bg-sky-50 border border-sky-200 rounded-lg space-y-1 text-xs text-slate-800">
                    <p className="font-semibold text-sky-900">
                      Bản ghi bạn đã nói:{' '}
                      <span className="font-normal">"{vmReport.transcript || 'Chưa nhận diện rõ lời thoại'}"</span>
                    </p>
                    {vmReport.coachingTipVi && (
                      <p className="text-slate-700">{vmReport.coachingTipVi}</p>
                    )}
                    {vmReport.endingSoundAlerts.length > 0 && (
                      <p className="text-amber-800">
                        Lưu ý âm cuối: {vmReport.endingSoundAlerts[0]}
                      </p>
                    )}
                  </div>
                )}

                {vmError && (
                  <p className="text-xs text-amber-800">{vmError}</p>
                )}
              </div>
            ) : null}

            {/* Reveal Button OR Full Answer Details */}
            {!revealed ? (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => setRevealed(true)}
                  className="w-full inline-flex items-center justify-center gap-2 py-3 px-4 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors"
                >
                  <Eye className="w-4 h-4" />
                  Xem nghĩa, ví dụ & mẹo phát âm
                </button>
              </div>
            ) : (
              <div className="pt-5 border-t border-slate-200 space-y-5">
                <div className="space-y-2">
                  <p className="text-lg font-semibold text-slate-950">
                    {currentCard.meaningVi}
                  </p>
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="text-sm text-slate-800">{currentCard.exampleEn}</p>
                      <p className="text-xs text-slate-500 mt-0.5">{currentCard.exampleVi}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleSpeak(currentCard.exampleEn)}
                      aria-label="Nghe câu ví dụ"
                      className="text-xs font-medium text-sky-700 hover:underline whitespace-nowrap shrink-0"
                    >
                      Nghe câu
                    </button>
                  </div>

                  {currentCard.collocations.length > 0 && (
                    <p className="text-xs text-slate-600 pt-1">
                      Cụm tự nhiên: {currentCard.collocations.join(' · ')}
                    </p>
                  )}
                  {currentCard.pronunciationTip && (
                    <p className="text-xs text-amber-800">
                      Lưu ý phát âm: {currentCard.pronunciationTip}
                    </p>
                  )}
                </div>

                {/* 4 SM-2 Rating Buttons */}
                {intervalPreviews && (
                  <div className="space-y-2 pt-2">
                    <p className="text-xs font-medium text-slate-500 text-center">
                      Bạn nhớ từ này ở mức nào?
                    </p>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                      <button
                        type="button"
                        onClick={() => handleRate('again')}
                        className="py-2.5 px-3 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-900 transition-colors text-center"
                      >
                        <span className="block text-sm font-semibold">Quên / Ôn lại</span>
                        <span className="block font-mono text-[11px] text-rose-700 mt-0.5">
                          {intervalPreviews.again}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleRate('hard')}
                        className="py-2.5 px-3 rounded-lg border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-900 transition-colors text-center"
                      >
                        <span className="block text-sm font-semibold">Hơi khó</span>
                        <span className="block font-mono text-[11px] text-amber-700 mt-0.5">
                          {intervalPreviews.hard}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleRate('good')}
                        className="py-2.5 px-3 rounded-lg border border-sky-200 bg-sky-50 hover:bg-sky-100 text-sky-900 transition-colors text-center"
                      >
                        <span className="block text-sm font-semibold">Nhớ tốt</span>
                        <span className="block font-mono text-[11px] text-sky-700 mt-0.5">
                          {intervalPreviews.good}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleRate('easy')}
                        className="py-2.5 px-3 rounded-lg border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-900 transition-colors text-center"
                      >
                        <span className="block text-sm font-semibold">Rất dễ</span>
                        <span className="block font-mono text-[11px] text-emerald-700 mt-0.5">
                          {intervalPreviews.easy}
                        </span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Quiet Card Management Footer: Edit & Delete cleanly separated from audio & grading */}
            <div className="pt-4 border-t border-slate-100 flex items-center justify-between gap-3 text-xs">
              <button
                type="button"
                onClick={() => {
                  setConfirmDeleteCard(false);
                  setIsEditingCard((prev) => !prev);
                }}
                aria-label={`Chỉnh sửa từ ${currentCard.term}`}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md font-medium transition-colors whitespace-nowrap ${
                  isEditingCard
                    ? 'text-sky-800 bg-sky-50'
                    : 'text-slate-500 hover:text-slate-900 hover:bg-slate-100'
                }`}
              >
                <Pencil className="w-3.5 h-3.5" />
                {isEditingCard ? 'Đóng khung sửa' : 'Sửa từ'}
              </button>

              {confirmDeleteCard ? (
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-rose-200 bg-rose-50">
                  <span className="font-medium text-rose-800 whitespace-nowrap">
                    Xóa từ này?
                  </span>
                  <button
                    type="button"
                    onClick={handleConfirmDeleteCard}
                    className="px-2 py-0.5 font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded transition-colors whitespace-nowrap"
                  >
                    Xóa
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteCard(false)}
                    className="px-1.5 py-0.5 font-medium text-slate-600 hover:text-slate-900 whitespace-nowrap"
                  >
                    Hủy
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setIsEditingCard(false);
                    setConfirmDeleteCard(true);
                  }}
                  aria-label={`Xóa từ ${currentCard.term}`}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md font-medium text-slate-400 hover:text-rose-700 hover:bg-rose-50 transition-colors whitespace-nowrap"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  Xóa từ
                </button>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
};
