import { describe, it, expect } from 'vitest';
import { dropOldWordAudio, forgetAudio, generateCacheKey, getCachedAudio, oldWordKey, setCachedAudio } from './audioCache';

describe('generateCacheKey', () => {
    it('formats key as "{language}_{text}"', () => {
        expect(generateCacheKey('en', 'hello', 'sentence')).toBe('en_hello');
        expect(generateCacheKey('de', 'hallo', 'sentence')).toBe('de_hallo');
    });

    it('lowercases the text portion', () => {
        expect(generateCacheKey('en', 'Hello', 'sentence')).toBe('en_hello');
        expect(generateCacheKey('en', 'HELLO', 'sentence')).toBe('en_hello');
        expect(generateCacheKey('de', 'GeMüTlIcH', 'sentence')).toBe('de_gemütlich');
    });

    it('trims surrounding whitespace from the text portion', () => {
        expect(generateCacheKey('en', '  hello  ', 'sentence')).toBe('en_hello');
        expect(generateCacheKey('en', '\thello\n', 'sentence')).toBe('en_hello');
    });

    it('produces the same key regardless of case or surrounding whitespace', () => {
        // Locks the contract App.tsx and TTS playback both depend on:
        // adding a word and looking it up later must yield identical cache keys.
        const a = generateCacheKey('en', '  Hello  ', 'sentence');
        const b = generateCacheKey('en', 'hello', 'sentence');
        const c = generateCacheKey('en', 'HELLO', 'sentence');
        expect(a).toBe(b);
        expect(b).toBe(c);
    });

    it('不同于旧的冒号分隔查找 key（「已缓存」喇叭指示回归）', () => {
        // VirtualWordList 曾用 `${language}:${word}`（如 en:Hello）查找缓存，
        // 与 generateCacheKey 的输出（en_hello）永不匹配，导致喇叭永远不亮。
        // 锁定唯一正确的 key 格式，读写两端都必须走 generateCacheKey。
        const key = generateCacheKey('en', 'Hello', 'sentence');
        expect(key).toBe('en_hello');
        expect(key).not.toBe('en:Hello');
    });
});

describe('单词和句子的录音分开存', () => {
    const blob = new Blob(['x']), word = generateCacheKey('de', 'Haus', 'word'), old = oldWordKey('de', 'Haus');
    it('单词带前缀，换模型以前的录音不会当成新的', () => { expect(word).toBe('word_de_haus'); expect(old).toBe('de_haus'); });
    it('新录音存下了才删旧的', async () => {
        await setCachedAudio(old, blob);
        await dropOldWordAudio('de', 'Haus'); expect(await getCachedAudio(old)).not.toBeNull();
        await setCachedAudio(word, blob);
        await dropOldWordAudio('de', 'Haus'); expect(await getCachedAudio(old)).toBeNull(); expect(await getCachedAudio(word)).not.toBeNull();
    });
    it('删单词时新旧录音一起删，删句子不碰单词的录音', async () => {
        await setCachedAudio(old, blob); await setCachedAudio(word, blob);
        await forgetAudio('de', 'Haus', 'sentence'); expect(await getCachedAudio(word)).not.toBeNull();
        await setCachedAudio(old, blob);
        await forgetAudio('de', 'Haus', 'word'); expect(await getCachedAudio(word)).toBeNull(); expect(await getCachedAudio(old)).toBeNull();
    });
});
