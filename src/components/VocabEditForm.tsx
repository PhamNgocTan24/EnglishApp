import React, { useState } from 'react';
import { Check, ChevronDown, ChevronUp, Loader2, X } from 'lucide-react';
import type { VocabItem } from '../types/learning';

export type VocabEditableFields = Pick<
  VocabItem,
  | 'term'
  | 'partOfSpeech'
  | 'ipa'
  | 'meaningVi'
  | 'exampleEn'
  | 'exampleVi'
  | 'collocations'
  | 'pronunciationTip'
>;

interface VocabEditFormProps {
  item: VocabItem;
  onSave: (vocabId: string, updated: VocabEditableFields) => Promise<void>;
  onCancel: () => void;
  compact?: boolean;
}

const COMMON_POS = [
  'noun',
  'verb',
  'adjective',
  'adverb',
  'phrasal verb',
  'idiom',
  'phrase',
  'preposition',
  'conjunction',
];

export const VocabEditForm: React.FC<VocabEditFormProps> = ({
  item,
  onSave,
  onCancel,
  compact = false,
}) => {
  const [term, setTerm] = useState(item.term);
  const [partOfSpeech, setPartOfSpeech] = useState(item.partOfSpeech);
  const [ipa, setIpa] = useState(item.ipa);
  const [meaningVi, setMeaningVi] = useState(item.meaningVi);
  const [exampleEn, setExampleEn] = useState(item.exampleEn);
  const [exampleVi, setExampleVi] = useState(item.exampleVi);
  const [pronunciationTip, setPronunciationTip] = useState(item.pronunciationTip);
  const [showMore, setShowMore] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const datalistId = `vocab-pos-options-${item.id}`;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const cleanTerm = term.trim().slice(0, 120);
    const cleanMeaning = meaningVi.trim().slice(0, 300);

    if (!cleanTerm) {
      setError('Vui lòng nhập từ tiếng Anh.');
      return;
    }
    if (!cleanMeaning) {
      setError('Vui lòng nhập nghĩa tiếng Việt.');
      return;
    }

    setError(null);
    setSaving(true);
    try {
      await onSave(item.id, {
        term: cleanTerm,
        partOfSpeech: partOfSpeech.trim().slice(0, 40) || 'word',
        ipa: ipa.trim().slice(0, 120),
        meaningVi: cleanMeaning,
        exampleEn: exampleEn.trim().slice(0, 400),
        exampleVi: exampleVi.trim().slice(0, 400),
        collocations: (item.collocations || []).slice(0, 6),
        pronunciationTip: pronunciationTip.trim().slice(0, 300),
      });
      onCancel();
    } catch {
      setError('Không thể lưu chỉnh sửa lúc này. Vui lòng thử lại.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      onSubmit={handleSubmit}
      className={`rounded-xl border border-sky-200 bg-sky-50/40 ${
        compact ? 'p-4 space-y-3' : 'p-5 space-y-4'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-sky-900">
          Chỉnh sửa thông tin từ vựng
        </span>
        <button
          type="button"
          onClick={onCancel}
          aria-label="Đóng khung chỉnh sửa"
          className="p-1 text-slate-500 hover:text-slate-900 rounded transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-700">Từ tiếng Anh</span>
          <input
            type="text"
            value={term}
            maxLength={120}
            onChange={(e) => setTerm(e.target.value)}
            placeholder="Ví dụ: reschedule"
            autoFocus
            className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
          />
        </label>

        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-700">Dạng từ</span>
          <input
            type="text"
            list={datalistId}
            value={partOfSpeech}
            maxLength={40}
            onChange={(e) => setPartOfSpeech(e.target.value)}
            placeholder="noun, verb, adjective..."
            className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
          />
          <datalist id={datalistId}>
            {COMMON_POS.map((pos) => (
              <option key={pos} value={pos} />
            ))}
          </datalist>
        </label>

        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-700">Phát âm (IPA)</span>
          <input
            type="text"
            value={ipa}
            maxLength={120}
            onChange={(e) => setIpa(e.target.value)}
            placeholder="/ˌriːˈʃed.juːl/"
            className="w-full px-3 py-2 font-mono text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
          />
        </label>

        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-700">Nghĩa tiếng Việt</span>
          <input
            type="text"
            value={meaningVi}
            maxLength={300}
            onChange={(e) => setMeaningVi(e.target.value)}
            placeholder="Nghĩa tiếng Việt ngắn gọn"
            className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
          />
        </label>
      </div>

      <div>
        <button
          type="button"
          onClick={() => setShowMore((prev) => !prev)}
          className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-sky-800 transition-colors"
        >
          {showMore ? (
            <ChevronUp className="w-3.5 h-3.5" />
          ) : (
            <ChevronDown className="w-3.5 h-3.5" />
          )}
          {showMore ? 'Ẩn ví dụ & mẹo phát âm' : 'Chỉnh thêm ví dụ & mẹo phát âm'}
        </button>

        {showMore && (
          <div className="grid grid-cols-1 gap-3 mt-3">
            <label className="block space-y-1">
              <span className="text-xs font-medium text-slate-700">Câu ví dụ (EN)</span>
              <input
                type="text"
                value={exampleEn}
                maxLength={400}
                onChange={(e) => setExampleEn(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-slate-700">Dịch ví dụ (VI)</span>
              <input
                type="text"
                value={exampleVi}
                maxLength={400}
                onChange={(e) => setExampleVi(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
            </label>
            <label className="block space-y-1">
              <span className="text-xs font-medium text-slate-700">Mẹo phát âm</span>
              <input
                type="text"
                value={pronunciationTip}
                maxLength={300}
                onChange={(e) => setPronunciationTip(e.target.value)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
              />
            </label>
          </div>
        )}
      </div>

      {error && <p className="text-xs font-medium text-rose-700">{error}</p>}

      <div className="flex items-center justify-end gap-2 pt-1">
        <button
          type="button"
          onClick={onCancel}
          disabled={saving}
          className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 rounded-lg transition-colors whitespace-nowrap"
        >
          Hủy
        </button>
        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors disabled:opacity-60 whitespace-nowrap"
        >
          {saving ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Check className="w-3.5 h-3.5" />
          )}
          Lưu thay đổi
        </button>
      </div>
    </form>
  );
};
