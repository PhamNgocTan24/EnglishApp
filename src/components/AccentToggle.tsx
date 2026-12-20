import React, { useEffect, useState } from 'react';
import {
  getPreferredAccent,
  setPreferredAccent,
  subscribePreferredAccent,
  type EnglishAccent,
} from '../lib/audioPlayer';

export function usePreferredAccent(): [EnglishAccent, (next: EnglishAccent) => void] {
  const [accent, setAccent] = useState<EnglishAccent>(() => getPreferredAccent());

  useEffect(() => {
    // Warm up browser speechSynthesis voice list once so the first click gets ranked voices immediately
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.getVoices();
    }
    return subscribePreferredAccent(setAccent);
  }, []);

  return [accent, setPreferredAccent];
}

interface AccentToggleProps {
  className?: string;
}

export const AccentToggle: React.FC<AccentToggleProps> = ({ className = '' }) => {
  const [accent, updateAccent] = usePreferredAccent();

  return (
    <div
      role="group"
      aria-label="Chọn giọng đọc Anh-Mỹ hoặc Anh-Anh"
      className={`inline-flex items-center gap-0.5 p-0.5 bg-slate-100 rounded-lg shrink-0 ${className}`}
    >
      <button
        type="button"
        onClick={() => updateAccent('en-US')}
        aria-pressed={accent === 'en-US'}
        title="Giọng Anh-Mỹ (US)"
        className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
          accent === 'en-US'
            ? 'bg-white text-slate-950 shadow-xs'
            : 'text-slate-600 hover:text-slate-950'
        }`}
      >
        US
      </button>
      <button
        type="button"
        onClick={() => updateAccent('en-GB')}
        aria-pressed={accent === 'en-GB'}
        title="Giọng Anh-Anh (UK)"
        className={`px-2.5 py-1 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
          accent === 'en-GB'
            ? 'bg-white text-slate-950 shadow-xs'
            : 'text-slate-600 hover:text-slate-950'
        }`}
      >
        UK
      </button>
    </div>
  );
};
