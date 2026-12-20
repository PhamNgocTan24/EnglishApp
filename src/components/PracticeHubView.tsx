import React, { useMemo, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Lightbulb,
  Loader2,
  MessageSquare,
  RotateCcw,
  Send,
  Sparkles,
  Volume2,
  XCircle,
} from 'lucide-react';
import type {
  ExerciseKind,
  RoleplayMessage,
  RoleplayScenario,
  StudyLesson,
  VocabItem,
} from '../types/learning';
import { buildExercisesFromVault } from '../utils/exerciseEngine';
import { ROLEPLAY_SCENARIOS } from '../data/seedData';
import { sendRoleplayTurn } from '../lib/aiApi';
import { playEnglishSpeech } from '../lib/audioPlayer';
import { AccentToggle } from './AccentToggle';

interface PracticeHubViewProps {
  vocab: VocabItem[];
  lessons: StudyLesson[];
  onBoostVocabMastery: (vocabId: string) => void;
  onOpenLessonInShadowing: (lessonId: string) => void;
}

type PracticeSubTab = 'exercises' | 'dialogues' | 'roleplay';

const MODE_LABELS: Record<ExerciseKind | 'mixed', string> = {
  mixed: 'Tổng hợp (4 dạng)',
  cloze: 'Điền từ ngữ cảnh',
  listening: 'Nghe chọn nghĩa',
  sentence_order: 'Sắp xếp câu',
  collocation: 'Ghép Collocation',
};

