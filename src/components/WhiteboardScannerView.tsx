import React, { useMemo, useRef, useState } from 'react';
import {
  Camera,
  Check,
  FileImage,
  FileText,
  Headphones,
  Loader2,
  Sparkles,
  Upload,
  Volume2,
  Zap,
} from 'lucide-react';
import type { ScannedWhiteboardDraft } from '../types/learning';
import { SAMPLE_WHITEBOARD_IMAGE } from '../data/seedData';
import { playEnglishSpeech } from '../lib/audioPlayer';
import { parseManualVocabInput } from '../utils/vocabImport';

export type ScannerInputMode = 'photo' | 'manual';

export interface BatchProgressState {
  completedItems: number;
  totalItems: number;
  currentBatch: number;
  totalBatches: number;
}

export interface ScannerWorkspaceState {
  inputMode: ScannerInputMode;
  previewUrl: string | null;
  imageBase64: string | null;
  mimeType: string;
  noteContext: string;
  manualText: string;
  draft: ScannedWhiteboardDraft | null;
  selectedIndices: number[];
  alsoGenerateDialogue: boolean;
  scanBusy: boolean;
  scanBusyLabel: string;
  batchProgress: BatchProgressState | null;
  savingBusy: boolean;
  scanError: string | null;
  saveNotice: string | null;
  savedLessonId: string | null;
}

export const INITIAL_SCANNER_STATE: ScannerWorkspaceState = {
  inputMode: 'photo',
  previewUrl: null,
  imageBase64: null,
  mimeType: 'image/jpeg',
  noteContext: '',
  manualText: '',
  draft: null,
  selectedIndices: [],
  alsoGenerateDialogue: true,
  scanBusy: false,
  scanBusyLabel: 'AI đang đọc bảng...',
  batchProgress: null,
  savingBusy: false,
  scanError: null,
  saveNotice: null,
  savedLessonId: null,
};

