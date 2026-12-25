import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS } from '../constants';
import { loadTodayRecord, saveTodayRecord } from './reviewToday';

describe('今天这一份的本机进度', () => {
    const storage = new Map<string, string>();
    beforeEach(() => {
        storage.clear();
        vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
    });
    afterEach(() => vi.unstubAllGlobals());
    const empty = { userId: 'user-a', day: '2027-03-10', done: false, repeats: [], later: [], quiet: false };

    it('只在同一账号的同一天有效', () => {
        const record = { userId: 'user-a', day: '2027-03-10', done: true, mode: 'triage' as const, repeats: [{ key: 'word:a', kind: 'recall' as const, attempt: 3 }], later: ['word:b', 'sentence:c'], quiet: true };
        saveTodayRecord(record);
        expect(loadTodayRecord('user-a', '2027-03-10')).toEqual(record);
        expect(loadTodayRecord('user-a', '2027-03-11')).toEqual({ ...empty, day: '2027-03-11' });
        expect(loadTodayRecord('user-b', '2027-03-10')).toMatchObject({ userId: 'user-b', done: false, repeats: [] });
    });
    it('记得重复的题用的是哪一句新句子', () => {
        const repeats = [{ key: 'word:a', kind: 'gap' as const, attempt: 2, sentenceId: 'satz-a' }];
        saveTodayRecord({ ...empty, repeats });
        expect(loadTodayRecord('user-a', '2027-03-10').repeats).toEqual(repeats);
        storage.set(STORAGE_KEYS.REVIEW_TODAY, JSON.stringify({ ...empty, repeats: [{ ...repeats[0], sentenceId: 1 }] }));
        expect(loadTodayRecord('user-a', '2027-03-10').repeats).toEqual([]);
    });
    it('内容损坏或存储不可用时从头开始，不报错', () => {
        storage.set(STORAGE_KEYS.REVIEW_TODAY, '{');
        expect(loadTodayRecord('user-a', '2027-03-10')).toEqual(empty);
        storage.set(STORAGE_KEYS.REVIEW_TODAY, JSON.stringify({ ...empty, mode: 'other', later: 'word:a', quiet: 1, repeats: [null, { key: 1 }, { key: 'word:a', kind: 'triage', attempt: 2 }, { key: 'word:c', kind: 'cloze' }, { key: 'word:b', kind: 'cloze', attempt: 2 }] }));
        expect(loadTodayRecord('user-a', '2027-03-10')).toEqual({ ...empty, repeats: [{ key: 'word:b', kind: 'cloze', attempt: 2 }] });
        vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
        expect(loadTodayRecord('user-a', '2027-03-10')).toEqual(empty);
        expect(() => saveTodayRecord(empty)).not.toThrow();
    });
});
