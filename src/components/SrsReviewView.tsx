import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Eye,
  Loader2,
  RotateCcw,
  Sparkles,
  Volume2,
} from 'lucide-react';
import type { SrsRating, VocabItem } from '../types/learning';
import {
  calculateNextReview,
  formatIntervalVi,
  getDueVocab,
  SRS_LEVEL_LABELS,
} from '../utils/srsEngine';
import { playEnglishSpeech } from '../lib/audioPlayer';
import { AccentToggle } from './AccentToggle';

interface SrsReviewViewProps {
  vocab: VocabItem[];
  onRateVocab: (vocabId: string, rating: SrsRating) => void;
  onGoToPractice: () => void;
}

type ReviewMode = 'flashcard' | 'typing';

export const SrsReviewView: React.FC<SrsReviewViewProps> = ({
  vocab,
  onRateVocab,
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

  const dueQueue = useMemo(() => getDueVocab(vocab, Date.now()), [vocab]);
  const activeQueue = practiceAllOverride ? vocab : dueQueue;
  const currentCard = activeQueue[sessionIndex % Math.max(activeQueue.length, 1)] || null;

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

  async function handleSpeak(text: string, mode: 'fast' | 'ai' = 'fast') {
    if (mode === 'ai') {
      setAiLoading(true);
    } else {
      setSpeaking(true);
    }
    try {
      await playEnglishSpeech(text, {
        mode,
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
    if (practiceAllOverride) {
      setSessionIndex((idx) => idx + 1);
    } else {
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
              }}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                mode === 'typing'
                  ? 'bg-white text-slate-950 shadow-xs'
                  : 'text-slate-600 hover:text-slate-950'
              }`}
            >
              Gõ gợi nhớ chủ động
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
            <div className="flex items-center justify-between text-xs text-slate-500">
              <span>
                {SRS_LEVEL_LABELS[currentCard.srsLevel]?.title || 'Cấp 1'} · {currentCard.partOfSpeech}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleSpeak(currentCard.term, 'fast')}
                  aria-label={`Nghe phát âm nhanh từ ${currentCard.term}`}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-sky-700 bg-sky-50 hover:bg-sky-100 rounded-md transition-colors whitespace-nowrap"
                >
                  <Volume2 className="w-3.5 h-3.5" />
                  {speaking ? 'Đang phát...' : 'Nghe phát âm'}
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
                  Nghe AI
                </button>
              </div>
            </div>

            {mode === 'flashcard' ? (
              <div className="py-4 text-center space-y-2">
                <h2 className="font-display text-3xl sm:text-4xl font-bold text-slate-950">
                  {currentCard.term}
                </h2>
                <p className="font-mono text-sm text-slate-500">{currentCard.ipa}</p>
              </div>
            ) : (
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
            )}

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
          </div>
        </section>
      )}
    </div>
  );
};