export const PracticeHubView: React.FC<PracticeHubViewProps> = ({
  vocab,
  lessons,
  onBoostVocabMastery,
  onOpenLessonInShadowing,
}) => {
  const [subTab, setSubTab] = useState<PracticeSubTab>('exercises');

  // --- Exercises State ---
  const [exerciseMode, setExerciseMode] = useState<ExerciseKind | 'mixed'>('mixed');
  const [qIndex, setQIndex] = useState(0);
  const [selectedOption, setSelectedOption] = useState<string | null>(null);
  const [orderedChunks, setOrderedChunks] = useState<string[]>([]);
  const [checkedStatus, setCheckedStatus] = useState<'idle' | 'correct' | 'wrong'>('idle');
  const [score, setScore] = useState(0);
  const [completedCount, setCompletedCount] = useState(0);
  const [aiAudioLoading, setAiAudioLoading] = useState(false);

  const questions = useMemo(
    () => buildExercisesFromVault(vocab, exerciseMode, 8),
    [vocab, exerciseMode],
  );
  const currentQ = questions[qIndex] || null;
  const exerciseFinished = completedCount >= questions.length && questions.length > 0;

  // --- Roleplay State ---
  const [scenario, setScenario] = useState<RoleplayScenario>(ROLEPLAY_SCENARIOS[0]);
  const [messages, setMessages] = useState<RoleplayMessage[]>([
    {
      id: 'rp-init',
      role: 'assistant',
      textEn: ROLEPLAY_SCENARIOS[0].openingEn,
      textVi: ROLEPLAY_SCENARIOS[0].openingVi,
    },
  ]);
  const [roleplayInput, setRoleplayInput] = useState('');
  const [roleplayBusy, setRoleplayBusy] = useState(false);
  const [roleplayError, setRoleplayError] = useState<string | null>(null);
  const [usedMissionTerms, setUsedMissionTerms] = useState<string[]>([]);
  const [suggestedHint, setSuggestedHint] = useState<string>(
    'I think we should prioritize the core features and collaborate closely to meet the deadline.',
  );

  const missionTerms = useMemo(() => vocab.slice(0, 6).map((v) => v.term), [vocab]);

  function resetExercises(nextMode?: ExerciseKind | 'mixed') {
    if (nextMode) setExerciseMode(nextMode);
    setQIndex(0);
    setSelectedOption(null);
    setOrderedChunks([]);
    setCheckedStatus('idle');
    setScore(0);
    setCompletedCount(0);
  }

  function handleCheckExercise() {
    if (!currentQ || checkedStatus !== 'idle') return;
    let isRight = false;
    if (currentQ.kind === 'sentence_order') {
      const built = orderedChunks.join(' ').trim().toLowerCase();
      isRight = built === currentQ.correctAnswer.trim().toLowerCase();
    } else {
      isRight =
        (selectedOption || '').trim().toLowerCase() ===
        currentQ.correctAnswer.trim().toLowerCase();
    }

    setCheckedStatus(isRight ? 'correct' : 'wrong');
    setCompletedCount((c) => c + 1);
    if (isRight) {
      setScore((s) => s + 1);
      onBoostVocabMastery(currentQ.vocabId);
    }
  }

  function handleNextQuestion() {
    if (qIndex < questions.length - 1) {
      setQIndex((i) => i + 1);
      setSelectedOption(null);
      setOrderedChunks([]);
      setCheckedStatus('idle');
    }
  }

  function handleSwitchScenario(next: RoleplayScenario) {
    setScenario(next);
    setMessages([
      {
        id: `rp-init-${next.id}`,
        role: 'assistant',
        textEn: next.openingEn,
        textVi: next.openingVi,
      },
    ]);
    setUsedMissionTerms([]);
    setRoleplayError(null);
    setRoleplayInput('');
  }

  async function handleSendRoleplay(e: React.FormEvent) {
    e.preventDefault();
    const text = roleplayInput.trim();
    if (!text || roleplayBusy) return;

    const userMsg: RoleplayMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      textEn: text,
    };
    const nextHistory = [...messages, userMsg];
    setMessages(nextHistory);
    setRoleplayInput('');
    setRoleplayBusy(true);
    setRoleplayError(null);

    // Local detection of target vocabulary immediately
    const lowerText = text.toLowerCase();
    const localMatched = missionTerms.filter((t) =>
      lowerText.includes(t.toLowerCase().slice(0, Math.max(4, t.length - 2))),
    );
    if (localMatched.length > 0) {
      setUsedMissionTerms((prev) => Array.from(new Set([...prev, ...localMatched])));
    }

    try {
      const res = await sendRoleplayTurn({
        scenarioTitle: scenario.titleVi,
        scenarioPrompt: scenario.promptContext,
        targetTerms: missionTerms,
        messages: nextHistory.map((m) => ({ role: m.role, textEn: m.textEn })),
      });

      if (res.usedTargetTerms?.length) {
        setUsedMissionTerms((prev) => Array.from(new Set([...prev, ...res.usedTargetTerms])));
      }
      if (res.suggestedNextReplyEn) {
        setSuggestedHint(res.suggestedNextReplyEn);
      }

      setMessages((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}`,
          role: 'assistant',
          textEn: res.replyEn,
          textVi: res.replyVi,
          nativeRewrite: res.nativeRewrite,
          coachingTipVi: res.coachingTipVi,
          usedTerms: res.usedTargetTerms,
        },
      ]);
    } catch (err) {
      setRoleplayError(
        err instanceof Error ? err.message : 'Không thể kết nối đối tác AI Roleplay.',
      );
    } finally {
      setRoleplayBusy(false);
    }
  }

  return (
    <div className="space-y-8 pb-20 md:pb-12">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div>
          <p className="text-xs font-medium text-sky-700 mb-1.5">
            Chuyển hóa vốn từ thành phản xạ thực chiến
          </p>
          <h1 className="font-display text-2xl sm:text-3xl font-bold text-slate-950">
            Bài tập ngữ cảnh, Hội thoại & AI Roleplay
          </h1>
        </div>

        {/* Sub-tab Segmented Control + US/UK Accent Switcher */}
        <div className="flex flex-wrap items-center gap-2.5 self-start">
          <AccentToggle />
          <div
            role="tablist"
            aria-label="Khu vực luyện tập"
            className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg"
          >
            {(
              [
                { id: 'exercises', label: 'Bài tập 4 dạng' },
                { id: 'dialogues', label: 'Hội thoại từ bảng' },
                { id: 'roleplay', label: 'Phản xạ Roleplay' },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={subTab === tab.id}
                onClick={() => setSubTab(tab.id)}
                className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  subTab === tab.id
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-600 hover:text-slate-950'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* TAB 1: 4-Mode Vocabulary Exercise Engine */}
      {subTab === 'exercises' && (
        <section className="space-y-6">
          {/* Exercise Mode Selector */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5 p-1 bg-slate-100 rounded-lg">
              {(['mixed', 'cloze', 'listening', 'sentence_order', 'collocation'] as const).map(
                (m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => resetExercises(m)}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      exerciseMode === m
                        ? 'bg-white text-slate-950 shadow-xs'
                        : 'text-slate-600 hover:text-slate-950'
                    }`}
                  >
                    {MODE_LABELS[m]}
                  </button>
                ),
              )}
            </div>

            <p className="font-mono text-xs text-slate-600 tabular-nums">
              Điểm: {score}/{questions.length} · Câu {Math.min(qIndex + 1, questions.length)}/{questions.length}
            </p>
          </div>

          {!currentQ ? (
            <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-sm text-slate-600">
              Kho từ vựng chưa đủ từ để tạo bài tập. Hãy quét ảnh bảng lớp trước nhé!
            </div>
          ) : exerciseFinished && checkedStatus !== 'idle' && qIndex === questions.length - 1 ? (
            <div className="max-w-2xl mx-auto bg-white border border-slate-200 rounded-xl p-8 text-center space-y-5">
              <div className="w-12 h-12 rounded-full bg-emerald-50 text-emerald-700 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <div>
                <h2 className="font-display text-2xl font-bold text-slate-950">
                  Hoàn thành bộ bài tập vốn từ!
                </h2>
                <p className="text-sm text-slate-600 mt-1">
                  Bạn trả lời đúng{' '}
                  <span className="font-mono font-semibold text-emerald-700 tabular-nums">
                    {score}/{questions.length}
                  </span>{' '}
                  câu. Các từ trả lời đúng đã được cộng điểm ghi nhớ SRS.
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => resetExercises()}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 text-sm font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors"
                >
                  <RotateCcw className="w-4 h-4" />
                  Làm lại bộ bài tập
                </button>
                <button
                  type="button"
                  onClick={() => setSubTab('roleplay')}
                  className="px-5 py-2.5 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors"
                >
                  Thử áp dụng vào AI Roleplay
                </button>
              </div>
            </div>
          ) : (
            <div className="max-w-2xl mx-auto bg-white border border-slate-200 rounded-xl p-6 sm:p-8 space-y-6">
              <div className="flex items-center justify-between text-xs text-slate-500">
                <span>
                  {MODE_LABELS[currentQ.kind]} · Câu {qIndex + 1}/{questions.length}
                </span>
                <button
                  type="button"
                  onClick={() => playEnglishSpeech(currentQ.term)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 font-medium text-sky-700 bg-sky-50 hover:bg-sky-100 rounded-md transition-colors"
                >
                  <Volume2 className="w-3.5 h-3.5" />
                  Nghe mẫu
                </button>
              </div>

              <div className="space-y-2">
                <p className="text-sm font-medium text-slate-600">{currentQ.promptVi}</p>
                {currentQ.kind === 'cloze' && (
                  <p className="font-display text-xl sm:text-2xl font-semibold text-slate-950 leading-snug pt-1">
                    {currentQ.promptEn}
                  </p>
                )}
                {currentQ.kind === 'listening' && (
                  <div className="py-3 flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => playEnglishSpeech(currentQ.term, { mode: 'fast' })}
                      className="inline-flex items-center gap-2 px-5 py-3 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap"
                    >
                      <Volume2 className="w-4 h-4" />
                      Nhấn để nghe từ cần nhận diện
                    </button>
                    <button
                      type="button"
                      disabled={aiAudioLoading}
                      onClick={async () => {
                        setAiAudioLoading(true);
                        try {
                          await playEnglishSpeech(currentQ.term, {
                            mode: 'ai',
                            voice: 'Kore',
                            onFirstAudio: () => setAiAudioLoading(false),
                          });
                        } finally {
                          setAiAudioLoading(false);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-600 hover:text-sky-700 hover:bg-slate-100 rounded-lg transition-colors whitespace-nowrap disabled:opacity-60"
                    >
                      {aiAudioLoading ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-600" />
                      ) : (
                        <Sparkles className="w-3.5 h-3.5" />
                      )}
                      Nghe AI
                    </button>
                  </div>
                )}
                {currentQ.kind === 'collocation' && (
                  <p className="font-display text-2xl font-bold text-slate-950 pt-1">
                    {currentQ.term}{' '}
                    <span className="font-mono text-sm font-normal text-slate-500">
                      {currentQ.ipa}
                    </span>
                  </p>
                )}
              </div>

              {/* Options OR Sentence Reorder Builder */}
              {currentQ.kind === 'sentence_order' && currentQ.chunks ? (
                <div className="space-y-4">
                  <div className="min-h-[60px] p-3.5 bg-slate-50 border border-slate-200 rounded-lg flex flex-wrap gap-2 items-center">
                    {orderedChunks.length === 0 ? (
                      <span className="text-xs text-slate-400">
                        Nhấn các cụm từ bên dưới theo đúng thứ tự câu...
                      </span>
                    ) : (
                      orderedChunks.map((chunk, idx) => (
                        <button
                          key={`picked-${idx}`}
                          type="button"
                          disabled={checkedStatus !== 'idle'}
                          onClick={() =>
                            setOrderedChunks((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="px-3 py-1.5 text-sm font-medium bg-sky-50 border border-sky-200 text-sky-950 rounded-md hover:bg-sky-100"
                        >
                          {chunk}
                        </button>
                      ))
                    )}
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {currentQ.chunks.map((chunk, idx) => {
                      const alreadyUsedCount = orderedChunks.filter((c) => c === chunk).length;
                      const totalAvailable = currentQ.chunks!.filter((c) => c === chunk).length;
                      const disabled = checkedStatus !== 'idle' || alreadyUsedCount >= totalAvailable;
                      return (
                        <button
                          key={`bank-${idx}`}
                          type="button"
                          disabled={disabled}
                          onClick={() => setOrderedChunks((prev) => [...prev, chunk])}
                          className="px-3.5 py-2 text-sm font-medium bg-white border border-slate-300 text-slate-800 rounded-lg hover:border-sky-500 hover:bg-slate-50 disabled:opacity-35 transition-colors"
                        >
                          {chunk}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {(currentQ.options || []).map((opt) => {
                    const isPicked = selectedOption === opt;
                    const isCorrectOpt =
                      opt.trim().toLowerCase() === currentQ.correctAnswer.trim().toLowerCase();
                    let styleClass =
                      'bg-white border-slate-200 text-slate-800 hover:border-sky-500 hover:bg-slate-50';
                    if (checkedStatus === 'idle' && isPicked) {
                      styleClass = 'bg-sky-50 border-sky-600 text-sky-950 font-semibold';
                    } else if (checkedStatus !== 'idle' && isCorrectOpt) {
                      styleClass = 'bg-emerald-50 border-emerald-600 text-emerald-950 font-semibold';
                    } else if (checkedStatus === 'wrong' && isPicked && !isCorrectOpt) {
                      styleClass = 'bg-rose-50 border-rose-500 text-rose-900';
                    }

                    return (
                      <button
                        key={opt}
                        type="button"
                        disabled={checkedStatus !== 'idle'}
                        onClick={() => setSelectedOption(opt)}
                        className={`p-3.5 text-left text-sm rounded-lg border transition-colors ${styleClass}`}
                      >
                        {opt}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Feedback & Submit/Next Controls */}
              {checkedStatus !== 'idle' && (
                <div
                  className={`p-4 rounded-lg border text-sm space-y-1 ${
                    checkedStatus === 'correct'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                      : 'bg-rose-50 border-rose-200 text-rose-950'
                  }`}
                >
                  <p className="font-semibold flex items-center gap-1.5">
                    {checkedStatus === 'correct' ? (
                      <>
                        <CheckCircle2 className="w-4 h-4 text-emerald-700" />
                        Chính xác!
                      </>
                    ) : (
                      <>
                        <XCircle className="w-4 h-4 text-rose-700" />
                        Chưa đúng — Đáp án chuẩn: {currentQ.correctAnswer}
                      </>
                    )}
                  </p>
                  <p className="text-xs leading-relaxed opacity-90">{currentQ.explanationVi}</p>
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-2">
                {checkedStatus === 'idle' ? (
                  <button
                    type="button"
                    onClick={handleCheckExercise}
                    disabled={
                      currentQ.kind === 'sentence_order'
                        ? orderedChunks.length === 0
                        : !selectedOption
                    }
                    className="px-5 py-2.5 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors disabled:opacity-50"
                  >
                    Kiểm tra đáp án
                  </button>
                ) : qIndex < questions.length - 1 ? (
                  <button
                    type="button"
                    onClick={handleNextQuestion}
                    className="px-5 py-2.5 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors"
                  >
                    Câu tiếp theo
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => resetExercises()}
                    className="px-5 py-2.5 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors"
                  >
                    Làm bộ câu hỏi mới
                  </button>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* TAB 2: Contextual Dialogues Library */}
      {subTab === 'dialogues' && (
        <section className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {lessons.map((lesson) => (
            <article
              key={lesson.id}
              className="bg-white border border-slate-200 rounded-xl p-6 flex flex-col justify-between space-y-5"
            >
              <div className="space-y-3">
                <p className="text-xs text-slate-500">
                  {lesson.level} · {lesson.topic} · {lesson.targetTerms.length} từ vựng mục tiêu
                </p>
                <h2 className="font-display text-xl font-bold text-slate-950">
                  {lesson.title}
                </h2>
                <p className="text-sm text-slate-600 leading-relaxed">{lesson.summaryVi}</p>

                <div className="text-xs text-slate-700 pt-1">
                  <span className="font-semibold">Từ vựng lồng ghép: </span>
                  {lesson.targetTerms.join(' · ')}
                </div>

                <div className="divide-y divide-slate-100 border-t border-slate-100 pt-2">
                  {lesson.dialogueLines.slice(0, 4).map((line) => (
                    <div key={line.id} className="py-2.5 flex items-start justify-between gap-3">
                      <div>
                        <p className="text-xs font-semibold text-slate-700">{line.speaker}</p>
                        <p className="text-sm text-slate-900 mt-0.5">{line.textEn}</p>
                        <p className="text-xs text-slate-500 mt-0.5">{line.textVi}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          playEnglishSpeech(line.textEn, {
                            voice: line.speaker === 'Alex' ? 'Puck' : 'Kore',
                          })
                        }
                        aria-label={`Nghe câu thoại của ${line.speaker}`}
                        className="p-2 text-slate-500 hover:text-sky-700 hover:bg-sky-50 rounded-md shrink-0"
                      >
                        <Volume2 className="w-4 h-4" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              <button
                type="button"
                onClick={() => onOpenLessonInShadowing(lesson.id)}
                className="w-full py-2.5 px-4 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors"
              >
                Mở bài này trong Phòng Shadowing (Đầy đủ {lesson.dialogueLines.length} câu)
              </button>
            </article>
          ))}
        </section>
      )}

      {/* TAB 3: Low-Anxiety AI Roleplay Transfer */}
      {subTab === 'roleplay' && (
        <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left: Scenario Picker + Vocabulary Mission Checklist */}
          <aside className="lg:col-span-4 space-y-5">
            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
              <h2 className="font-display text-base font-semibold text-slate-950">
                Chọn tình huống phản xạ
              </h2>
              <div className="space-y-2">
                {ROLEPLAY_SCENARIOS.map((sc) => {
                  const active = sc.id === scenario.id;
                  return (
                    <button
                      key={sc.id}
                      type="button"
                      onClick={() => handleSwitchScenario(sc)}
                      className={`w-full text-left p-3 rounded-lg border transition-colors ${
                        active
                          ? 'bg-sky-50 border-sky-300 text-slate-950'
                          : 'bg-white border-slate-200 hover:bg-slate-50 text-slate-800'
                      }`}
                    >
                      <p className="text-sm font-semibold">{sc.titleVi}</p>
                      <p className="text-xs text-slate-500 mt-0.5">
                        {sc.level} · {sc.subtitleEn}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
              <div className="flex items-baseline justify-between">
                <h2 className="font-display text-base font-semibold text-slate-950">
                  Nhiệm vụ dùng từ vựng
                </h2>
                <span className="font-mono text-xs text-emerald-700 font-semibold tabular-nums">
                  {usedMissionTerms.length}/{missionTerms.length}
                </span>
              </div>
              <p className="text-xs text-slate-500">
                Cố gắng lồng ghép các từ vựng từ bảng lớp vào câu trả lời của bạn để chuyển sang trí nhớ chủ động.
              </p>
              <ul className="divide-y divide-slate-100">
                {missionTerms.map((term) => {
                  const done = usedMissionTerms.some(
                    (u) => u.toLowerCase() === term.toLowerCase(),
                  );
                  return (
                    <li
                      key={term}
                      className="py-2 flex items-center justify-between text-sm"
                    >
                      <span
                        className={
                          done ? 'text-emerald-800 font-semibold line-through' : 'text-slate-800'
                        }
                      >
                        {term}
                      </span>
                      <span
                        className={`text-xs font-medium ${
                          done ? 'text-emerald-700' : 'text-slate-400'
                        }`}
                      >
                        {done ? 'Đã dùng' : 'Chưa dùng'}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          </aside>

          {/* Right: Conversation Stage */}
          <div className="lg:col-span-8 bg-white border border-slate-200 rounded-xl flex flex-col overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-950">
                  {scenario.titleVi}
                </h2>
                <p className="text-xs text-slate-500">Đối tác: {scenario.aiRole}</p>
              </div>
              <MessageSquare className="w-4 h-4 text-slate-400" />
            </div>

            <div className="p-6 space-y-4 min-h-[340px] max-h-[460px] overflow-y-auto bg-slate-50/50">
              {messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`flex flex-col ${
                    msg.role === 'user' ? 'items-end' : 'items-start'
                  }`}
                >
                  <div
                    className={`max-w-[85%] rounded-xl px-4 py-3 space-y-1.5 ${
                      msg.role === 'user'
                        ? 'bg-sky-600 text-white'
                        : 'bg-white border border-slate-200 text-slate-900'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <p className="text-sm leading-relaxed">{msg.textEn}</p>
                      {msg.role === 'assistant' && (
                        <button
                          type="button"
                          onClick={() => playEnglishSpeech(msg.textEn, { voice: 'Kore' })}
                          aria-label="Nghe câu đối tác AI"
                          className="p-1 text-slate-400 hover:text-sky-700 shrink-0"
                        >
                          <Volume2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                    {msg.textVi && (
                      <p className="text-xs text-slate-500">{msg.textVi}</p>
                    )}
                  </div>

                  {/* Native Rewrite & Coaching Card */}
                  {msg.nativeRewrite && (
                    <div className="mt-2 max-w-[85%] p-3 bg-emerald-50/80 border border-emerald-200 rounded-lg text-xs text-emerald-950 space-y-1">
                      <p className="font-semibold flex items-center gap-1">
                        <Check className="w-3.5 h-3.5 text-emerald-700" />
                        Cách diễn đạt tự nhiên hơn:
                      </p>
                      <p className="text-slate-900 font-medium">{msg.nativeRewrite}</p>
                      {msg.coachingTipVi && (
                        <p className="text-emerald-900">{msg.coachingTipVi}</p>
                      )}
                    </div>
                  )}
                </div>
              ))}

              {roleplayBusy && (
                <div className="flex items-center gap-2 text-xs text-slate-500">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-600" />
                  Đối tác đang phản hồi & chấm câu tự nhiên...
                </div>
              )}
            </div>

            {roleplayError && (
              <p className="px-6 py-2 text-xs text-rose-700 bg-rose-50 border-t border-rose-200">
                {roleplayError}
              </p>
            )}

            {/* Low-Anxiety Hint + Composer */}
            <form onSubmit={handleSendRoleplay} className="p-4 border-t border-slate-200 bg-white space-y-3">
              <div className="flex items-center justify-between gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => setRoleplayInput(suggestedHint)}
                  className="inline-flex items-center gap-1.5 text-sky-700 hover:text-sky-800 font-medium"
                >
                  <Lightbulb className="w-3.5 h-3.5" />
                  Bí ý tưởng? Chèn câu gợi ý có từ mục tiêu
                </button>
              </div>

              <div className="flex gap-2">
                <label htmlFor="roleplay-input" className="sr-only">
                  Nhập câu trả lời tiếng Anh của bạn
                </label>
                <input
                  id="roleplay-input"
                  type="text"
                  value={roleplayInput}
                  onChange={(e) => setRoleplayInput(e.target.value)}
                  placeholder="Trả lời bằng tiếng Anh (ví dụ: Let us prioritize...)"
                  className="flex-1 px-3.5 py-2.5 text-sm bg-slate-50 border border-slate-300 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
                <button
                  type="submit"
                  disabled={roleplayBusy || !roleplayInput.trim()}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
                >
                  <Send className="w-4 h-4" />
                  Gửi
                </button>
              </div>
            </form>
          </div>
        </section>
      )}
    </div>
  );
};
