// IndexedDB Audio Cache Service
// Provides persistent storage for TTS audio blobs

import { createConnection } from './indexedDb';

/** 单词和句子用不同的模型朗读，录音分开存。 */
export type SpeechKind = 'word' | 'sentence';

const DB_NAME = 'vocab-tracker-audio-cache';
const DB_VERSION = 1;
const STORE_NAME = 'audio';

interface CachedAudio {
    key: string;           // "word_en_hello" or "de_das ist gut"
    audioBlob: Blob;       // Audio binary data
    size: number;          // Blob size in bytes
    createdAt: number;     // Creation timestamp
}

const getDB = createConnection(DB_NAME, DB_VERSION, db => {
    if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
    }
});

// Get cached audio by key
export async function getCachedAudio(key: string): Promise<Blob | null> {
    try {
        const db = await getDB();
        return await new Promise((resolve) => {
            const transaction = db.transaction(STORE_NAME, 'readonly');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.get(key);

            request.onsuccess = () => {
                const result = request.result as CachedAudio | undefined;
                resolve(result?.audioBlob || null);
            };

            request.onerror = () => {
                console.error('Failed to get cached audio:', request.error);
                resolve(null);
            };
        });
    } catch {
        return null;
    }
}

// Save audio to cache
export async function setCachedAudio(key: string, audioBlob: Blob): Promise<void> {
    try {
        const db = await getDB();
        return await new Promise((resolve, reject) => {
            const transaction = db.transaction(STORE_NAME, 'readwrite');
            const store = transaction.objectStore(STORE_NAME);

            const cacheEntry: CachedAudio = {
                key,
                audioBlob,
                size: audioBlob.size,
                createdAt: Date.now()
            };

            const request = store.put(cacheEntry);

            request.onsuccess = () => resolve();
            request.onerror = () => {
                console.error('Failed to cache audio:', request.error);
                reject(request.error);
            };
        });
    } catch (error) {
        console.error('Failed to set cached audio:', error);
    }
}

// Get cache statistics
export async function getCacheStats(): Promise<{ count: number; totalSize: number }> {
    try {
        const db = await getDB();
        return await new Promise((resolve) => {
            const transaction = db.transaction(STORE_NAME, 'readonly');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.getAll();

            request.onsuccess = () => {
                const entries = request.result as CachedAudio[];
                const count = entries.length;
                const totalSize = entries.reduce((sum, entry) => sum + entry.size, 0);
                resolve({ count, totalSize });
            };

            request.onerror = () => {
                resolve({ count: 0, totalSize: 0 });
            };
        });
    } catch {
        return { count: 0, totalSize: 0 };
    }
}

// Clear all cached audio
export async function clearAudioCache(): Promise<void> {
    try {
        const db = await getDB();
        return await new Promise((resolve, reject) => {
            const transaction = db.transaction(STORE_NAME, 'readwrite');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.clear();

            request.onsuccess = () => resolve();
            request.onerror = () => reject(request.error);
        });
    } catch (error) {
        console.error('Failed to clear audio cache:', error);
        throw error;
    }
}

// Delete a single cached audio by key
export async function deleteCachedAudio(key: string): Promise<void> {
    try {
        const db = await getDB();
        return await new Promise((resolve) => {
            const transaction = db.transaction(STORE_NAME, 'readwrite');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.delete(key);

            request.onsuccess = () => resolve();
            request.onerror = () => {
                console.warn('Failed to delete cached audio:', request.error);
                resolve(); // Don't throw, just log
            };
        });
    } catch (error) {
        console.warn('Failed to delete cached audio:', error);
    }
}

// Check if audio is cached (without loading the blob)
export async function isAudioCached(key: string): Promise<boolean> {
    try {
        const db = await getDB();
        return await new Promise((resolve) => {
            const transaction = db.transaction(STORE_NAME, 'readonly');
            const store = transaction.objectStore(STORE_NAME);
            const request = store.count(IDBKeyRange.only(key));

            request.onsuccess = () => resolve(request.result > 0);
            request.onerror = () => resolve(false);
        });
    } catch {
        return false;
    }
}

// 单词带前缀：换成完整版模型以前的单词录音没有前缀，不会再当成现成的来用
export function generateCacheKey(language: string, text: string, kind: SpeechKind): string {
    const key = `${language}_${text.toLowerCase().trim()}`;
    return kind === 'word' ? `word_${key}` : key;
}

/** 换模型以前的单词录音，和句子用同一种写法。只在生成不了新录音时拿来用。 */
export const oldWordKey = (language: string, text: string) => generateCacheKey(language, text, 'sentence');

/** 新的单词录音确实存下了，才删换模型以前的那一份。写法完全相同的句子和它共用一份，会一起删掉，下次点句子时重录一次。 */
export async function dropOldWordAudio(language: string, text: string): Promise<void> {
    if (await isAudioCached(generateCacheKey(language, text, 'word'))) await deleteCachedAudio(oldWordKey(language, text));
}

/** 这个词或句子不再用到时，删掉它的录音。 */
export async function forgetAudio(language: string, text: string, kind: SpeechKind): Promise<void> {
    await deleteCachedAudio(generateCacheKey(language, text, kind));
    if (kind === 'word') await deleteCachedAudio(oldWordKey(language, text));
}
