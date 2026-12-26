import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  Camera,
  Headphones,
  Loader2,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Volume2,
} from 'lucide-react';
import type { StudyLesson, UserProfile, VocabItem } from '../types/learning';
import {
  formatIntervalVi,
  getDueVocab,
  getMemoryDistribution,
  SRS_LEVEL_LABELS,
} from '../utils/srsEngine';
import { SAMPLE_WHITEBOARD_IMAGE } from '../data/seedData';
import { playEnglishSpeech } from '../lib/audioPlayer';
import type { AppTab } from './TopNav';
import { AccentToggle } from './AccentToggle';
import { VocabEditForm, type VocabEditableFields } from './VocabEditForm';

interface DashboardViewProps {
  profile: UserProfile;
  vocab: VocabItem[];
  lessons: StudyLesson[];
  onNavigate: (tab: AppTab) => void;
  onAddManualWord: (draft: {
    term: string;
    ipa: string;
    partOfSpeech: string;
    meaningVi: string;
    exampleEn: string;
    exampleVi: string;
  }) => void;
  onUpdateVocab: (id: string, updated: VocabEditableFields) => Promise<void>;
  onDeleteVocab: (id: string) => void;
  onOpenLessonInShadowing: (lessonId: string) => void;
}

type VaultFilter = 'all' | 'due' | 'mastered';

