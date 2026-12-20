const DB_NAME = 'boardlingo_dict_cache_v1';
const STORE_NAME = 'dict_entries';
const DB_VERSION = 1;
const MAX_DICT_ENTRIES = 500;

export interface CachedDictionaryEntry {
  key: string; // normalized lowercase lookup key
  term: string;
  ipa: string;
  partOfSpeech: string;
  meaningVi: string;
  definitionEn?: string;
  exampleEn: string;
  exampleVi: string;
  collocations: string[];
  pronunciationTip: string;
  audioUrl?: string;
  source: 'dictionary' | 'ai';
  lastAccessedAtMs: number;
}

function normalizeDictKey(word: string): string {
  return word.trim().toLowerCase().replace(/[^a-z'-]/g, '');
}

function openDictDb(): Promise<IDBDatabase> {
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
    req.onerror = () => reject(req.error || new Error('Failed to open dictionary cache DB'));
  });
}

export async function loadDictEntryFromDb(
  word: string,
): Promise<CachedDictionaryEntry | null> {
  const key = normalizeDictKey(word);
  if (!key) return null;
  try {
    const db = await openDictDb();
    const record = await new Promise<CachedDictionaryEntry | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () =>
        resolve((req.result as CachedDictionaryEntry | undefined) || null);
      req.onerror = () => reject(req.error || new Error('Failed to read dictionary entry'));
    });
    db.close();
    return record;
  } catch {
    return null;
  }
}

export async function saveDictEntryToDb(
  lookupWord: string,
  entry: Omit<CachedDictionaryEntry, 'key' | 'lastAccessedAtMs'>,
): Promise<void> {
  const keys = Array.from(
    new Set([normalizeDictKey(lookupWord), normalizeDictKey(entry.term)].filter(Boolean)),
  );
  if (keys.length === 0) return;

  try {
    const db = await openDictDb();
    const now = Date.now();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const key of keys) {
        store.put({
          ...entry,
          key,
          lastAccessedAtMs: now,
        } satisfies CachedDictionaryEntry);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to save dictionary entry'));
    });

    // Enforce bounded LRU cache cap
    try {
      const count = await new Promise<number>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).count();
        req.onsuccess = () => resolve(req.result || 0);
        req.onerror = () => reject(req.error);
      });
      if (count > MAX_DICT_ENTRIES) {
        const overflow = count - MAX_DICT_ENTRIES;
        await new Promise<void>((resolve) => {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const idx = tx.objectStore(STORE_NAME).index('lastAccessedAtMs');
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
    // Gracefully degrade if IndexedDB is blocked
  }
}
