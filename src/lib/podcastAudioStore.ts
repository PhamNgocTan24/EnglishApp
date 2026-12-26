import type { PodcastDurationPreset } from '../utils/wavConcat';
import type { LineSampleRange } from '../utils/audioBatchSplit';

const DB_NAME = 'boardlingo_podcast_media_v2';
const LEGACY_DB_NAME = 'boardlingo_podcast_media_v1';
const STORE_NAME = 'podcast_audios';
const DB_VERSION = 1;

// Purge legacy v1 podcast WAVs (generated before speaker-prefix fix) so they never re-hydrate stale audio
if (typeof indexedDB !== 'undefined') {
  try {
    indexedDB.deleteDatabase(LEGACY_DB_NAME);
  } catch {
    // Ignore storage cleanup errors
  }
}

export interface StoredPodcastAudio {
  lessonId: string;
  blob: Blob;
  mimeType: string;
  durationSec: number;
  sizeBytes: number;
  durationPreset?: PodcastDurationPreset;
  lineRanges?: LineSampleRange[];
  createdAtMs: number;
}

export interface StoredPodcastMeta {
  lessonId: string;
  durationSec: number;
  sizeBytes: number;
  durationPreset?: PodcastDurationPreset;
  createdAtMs: number;
}

function openAudioDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'lessonId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open podcast audio DB'));
  });
}

export async function savePodcastAudioToDb(record: StoredPodcastAudio): Promise<void> {
  try {
    const db = await openAudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to save podcast audio'));
    });
    db.close();
  } catch {
    // Gracefully degrade if IndexedDB is blocked in private/sandboxed browsing
  }
}

export async function loadPodcastAudioFromDb(
  lessonId: string,
): Promise<StoredPodcastAudio | null> {
  try {
    const db = await openAudioDb();
    const record = await new Promise<StoredPodcastAudio | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(lessonId);
      req.onsuccess = () => resolve((req.result as StoredPodcastAudio | undefined) || null);
      req.onerror = () => reject(req.error || new Error('Failed to read podcast audio'));
    });
    db.close();
    return record;
  } catch {
    return null;
  }
}

export async function listCachedPodcastLessonIds(): Promise<Record<string, StoredPodcastMeta>> {
  try {
    const db = await openAudioDb();
    const records = await new Promise<StoredPodcastAudio[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve((req.result as StoredPodcastAudio[]) || []);
      req.onerror = () => reject(req.error || new Error('Failed to list cached podcasts'));
    });
    db.close();
    const map: Record<string, StoredPodcastMeta> = {};
    for (const r of records) {
      map[r.lessonId] = {
        lessonId: r.lessonId,
        durationSec: r.durationSec,
        sizeBytes: r.sizeBytes,
        durationPreset: r.durationPreset,
        createdAtMs: r.createdAtMs,
      };
    }
    return map;
  } catch {
    return {};
  }
}

export async function deletePodcastAudioFromDb(lessonId: string): Promise<void> {
  try {
    const db = await openAudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(lessonId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to delete podcast audio'));
    });
    db.close();
  } catch {
    // Ignore storage cleanup errors
  }
}