export const DashboardView: React.FC<DashboardViewProps> = ({
  profile,
  vocab,
  lessons,
  onNavigate,
  onAddManualWord,
  onUpdateVocab,
  onDeleteVocab,
  onOpenLessonInShadowing,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [filter, setFilter] = useState<VaultFilter>('all');
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [aiSpeakingId, setAiSpeakingId] = useState<string | null>(null);
  const [showAddForm, setShowAddForm] = useState(false);
  const [editingVocabId, setEditingVocabId] = useState<string | null>(null);
  const [confirmDeleteVocabId, setConfirmDeleteVocabId] = useState<string | null>(null);

  // Manual add form state
  const [newTerm, setNewTerm] = useState('');
  const [newIpa, setNewIpa] = useState('');
  const [newPos, setNewPos] = useState('verb');
  const [newMeaning, setNewMeaning] = useState('');
  const [newExampleEn, setNewExampleEn] = useState('');
  const [newExampleVi, setNewExampleVi] = useState('');
  const [formError, setFormError] = useState('');

  const nowMs = Date.now();
  const dueItems = useMemo(() => getDueVocab(vocab, nowMs), [vocab, nowMs]);
  const distribution = useMemo(() => getMemoryDistribution(vocab), [vocab]);
  const masteredCount = useMemo(
    () => vocab.filter((v) => v.srsLevel >= 4).length,
    [vocab],
  );

  const filteredVocab = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return vocab.filter((item) => {
      if (filter === 'due' && item.nextReviewAt > nowMs) return false;
      if (filter === 'mastered' && item.srsLevel < 4) return false;
      if (!q) return true;
      return (
        item.term.toLowerCase().includes(q) ||
        item.meaningVi.toLowerCase().includes(q) ||
        item.exampleEn.toLowerCase().includes(q)
      );
    });
  }, [vocab, filter, searchQuery, nowMs]);

  async function handleSpeak(item: VocabItem, mode: 'fast' | 'ai' = 'fast') {
    if (mode === 'ai') {
      setAiSpeakingId(item.id);
    } else {
      setSpeakingId(item.id);
    }
    try {
      await playEnglishSpeech(item.term, {
        mode,
        voice: 'Kore',
        onFirstAudio: () => setAiSpeakingId((curr) => (curr === item.id ? null : curr)),
      });
    } finally {
      setSpeakingId((curr) => (curr === item.id ? null : curr));
      setAiSpeakingId((curr) => (curr === item.id ? null : curr));
    }
  }

  function handleManualSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!newTerm.trim() || !newMeaning.trim()) {
      setFormError('Vui lòng nhập đầy đủ từ tiếng Anh và nghĩa tiếng Việt.');
      return;
    }
    setFormError('');
    onAddManualWord({
      term: newTerm.trim(),
      ipa: newIpa.trim() || '/.../',
      partOfSpeech: newPos,
      meaningVi: newMeaning.trim(),
      exampleEn:
        newExampleEn.trim() ||
        `I am practicing how to use "${newTerm.trim()}" in daily English.`,
      exampleVi:
        newExampleVi.trim() ||
        `Tôi đang luyện cách dùng "${newTerm.trim()}" trong tiếng Anh hàng ngày.`,
    });
    setNewTerm('');
    setNewIpa('');
    setNewMeaning('');
    setNewExampleEn('');
    setNewExampleVi('');
    setShowAddForm(false);
  }

  return (
    <div className="space-y-10 pb-20 md:pb-12">
      {/* Hero Split Section (items-stretch for balanced 2-column geometry) */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 sm:p-8 flex flex-col justify-between">
          <div>
            <p className="text-xs font-medium text-sky-700 mb-3">
              Không gian học từ bảng lớp đến phản xạ giao tiếp
            </p>
            <h1 className="font-display text-3xl sm:text-4xl font-bold tracking-tight text-slate-950 [text-wrap:balance] mb-4">
              Chụp bảng hôm nay, nói trôi chảy cả tuần sau
            </h1>
            <p className="text-base text-slate-600 leading-relaxed max-w-xl mb-7">
              Tải ảnh ghi chú trên bảng tại trung tâm để AI tách từ vựng kèm IPA, mẹo sửa âm cuối cho người Việt, tự sinh hội thoại Shadowing và xếp lịch ôn tập đúng Thời điểm vàng.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => onNavigate('scan')}
              className="inline-flex items-center gap-2 px-5 py-3 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors whitespace-nowrap"
            >
              <Camera className="w-4 h-4" />
              Quét ảnh bảng lớp ngay
            </button>
            <button
              type="button"
              onClick={() => onNavigate('srs')}
              className="inline-flex items-center gap-2 px-5 py-3 text-sm font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap"
            >
              Ôn {dueItems.length} từ đến hạn
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Right visual proof: Whiteboard-to-Lesson Preview */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl overflow-hidden flex flex-col">
          <div className="relative flex-1 min-h-[200px] bg-slate-100 overflow-hidden">
            <img
              src={SAMPLE_WHITEBOARD_IMAGE}
              alt="Ảnh mẫu bảng lớp học tiếng Anh Unit 4 Workplace Communication"
              referrerPolicy="no-referrer"
              className="w-full h-full object-cover"
            />
          </div>
          <div className="p-4 sm:p-5 bg-white border-t border-slate-100 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs text-slate-500">
                Bảng lớp mẫu · 6 từ vựng trọng tâm
              </p>
              <p className="font-display text-base font-semibold text-slate-950 truncate">
                Unit 4: Workplace Communication
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('scan')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-sky-700 bg-sky-50 hover:bg-sky-100 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              Thử quét AI
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </section>

      {/* Full-width 4-Column KPI Strip Below Hero */}
      <section
        aria-label="Chỉ số học tập hôm nay"
        className="grid grid-cols-2 lg:grid-cols-4 gap-4"
      >
        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs text-slate-500 mb-1">Thời điểm vàng · Cần ôn</p>
          <p className="font-mono text-2xl font-semibold text-amber-700 tabular-nums">
            {dueItems.length} từ
          </p>
          <p className="text-xs text-slate-500 mt-1">
            {dueItems.length > 0 ? 'Sẵn sàng ôn tập ngay' : 'Đã hoàn thành hôm nay'}
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs text-slate-500 mb-1">Tổng vốn từ vựng</p>
          <p className="font-mono text-2xl font-semibold text-slate-950 tabular-nums">
            {vocab.length} từ
          </p>
          <p className="text-xs text-slate-500 mt-1">
            {masteredCount} từ nhớ sâu (Cấp 4–5)
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs text-slate-500 mb-1">Chuỗi học liên tục</p>
          <p className="font-mono text-2xl font-semibold text-emerald-700 tabular-nums">
            {profile.streakDays} ngày
          </p>
          <p className="text-xs text-slate-500 mt-1">
            Mục tiêu {profile.dailyGoal} lượt/ngày
          </p>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <p className="text-xs text-slate-500 mb-1">Bài nghe & Shadowing</p>
          <p className="font-mono text-2xl font-semibold text-sky-700 tabular-nums">
            {lessons.length} bài
          </p>
          <p className="text-xs text-slate-500 mt-1">
            {profile.totalReviews} lượt ôn tích lũy
          </p>
        </div>
      </section>

      {/* Memory Distribution (MochiMochi 5-Stage Mastery Bar) + Recent Shadowing Episodes */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6">
          <div className="flex items-baseline justify-between gap-4 mb-6">
            <div>
              <h2 className="font-display text-lg font-semibold text-slate-950">
                Biểu đồ ghi nhớ 5 cấp độ (SRS)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Phân bổ vốn từ theo độ bền trí nhớ dài hạn
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('srs')}
              className="text-xs font-semibold text-sky-700 hover:text-sky-800 whitespace-nowrap"
            >
              Vào phiên ôn tập
            </button>
          </div>

          <div className="grid grid-cols-5 gap-3 items-end h-40 pt-4">
            {distribution.map((stage) => {
              const heightPct = Math.max(12, stage.percent);
              const barColors = [
                'bg-amber-500',
                'bg-amber-400',
                'bg-sky-500',
                'bg-sky-600',
                'bg-emerald-600',
              ];
              return (
                <div key={stage.level} className="flex flex-col items-center h-full justify-end">
                  <span className="font-mono text-xs font-semibold text-slate-800 tabular-nums mb-1.5">
                    {stage.count}
                  </span>
                  <div className="w-full bg-slate-100 rounded-t-md h-24 flex items-end overflow-hidden">
                    <div
                      className={`w-full rounded-t-md transition-all duration-300 ${barColors[stage.level - 1]}`}
                      style={{ height: `${stage.count === 0 ? 8 : heightPct}%` }}
                    />
                  </div>
                  <span className="text-xs font-medium text-slate-600 mt-2">
                    Cấp {stage.level}
                  </span>
                </div>
              );
            })}
          </div>

          <div className="mt-5 pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
            <span>Cấp 1: Ôn sau 10 phút</span>
            <span aria-hidden="true">·</span>
            <span>Cấp 3: Ôn sau 3 ngày</span>
            <span aria-hidden="true">·</span>
            <span>Cấp 5: Ghi nhớ sâu 21 ngày</span>
          </div>
        </div>

        {/* Recent Listening & Shadowing Episodes */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 flex flex-col justify-between">
          <div>
            <div className="flex items-baseline justify-between gap-4 mb-4">
              <h2 className="font-display text-lg font-semibold text-slate-950">
                Bài nghe & Shadowing gần đây
              </h2>
              <button
                type="button"
                onClick={() => onNavigate('shadowing')}
                className="text-xs font-semibold text-sky-700 hover:text-sky-800 whitespace-nowrap"
              >
                Mở phòng luyện
              </button>
            </div>

            <div className="divide-y divide-slate-100">
              {lessons.slice(0, 3).map((lesson) => (
                <div key={lesson.id} className="py-3.5 first:pt-1 last:pb-0 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-900 truncate">
                      {lesson.title}
                    </p>
                    <p className="text-xs text-slate-500 mt-0.5">
                      {lesson.level} · {lesson.topic} · {lesson.dialogueLines.length} câu thoại
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onOpenLessonInShadowing(lesson.id)}
                    aria-label={`Luyện shadowing bài ${lesson.title}`}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-sky-700 bg-sky-50 hover:bg-sky-100 rounded-md transition-colors whitespace-nowrap shrink-0"
                  >
                    <Headphones className="w-3.5 h-3.5" />
                    Shadowing
                  </button>
                </div>
              ))}
            </div>
          </div>

          <button
            type="button"
            onClick={() => onNavigate('practice')}
            className="mt-5 w-full py-2.5 px-4 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors text-center"
          >
            Làm bài tập 4 kỹ năng & Roleplay từ kho từ vựng
          </button>
        </div>
      </section>

      {/* Personal Vocabulary Vault */}
      <section className="bg-white border border-slate-200 rounded-xl p-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-5 border-b border-slate-100">
          <div>
            <h2 className="font-display text-xl font-semibold text-slate-950">
              Kho từ vựng cá nhân (Vốn liếng của bạn)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Tất cả từ vựng trích xuất từ ảnh bảng, bài Shadowing hoặc thêm tay đều tự động tạo bài tập và lịch ôn
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <AccentToggle />
            <button
              type="button"
              onClick={() => setShowAddForm((prev) => !prev)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              {showAddForm ? 'Đóng biểu mẫu' : 'Thêm từ thủ công'}
            </button>
          </div>
        </div>

        {/* Optional Add Manual Word Form */}
        {showAddForm && (
          <form
            onSubmit={handleManualSubmit}
            className="my-5 p-5 bg-slate-50 border border-slate-200 rounded-lg space-y-4"
          >
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label htmlFor="manual-term" className="block text-xs font-medium text-slate-700 mb-1">
                  Từ / Cụm tiếng Anh *
                </label>
                <input
                  id="manual-term"
                  type="text"
                  value={newTerm}
                  onChange={(e) => setNewTerm(e.target.value)}
                  placeholder="Ví dụ: streamline"
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>
              <div>
                <label htmlFor="manual-ipa" className="block text-xs font-medium text-slate-700 mb-1">
                  Phiên âm IPA
                </label>
                <input
                  id="manual-ipa"
                  type="text"
                  value={newIpa}
                  onChange={(e) => setNewIpa(e.target.value)}
                  placeholder="/ˈstriːm.laɪn/"
                  className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>
              <div>
                <label htmlFor="manual-pos" className="block text-xs font-medium text-slate-700 mb-1">
                  Từ loại
                </label>
                <select
                  id="manual-pos"
                  value={newPos}
                  onChange={(e) => setNewPos(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                >
                  <option value="verb">verb</option>
                  <option value="noun">noun</option>
                  <option value="adj">adj</option>
                  <option value="phrase">phrase</option>
                  <option value="phrasal verb">phrasal verb</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="manual-meaning" className="block text-xs font-medium text-slate-700 mb-1">
                  Nghĩa tiếng Việt *
                </label>
                <input
                  id="manual-meaning"
                  type="text"
                  value={newMeaning}
                  onChange={(e) => setNewMeaning(e.target.value)}
                  placeholder="tinh gọn quy trình, tối ưu hóa"
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>
              <div>
                <label htmlFor="manual-example" className="block text-xs font-medium text-slate-700 mb-1">
                  Câu ví dụ tiếng Anh
                </label>
                <input
                  id="manual-example"
                  type="text"
                  value={newExampleEn}
                  onChange={(e) => setNewExampleEn(e.target.value)}
                  placeholder="We want to streamline our onboarding flow."
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
                />
              </div>
            </div>

            {formError && <p className="text-xs font-medium text-rose-700">{formError}</p>}

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowAddForm(false)}
                className="px-3.5 py-2 text-xs font-medium text-slate-600 hover:text-slate-900"
              >
                Hủy
              </button>
              <button
                type="submit"
                className="px-4 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors"
              >
                Lưu vào Kho từ vựng
              </button>
            </div>
          </form>
        )}

        {/* Search + Segmented Filter Bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 py-4">
          <div className="relative flex-1 max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              aria-label="Tìm kiếm từ vựng"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm từ tiếng Anh, nghĩa tiếng Việt hoặc ví dụ..."
              className="w-full pl-9 pr-3 py-2 text-sm bg-slate-50 border border-slate-200 rounded-lg focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-600"
            />
          </div>

          <div
            role="tablist"
            aria-label="Lọc kho từ vựng"
            className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start"
          >
            {(
              [
                { id: 'all', label: `Tất cả (${vocab.length})` },
                { id: 'due', label: `Cần ôn (${dueItems.length})` },
                { id: 'mastered', label: `Nhớ sâu (${masteredCount})` },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={filter === tab.id}
                onClick={() => setFilter(tab.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  filter === tab.id
                    ? 'bg-white text-slate-950 shadow-xs'
                    : 'text-slate-600 hover:text-slate-950'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Vocabulary List (Clean unboxed metadata with typographic separators) */}
        {filteredVocab.length === 0 ? (
          <div className="py-12 text-center text-sm text-slate-500">
            Không tìm thấy từ vựng phù hợp. Hãy thử đổi bộ lọc hoặc quét ảnh bảng mới.
          </div>
        ) : (
          <div className="divide-y divide-slate-100">
            {filteredVocab.map((item) => {
              const isDue = item.nextReviewAt <= nowMs;
              const stageInfo = SRS_LEVEL_LABELS[item.srsLevel] || SRS_LEVEL_LABELS[1];
              if (editingVocabId === item.id) {
                return (
                  <div key={item.id} className="py-3">
                    <VocabEditForm
                      item={item}
                      compact
                      onSave={onUpdateVocab}
                      onCancel={() => setEditingVocabId(null)}
                    />
                  </div>
                );
              }
              return (
                <article
                  key={item.id}
                  className="py-4 flex flex-col sm:flex-row sm:items-start justify-between gap-4"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
                      <h3 className="font-display text-base font-semibold text-slate-950">
                        {item.term}
                      </h3>
                      <span className="font-mono text-xs text-slate-500">{item.ipa}</span>
                      <span aria-hidden="true" className="text-slate-300">
                        ·
                      </span>
                      <span className="text-xs text-slate-500">{item.partOfSpeech}</span>
                      <span aria-hidden="true" className="text-slate-300">
                        ·
                      </span>
                      <span
                        className={`text-xs font-medium ${
                          isDue ? 'text-amber-700' : 'text-emerald-700'
                        }`}
                      >
                        {isDue
                          ? `Đến hạn ôn · ${stageInfo.title}`
                          : `${stageInfo.title} · Ôn sau ${formatIntervalVi(item.intervalMinutes)}`}
                      </span>
                    </div>

                    <p className="text-sm font-medium text-slate-800">{item.meaningVi}</p>
                    <p className="text-sm text-slate-600">{item.exampleEn}</p>
                    {item.pronunciationTip && (
                      <p className="text-xs text-slate-500">
                        Mẹo phát âm: {item.pronunciationTip}
                      </p>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleSpeak(item, 'fast')}
                      aria-label={`Nghe phát âm từ ${item.term}`}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap"
                    >
                      <Volume2 className="w-3.5 h-3.5" />
                      {speakingId === item.id ? 'Đang đọc...' : 'Nghe'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSpeak(item, 'ai')}
                      disabled={aiSpeakingId === item.id}
                      title="Nghe phát âm chuẩn bằng giọng AI (tự lưu cache vào máy)"
                      aria-label={`Nghe AI từ ${item.term}`}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:text-sky-700 hover:bg-sky-50 rounded-md transition-colors whitespace-nowrap disabled:opacity-60"
                    >
                      {aiSpeakingId === item.id ? (
                        <Loader2 className="w-3 h-3 animate-spin text-sky-600" />
                      ) : (
                        <Sparkles className="w-3 h-3" />
                      )}
                      Nghe AI
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmDeleteVocabId(null);
                        setEditingVocabId(item.id);
                      }}
                      aria-label={`Chỉnh sửa từ ${item.term}`}
                      title="Chỉnh sửa từ vựng"
                      className="p-2 text-slate-400 hover:text-sky-700 hover:bg-sky-50 rounded-md transition-colors"
                    >
                      <Pencil className="w-4 h-4" />
                    </button>
                    {confirmDeleteVocabId === item.id ? (
                      <div className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-rose-200 bg-rose-50 text-xs">
                        <button
                          type="button"
                          onClick={() => {
                            onDeleteVocab(item.id);
                            setConfirmDeleteVocabId(null);
                          }}
                          className="px-2 py-0.5 font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded transition-colors whitespace-nowrap"
                        >
                          Xóa
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteVocabId(null)}
                          className="px-1 py-0.5 text-slate-600 hover:text-slate-900 whitespace-nowrap"
                        >
                          Hủy
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteVocabId(item.id)}
                        aria-label={`Xóa từ ${item.term}`}
                        title="Xóa từ vựng"
                        className="p-2 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-md transition-colors"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
