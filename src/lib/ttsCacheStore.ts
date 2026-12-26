import type { EnglishAccent, TtsVoiceName } from '../utils/audioHelpers';

const DB_NAME = 'boardlingo_tts_cache_v2';
const LEGACY_DB_NAME = 'boardlingo_tts_cache_v1';
const STORE_NAME = 'tts_clips';
const DB_VERSION = 1;
const MAX_CACHED_CLIPS = 250;

// Clean up legacy v1 TTS clip store so previously sliced audio with speaker names is never replayed
if (typeof indexedDB !== 'undefined') {
  try {
    indexedDB.deleteDatabase(LEGACY_DB_NAME);
  } catch {
    // Ignore storage cleanup errors
  }
}

export interface StoredTtsClip {
  key: string;
  blob: Blob;
  mimeType: string;
  sizeBytes: number;
  accent: EnglishAccent;
  voice: TtsVoiceName;
  createdAtMs: number;
  lastAccessedAtMs: number;
}

function openTtsCacheDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        store.createIndex('lastAccessedAtMs', 'lastAccessedAtMs', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open TTS cache DB'));
  });
}

/**
 * Loads a cached AI TTS WAV Blob from IndexedDB and refreshes its LRU timestamp asynchronously.
 */
export async function loadTtsClipFromDb(key: string): Promise<Blob | null> {
  try {
    const db = await openTtsCacheDb();
    const record = await new Promise<StoredTtsClip | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve((req.result as StoredTtsClip | undefined) || null);
      req.onerror = () => reject(req.error || new Error('Failed to read TTS clip'));
    });

    if (record?.blob) {
      // Touch lastAccessedAtMs in background so frequently replayed shadowing lines stay hot
      const now = Date.now();
      if (now - (record.lastAccessedAtMs || 0) > 60_000) {
        try {
          const touchTx = db.transaction(STORE_NAME, 'readwrite');
          touchTx.objectStore(STORE_NAME).put({ ...record, lastAccessedAtMs: now });
          touchTx.oncomplete = () => db.close();
          touchTx.onerror = () => db.close();
        } catch {
          db.close();
        }
      } else {
        db.close();
      }
      return record.blob;
    }

    db.close();
    return null;
  } catch {
    return null;
  }
}

/**
 * Persists a synthesized WAV Blob to IndexedDB with automatic LRU eviction beyond 250 clips.
 */
export async function saveTtsClipToDb(entry: {
  key: string;
  blob: Blob;
  accent: EnglishAccent;
  voice: TtsVoiceName;
}): Promise<void> {
  try {
    const db = await openTtsCacheDb();
    const now = Date.now();
    const record: StoredTtsClip = {
      key: entry.key,
      blob: entry.blob,
      mimeType: entry.blob.type || 'audio/wav',
      sizeBytes: entry.blob.size,
      accent: entry.accent,
      voice: entry.voice,
      createdAtMs: now,
      lastAccessedAtMs: now,
    };

    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to save TTS clip'));
    });

    // Enforce bounded LRU cache cap without blocking playback
    try {
      const count = await new Promise<number>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).count();
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => reject(req.error);
      });

      if (count > MAX_CACHED_CLIPS) {
        const overflow = count - MAX_CACHED_CLIPS;
        await new Promise<void>((resolve) => {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          const idx = store.index('lastAccessedAtMs');
          let deleted = 0;
          const cursorReq = idx.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (cursor && deleted < overflow) {
              cursor.delete();
              deleted += 1;
              cursor.continue();
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        });
      }
    } catch {
      // Non-critical eviction error
    }

    db.close();
  } catch {
    // Gracefully degrade if IndexedDB is blocked in private/sandboxed browsing
  }
}

/**
 * Checks which of the provided TTS cache keys are currently persisted in IndexedDB.
 */
export async function getCachedTtsKeys(keys: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  if (keys.length === 0) return found;

  try {
    const db = await openTtsCacheDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      for (const key of keys) {
        const req = store.getKey(key);
        req.onsuccess = () => {
          if (req.result !== undefined) {
            found.add(key);
          }
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
    db.close();
  } catch {
    // Return empty set on storage access failure
  }
  return found;
}