export const SAMPLE_WHITEBOARD_FALLBACK_DRAFT: ScannedWhiteboardDraft = {
  lessonTitle: 'Unit 4: Workplace Communication',
  topic: 'Workplace Communication',
  level: 'B1',
  sceneKey: 'office',
  summaryVi:
    'Bài học bảng lớp Unit 4 gồm 6 từ vựng và cụm từ cốt lõi dùng trong họp nhóm, phân công ưu tiên, thương lượng hạn chót và trao đổi góp ý xây dựng.',
  grammarNotes: [
    'Cụm động từ cố định: collaborate closely with + someone / on + something.',
    'Cách nói tự nhiên: meet / miss / extend a deadline.',
    'Take initiative thường đứng độc lập không cần mạo từ khi nói về phẩm chất chủ động.',
  ],
  vocabulary: [
    {
      term: 'collaborate',
      ipa: '/kəˈlæb.ə.reɪt/',
      partOfSpeech: 'verb',
      meaningVi: 'hợp tác, cùng làm việc chung mục tiêu',
      exampleEn: 'Designers and engineers collaborate closely to ship on schedule.',
      exampleVi: 'Nhóm thiết kế và kỹ sư phối hợp chặt chẽ để bàn giao đúng tiến độ.',
      collocations: ['collaborate closely with', 'collaborate on a project'],
      pronunciationTip: 'Nhấn âm 2 /ˈlæb/, bật nhẹ âm cuối /t/.',
    },
    {
      term: 'deadline',
      ipa: '/ˈded.laɪn/',
      partOfSpeech: 'noun',
      meaningVi: 'hạn chót hoàn thành công việc',
      exampleEn: 'We rearranged our sprint plan to meet the tight deadline.',
      exampleVi: 'Chúng tôi sắp xếp lại kế hoạch tuần để kịp hạn chót gấp.',
      collocations: ['meet a tight deadline', 'push back a deadline'],
      pronunciationTip: 'Nhấn âm 1 /ˈded/, đọc đủ âm cuối /n/.',
    },
    {
      term: 'prioritize',
      ipa: '/praɪˈɒr.ə.taɪz/',
      partOfSpeech: 'verb',
      meaningVi: 'sắp xếp thứ tự ưu tiên theo mức độ quan trọng',
      exampleEn: 'Let us prioritize customer bugs before adding new screens.',
      exampleVi: 'Hãy ưu tiên sửa lỗi khách hàng trước khi thêm màn hình mới.',
      collocations: ['prioritize urgent tasks', 'prioritize quality'],
      pronunciationTip: 'Đuôi -ize đọc rung /z/, không bỏ âm cuối.',
    },
    {
      term: 'negotiate',
      ipa: '/nəˈɡəʊ.ʃi.eɪt/',
      partOfSpeech: 'verb',
      meaningVi: 'đàm phán, thương lượng để đạt thỏa thuận',
      exampleEn: 'He negotiated a two-day extension with the client smoothly.',
      exampleVi: 'Anh ấy đã thương lượng gia hạn thêm hai ngày với khách hàng suôn sẻ.',
      collocations: ['negotiate a deal', 'negotiate an extension'],
      pronunciationTip: 'Âm /ʃi/ mềm, chú ý bật âm /t/ ở cuối.',
    },
    {
      term: 'take initiative',
      ipa: '/teɪk ɪˈnɪʃ.ə.tɪv/',
      partOfSpeech: 'phrase',
      meaningVi: 'chủ động hành động và ra quyết định không cần đợi nhắc',
      exampleEn: 'New hires who take initiative grow much faster in the team.',
      exampleVi: 'Nhân viên mới biết chủ động thường phát triển rất nhanh trong nhóm.',
      collocations: ['take the initiative', 'show initiative'],
      pronunciationTip: 'Nhấn âm 2 /ˈnɪʃ/, nối âm nhẹ "take-i".',
    },
    {
      term: 'constructive feedback',
      ipa: '/kənˈstrʌk.tɪv ˈfiːd.bæk/',
      partOfSpeech: 'noun phrase',
      meaningVi: 'nhận xét góp ý mang tính xây dựng giúp cải thiện',
      exampleEn: 'Her constructive feedback helped me clarify my main point.',
      exampleVi: 'Những góp ý xây dựng của cô ấy giúp tôi làm rõ ý chính hơn.',
      collocations: ['give constructive feedback', 'welcome feedback'],
      pronunciationTip: 'Giữ đủ cụm phụ âm /str/ và âm cuối /k/ ở "feedback".',
    },
  ],
};

const SAMPLE_MANUAL_PHRASES = [
  'trick us - đánh lừa chúng ta',
  'misdirection - sự đánh lạc hướng',
  "it's so obvious! - quá rõ ràng luôn!",
  'majority wins - số đông thắng',
  'strategy - chiến lược',
].join('\n');

interface WhiteboardScannerViewProps {
  state: ScannerWorkspaceState;
  onUpdateState: (updater: (prev: ScannerWorkspaceState) => ScannerWorkspaceState) => void;
  onRunPhotoScan: (override?: {
    imageBase64: string;
    mimeType: string;
    noteContext?: string;
    allowSampleFallback?: boolean;
  }) => void;
  onRunManualEnrich: () => void;
  onRunManualInstantImport: () => void;
  onSaveAll: () => void;
  onOpenLessonInShadowing: (lessonId: string) => void;
}

