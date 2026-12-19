import { fetchTtsWord } from './aiApi';

const audioCache = new Map<string, string>();
let activeAudio: HTMLAudioElement | null = null;

export function stopActiveAudio(): void {
  if (activeAudio) {
    activeAudio.pause();
    activeAudio.currentTime = 0;
    activeAudio = null;
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
}

export function speakBrowserFallback(text: string, rate = 1.0): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      resolve();
      return;
    }
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'en-US';
    utter.rate = rate;
    utter.onend = () => resolve();
    utter.onerror = () => resolve();
    window.speechSynthesis.speak(utter);
  });
}

/**
 * Plays natural Gemini TTS audio for a word or sentence (with in-memory WAV cache),
 * falling back to Web Speech API only if the audio endpoint cannot be reached.
 */
export async function playEnglishSpeech(
  text: string,
  options?: {
    voice?: 'Kore' | 'Puck' | 'Charon' | 'Fenrir' | 'Zephyr';
    rate?: number;
    preferFastBrowser?: boolean;
  },
): Promise<{ engine: 'gemini' | 'browser' }> {
  const rate = options?.rate ?? 1.0;
  const voice = options?.voice ?? 'Kore';
  const cacheKey = `${voice}::${text.trim().toLowerCase()}`;

  stopActiveAudio();

  if (options?.preferFastBrowser) {
    await speakBrowserFallback(text, rate);
    return { engine: 'browser' };
  }

  try {
    let dataUrl = audioCache.get(cacheKey);
    if (!dataUrl) {
      const res = await fetchTtsWord({ text, voice });
      dataUrl = `data:${res.mimeType || 'audio/wav'};base64,${res.audioBase64}`;
      if (audioCache.size > 60) {
        const firstKey = audioCache.keys().next().value;
        if (firstKey) audioCache.delete(firstKey);
      }
      audioCache.set(cacheKey, dataUrl);
    }

    await new Promise<void>((resolve, reject) => {
      const audio = new Audio(dataUrl);
      audio.playbackRate = rate;
      activeAudio = audio;
      audio.onended = () => {
        if (activeAudio === audio) activeAudio = null;
        resolve();
      };
      audio.onerror = () => {
        if (activeAudio === audio) activeAudio = null;
        reject(new Error('Audio playback error'));
      };
      audio.play().catch(reject);
    });
    return { engine: 'gemini' };
  } catch {
    await speakBrowserFallback(text, rate);
    return { engine: 'browser' };
  }
}