export const WhiteboardScannerView: React.FC<WhiteboardScannerViewProps> = ({
  state,
  onUpdateState,
  onRunPhotoScan,
  onRunManualEnrich,
  onRunManualInstantImport,
  onSaveAll,
  onOpenLessonInShadowing,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [speakingTerm, setSpeakingTerm] = useState<string | null>(null);

  const parsedManualEntries = useMemo(
    () => parseManualVocabInput(state.manualText),
    [state.manualText],
  );

  async function compressDataUrl(dataUrl: string): Promise<{ b64: string; mime: string }> {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const maxDim = 1100;
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const w = Math.round(img.width * scale);
        const h = Math.round(img.height * scale);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve({ b64: dataUrl, mime: 'image/jpeg' });
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        resolve({ b64: canvas.toDataURL('image/jpeg', 0.8), mime: 'image/jpeg' });
      };
      img.onerror = () => resolve({ b64: dataUrl, mime: 'image/jpeg' });
      img.src = dataUrl;
    });
  }

  function handleFileSelected(file: File) {
    if (!file.type.startsWith('image/')) {
      onUpdateState((prev) => ({
        ...prev,
        scanError: 'Vui lòng chọn tệp hình ảnh (JPG, PNG, WEBP).',
      }));
      return;
    }
    onUpdateState((prev) => ({
      ...prev,
      scanError: null,
      saveNotice: null,
      savedLessonId: null,
      draft: null,
    }));
    const reader = new FileReader();
    reader.onload = async () => {
      const result = String(reader.result || '');
      onUpdateState((prev) => ({ ...prev, previewUrl: result }));
      const compressed = await compressDataUrl(result);
      onUpdateState((prev) => ({
        ...prev,
        mimeType: compressed.mime,
        imageBase64: compressed.b64,
      }));
    };
    reader.readAsDataURL(file);
  }

  async function handleLoadSampleWhiteboard() {
    const sampleContext = 'Ảnh chụp bảng lớp học tiếng Anh giao tiếp công sở';
    onUpdateState((prev) => ({
      ...prev,
      inputMode: 'photo',
      scanError: null,
      saveNotice: null,
      savedLessonId: null,
      previewUrl: SAMPLE_WHITEBOARD_IMAGE,
      noteContext: sampleContext,
    }));

    try {
      const resp = await fetch(SAMPLE_WHITEBOARD_IMAGE);
      const blob = await resp.blob();
      const rawBase64 = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.readAsDataURL(blob);
      });
      const compressed = await compressDataUrl(rawBase64);
      onUpdateState((prev) => ({
        ...prev,
        mimeType: compressed.mime,
        imageBase64: compressed.b64,
      }));
      onRunPhotoScan({
        imageBase64: compressed.b64,
        mimeType: compressed.mime,
        noteContext: sampleContext,
        allowSampleFallback: true,
      });
    } catch {
      onUpdateState((prev) => ({
        ...prev,
        draft: SAMPLE_WHITEBOARD_FALLBACK_DRAFT,
        selectedIndices: SAMPLE_WHITEBOARD_FALLBACK_DRAFT.vocabulary.map((_, i) => i),
      }));
    }
  }

  function toggleSelection(idx: number) {
    onUpdateState((prev) => ({
      ...prev,
      selectedIndices: prev.selectedIndices.includes(idx)
        ? prev.selectedIndices.filter((i) => i !== idx)
        : [...prev.selectedIndices, idx],
    }));
  }

  function updateVocabField(
    idx: number,
    field: 'term' | 'meaningVi' | 'ipa',
    value: string,
  ) {
    onUpdateState((prev) => {
      if (!prev.draft) return prev;
      const nextVocab = [...prev.draft.vocabulary];
      nextVocab[idx] = { ...nextVocab[idx], [field]: value };
      return { ...prev, draft: { ...prev.draft, vocabulary: nextVocab } };
    });
  }

  async function handleSpeak(term: string) {
    setSpeakingTerm(term);
    try {
      await playEnglishSpeech(term);
    } finally {
      setSpeakingTerm(null);
    }
  }

  const {
    inputMode,
    previewUrl,
    noteContext,
    manualText,
    draft,
    selectedIndices,
    alsoGenerateDialogue,
    scanBusy,
    scanBusyLabel,
    batchProgress,
    savingBusy,
    scanError,
    saveNotice,
    savedLessonId,
  } = state;

  const progressPercent = batchProgress
    ? Math.max(
        8,
        Math.min(100, Math.round((batchProgress.completedItems / Math.max(1, batchProgress.totalItems)) * 100)),
      )
    : 0;

  return (
    <div className="space-y-8 pb-20 md:pb-12">
      <div className="max-w-2xl">
        <p className="text-xs font-medium text-sky-700 mb-2">
          Whiteboard-to-Lesson AI · Nhập từ & cụm từ
        </p>
        <h1 className="font-display text-2xl sm:text-3xl font-bold text-slate-950 [text-wrap:balance]">
          Quét ảnh bảng lớp hoặc nhập nhanh từ vựng
        </h1>
        <p className="text-sm text-slate-600 mt-2 leading-relaxed">
          Tải ảnh chụp bảng/vở ghi chú hoặc dán trực tiếp danh sách từ và cụm từ của buổi học. Tiến trình AI chạy ngầm nên bạn có thể chuyển sang tab khác mà không bị mất kết quả.
        </p>
      </div>

      {/* Two-zone Split: Left Input Stage, Right Extracted Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Zone: Mode Switcher + Photo Upload OR Manual Bulk Import */}
        <section className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 space-y-5">
          {/* Segmented Input Mode Switcher */}
          <div
            role="tablist"
            aria-label="Cách nhập từ vựng buổi học"
            className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg"
          >
            <button
              type="button"
              role="tab"
              aria-selected={inputMode === 'photo'}
              onClick={() =>
                onUpdateState((prev) => ({
                  ...prev,
                  inputMode: 'photo',
                  scanError: null,
                }))
              }
              className={`inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                inputMode === 'photo'
                  ? 'bg-white text-slate-950 shadow-xs'
                  : 'text-slate-600 hover:text-slate-950'
              }`}
            >
              <Camera className="w-3.5 h-3.5" />
              Quét ảnh bảng (AI)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inputMode === 'manual'}
              onClick={() =>
                onUpdateState((prev) => ({
                  ...prev,
                  inputMode: 'manual',
                  scanError: null,
                }))
              }
              className={`inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                inputMode === 'manual'
                  ? 'bg-white text-slate-950 shadow-xs'
                  : 'text-slate-600 hover:text-slate-950'
              }`}
            >
              <FileText className="w-3.5 h-3.5" />
              Nhập nhanh từ / cụm từ
            </button>
          </div>

          {inputMode === 'photo' ? (
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const file = e.dataTransfer.files?.[0];
                if (file) handleFileSelected(file);
              }}
              className="border-2 border-dashed border-slate-300 hover:border-sky-500 rounded-xl p-6 text-center transition-colors bg-slate-50/70"
            >
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleFileSelected(file);
                }}
              />

              {previewUrl ? (
                <div className="space-y-4">
                  <img
                    src={previewUrl}
                    alt="Xem trước ảnh bảng học đã tải lên"
                    referrerPolicy="no-referrer"
                    className="w-full h-56 object-cover rounded-lg border border-slate-200"
                  />
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg transition-colors"
                    >
                      Đổi ảnh khác
                    </button>
                    <button
                      type="button"
                      onClick={() => onRunPhotoScan()}
                      disabled={scanBusy}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors disabled:opacity-60"
                    >
                      {scanBusy ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          AI đang đọc bảng...
                        </>
                      ) : (
                        <>
                          <Sparkles className="w-3.5 h-3.5" />
                          Phân tích bảng bằng AI
                        </>
                      )}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="py-6 space-y-3">
                  <div className="w-11 h-11 mx-auto rounded-lg bg-sky-50 text-sky-700 flex items-center justify-center">
                    <Upload className="w-5 h-5" />
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-slate-900">
                      Kéo thả ảnh bảng học vào đây
                    </p>
                    <p className="text-xs text-slate-500 mt-1">
                      Hỗ trợ JPG, PNG, WEBP · Chữ viết tay trên bảng trắng hoặc vở ghi
                    </p>
                  </div>
                  <div className="pt-2 flex flex-wrap items-center justify-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors"
                    >
                      <Camera className="w-3.5 h-3.5" />
                      Chọn ảnh từ máy
                    </button>
                    <button
                      type="button"
                      onClick={handleLoadSampleWhiteboard}
                      disabled={scanBusy}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg transition-colors"
                    >
                      <FileImage className="w-3.5 h-3.5" />
                      Dùng ảnh bảng mẫu lớp học
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="manual-vocab-textarea"
                  className="text-xs font-semibold text-slate-800"
                >
                  Danh sách từ / cụm từ (mỗi dòng 1 mục)
                </label>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() =>
                      onUpdateState((prev) => ({
                        ...prev,
                        manualText: SAMPLE_MANUAL_PHRASES,
                        scanError: null,
                      }))
                    }
                    className="text-xs font-medium text-sky-700 hover:underline"
                  >
                    Điền thử 5 cụm mẫu
                  </button>
                  {manualText.trim().length > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        onUpdateState((prev) => ({
                          ...prev,
                          manualText: '',
                          scanError: null,
                        }))
                      }
                      className="text-xs text-slate-500 hover:text-slate-800"
                    >
                      Xóa
                    </button>
                  )}
                </div>
              </div>

              <textarea
                id="manual-vocab-textarea"
                rows={7}
                value={manualText}
                onChange={(e) =>
                  onUpdateState((prev) => ({
                    ...prev,
                    manualText: e.target.value,
                    scanError: null,
                  }))
                }
                placeholder={`Gõ hoặc dán từng từ / cụm từ (có thể kèm nghĩa sau dấu - hoặc :)\nVí dụ:\ntrick us - đánh lừa chúng ta\nmisdirection - sự đánh lạc hướng\nit's so obvious!\nmajority wins\nstrategy`}
                className="w-full px-3.5 py-3 text-sm bg-slate-50 border border-slate-300 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-600 leading-relaxed"
              />

              <p className="text-xs text-slate-500">
                Đã nhận diện{' '}
                <span className="font-mono font-semibold text-slate-800 tabular-nums">
                  {parsedManualEntries.length}
                </span>{' '}
                từ/cụm từ · Hỗ trợ nhập tối đa 20 mục mỗi lần
              </p>

              <div className="flex flex-col sm:flex-row gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={onRunManualEnrich}
                  disabled={scanBusy || parsedManualEntries.length === 0}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors disabled:opacity-50"
                >
                  {scanBusy ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      AI đang bổ sung IPA...
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-3.5 h-3.5" />
                      AI bổ sung IPA, nghĩa & ví dụ
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={onRunManualInstantImport}
                  disabled={scanBusy || parsedManualEntries.length === 0}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
                >
                  <Zap className="w-3.5 h-3.5 text-amber-600" />
                  Nhập thẳng ngay
                </button>
              </div>
            </div>
          )}

          <div>
            <label
              htmlFor="whiteboard-context"
              className="block text-xs font-medium text-slate-700 mb-1.5"
            >
              Chủ đề / ghi chú buổi học (không bắt buộc)
            </label>
            <input
              id="whiteboard-context"
              type="text"
              value={noteContext}
              onChange={(e) =>
                onUpdateState((prev) => ({ ...prev, noteContext: e.target.value }))
              }
              placeholder="Ví dụ: Buổi 6 - Giao tiếp tranh luận, IELTS Speaking..."
              className="w-full px-3.5 py-2.5 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-600"
            />
          </div>

          {scanError && (
            <div
              role="alert"
              className="p-3.5 text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-lg leading-relaxed space-y-2"
            >
              <p>{scanError}</p>
              {inputMode === 'photo' && (
                <button
                  type="button"
                  onClick={() =>
                    onUpdateState((prev) => ({
                      ...prev,
                      inputMode: 'manual',
                      scanError: null,
                    }))
                  }
                  className="font-semibold text-sky-800 hover:underline"
                >
                  Hoặc chuyển sang Nhập nhanh từ / cụm từ bằng tay →
                </button>
              )}
            </div>
          )}

          {saveNotice && (
            <div
              role="status"
              className="p-3.5 text-xs font-medium text-emerald-900 bg-emerald-50 border border-emerald-200 rounded-lg space-y-2"
            >
              <div className="flex items-center gap-2">
                <Check className="w-4 h-4 text-emerald-700 shrink-0" />
                <span>{saveNotice}</span>
              </div>
              {savedLessonId && (
                <button
                  type="button"
                  onClick={() => onOpenLessonInShadowing(savedLessonId)}
                  className="inline-flex items-center gap-1.5 font-semibold text-sky-800 hover:underline"
                >
                  <Headphones className="w-3.5 h-3.5" />
                  Mở ngay bài hội thoại Shadowing vừa tạo →
                </button>
              )}
            </div>
          )}
        </section>

        {/* Right Zone: Structured Extraction Review & Save */}
        <section className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6">
          {scanBusy && !draft ? (
            <div className="py-16 text-center space-y-4">
              <Loader2 className="w-7 h-7 text-sky-600 animate-spin mx-auto" />
              <div className="space-y-1.5">
                <p className="text-sm font-semibold text-slate-900">
                  {scanBusyLabel}
                </p>
                {batchProgress && (
                  <p className="font-mono text-xs text-sky-700 tabular-nums">
                    Đợt {batchProgress.currentBatch}/{batchProgress.totalBatches} · Đã xong{' '}
                    {batchProgress.completedItems}/{batchProgress.totalItems} từ
                  </p>
                )}
              </div>
              {batchProgress && (
                <div className="max-w-xs mx-auto h-2 bg-slate-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-sky-600 rounded-full transition-all duration-300"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
              )}
              <p className="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
                Bạn có thể chuyển sang tab Ôn tập SRS hoặc Tổng quan trong lúc chờ — hệ thống chạy ngầm và giữ nguyên kết quả từng đợt.
              </p>
            </div>
          ) : !draft ? (
            <div className="py-14 text-center space-y-3">
              <p className="font-display text-base font-semibold text-slate-900">
                Kết quả trích xuất bài học sẽ hiển thị tại đây
              </p>
              <p className="text-sm text-slate-500 max-w-md mx-auto leading-relaxed">
                Bạn có thể chỉnh sửa lại từng từ vựng, nghe phát âm bản ngữ và chọn tạo kèm hội thoại Shadowing trước khi lưu vào Kho ôn tập hàng ngày.
              </p>
              <div className="pt-2 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  onClick={handleLoadSampleWhiteboard}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-sky-700 bg-sky-50 hover:bg-sky-100 rounded-lg transition-colors"
                >
                  Trải nghiệm với ảnh bảng mẫu Unit 4
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onUpdateState((prev) => ({
                      ...prev,
                      inputMode: 'manual',
                      manualText: prev.manualText || SAMPLE_MANUAL_PHRASES,
                    }))
                  }
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors"
                >
                  Thử nhập nhanh từ bằng tay
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-6">
              {/* Progressive Live Batch Bar while remaining batches arrive */}
              {scanBusy && batchProgress && (
                <div
                  role="status"
                  className="p-3.5 bg-sky-50 border border-sky-200 rounded-lg space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 font-semibold text-sky-900">
                      <Loader2 className="w-3.5 h-3.5 text-sky-600 animate-spin shrink-0" />
                      <span>
                        Đang bổ sung tiếp đợt {batchProgress.currentBatch}/{batchProgress.totalBatches}...
                      </span>
                    </div>
                    <span className="font-mono font-semibold text-sky-800 tabular-nums">
                      {batchProgress.completedItems}/{batchProgress.totalItems} từ ({progressPercent}%)
                    </span>
                  </div>
                  <div className="h-1.5 bg-sky-100 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-sky-600 rounded-full transition-all duration-300"
                      style={{ width: `${progressPercent}%` }}
                    />
                  </div>
                </div>
              )}

              <div className="pb-4 border-b border-slate-100">
                <p className="text-xs text-slate-500 mb-1">
                  {draft.level} · {draft.topic} · {draft.vocabulary.length} từ vựng sẵn sàng
                </p>
                <h2 className="font-display text-xl font-bold text-slate-950">
                  {draft.lessonTitle}
                </h2>
                <p className="text-sm text-slate-600 mt-1.5 leading-relaxed">
                  {draft.summaryVi}
                </p>

                {draft.grammarNotes.length > 0 && (
                  <div className="mt-4 pt-3 border-t border-slate-100">
                    <p className="text-xs font-semibold text-slate-800 mb-1.5">
                      Ghi chú bài học:
                    </p>
                    <ul className="space-y-1 text-xs text-slate-600 list-disc pl-4">
                      {draft.grammarNotes.map((note, idx) => (
                        <li key={idx}>{note}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              {/* Vocabulary cards to check/edit */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-semibold text-slate-700">
                    Chọn từ đưa vào danh sách ôn tập SRS ({selectedIndices.length}/{draft.vocabulary.length})
                  </p>
                  <button
                    type="button"
                    onClick={() =>
                      onUpdateState((prev) => ({
                        ...prev,
                        selectedIndices:
                          prev.selectedIndices.length === (prev.draft?.vocabulary.length || 0)
                            ? []
                            : (prev.draft?.vocabulary || []).map((_, i) => i),
                      }))
                    }
                    className="text-xs font-medium text-sky-700 hover:underline"
                  >
                    {selectedIndices.length === draft.vocabulary.length
                      ? 'Bỏ chọn tất cả'
                      : 'Chọn tất cả'}
                  </button>
                </div>

                <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
                  {draft.vocabulary.map((item, idx) => {
                    const checked = selectedIndices.includes(idx);
                    return (
                      <div key={idx} className="p-4 flex items-start gap-3">
                        <input
                          type="checkbox"
                          id={`extract-check-${idx}`}
                          checked={checked}
                          onChange={() => toggleSelection(idx)}
                          className="mt-1 h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-600"
                        />
                        <div className="flex-1 min-w-0 space-y-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <input
                              type="text"
                              aria-label={`Từ vựng số ${idx + 1}`}
                              value={item.term}
                              onChange={(e) => updateVocabField(idx, 'term', e.target.value)}
                              className="font-display text-sm font-semibold text-slate-950 bg-transparent border-b border-transparent hover:border-slate-300 focus:border-sky-600 focus:outline-none px-0.5"
                            />
                            <input
                              type="text"
                              aria-label={`Phiên âm từ ${item.term}`}
                              value={item.ipa}
                              onChange={(e) => updateVocabField(idx, 'ipa', e.target.value)}
                              className="font-mono text-xs text-slate-500 bg-transparent border-b border-transparent hover:border-slate-300 focus:border-sky-600 focus:outline-none w-36"
                            />
                            <span className="text-xs text-slate-400">
                              {item.partOfSpeech}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleSpeak(item.term)}
                              aria-label={`Nghe mẫu từ ${item.term}`}
                              className="ml-auto inline-flex items-center gap-1 text-xs font-medium text-sky-700 hover:text-sky-800"
                            >
                              <Volume2 className="w-3.5 h-3.5" />
                              {speakingTerm === item.term ? 'Đang phát...' : 'Nghe'}
                            </button>
                          </div>

                          <input
                            type="text"
                            aria-label={`Nghĩa tiếng Việt từ ${item.term}`}
                            value={item.meaningVi}
                            onChange={(e) => updateVocabField(idx, 'meaningVi', e.target.value)}
                            className="w-full text-sm font-medium text-slate-800 bg-transparent border-b border-transparent hover:border-slate-300 focus:border-sky-600 focus:outline-none"
                          />

                          <p className="text-xs text-slate-600">
                            {item.exampleEn} — <span className="text-slate-500">{item.exampleVi}</span>
                          </p>
                          {item.collocations.length > 0 && (
                            <p className="text-xs text-slate-500">
                              Collocations: {item.collocations.join(' · ')}
                            </p>
                          )}
                          <p className="text-xs text-amber-800">
                            Mẹo phát âm Việt: {item.pronunciationTip}
                          </p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Save Action Footer */}
              <div className="pt-4 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={alsoGenerateDialogue}
                    onChange={(e) =>
                      onUpdateState((prev) => ({
                        ...prev,
                        alsoGenerateDialogue: e.target.checked,
                      }))
                    }
                    className="h-4 w-4 rounded border-slate-300 text-sky-600 focus:ring-sky-600"
                  />
                  Tự động tạo hội thoại luyện nghe & Shadowing từ các từ này
                </label>

                <button
                  type="button"
                  onClick={onSaveAll}
                  disabled={savingBusy || scanBusy || selectedIndices.length === 0}
                  className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors whitespace-nowrap disabled:opacity-60"
                >
                  {savingBusy ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      Đang lưu & tạo bài...
                    </>
                  ) : (
                    <>
                      <Check className="w-4 h-4" />
                      Lưu {selectedIndices.length} từ vào Kho SRS
                    </>
                  )}
                </button>
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
