import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewSentenceDraft, Word } from '../types';
import { STORAGE_KEYS } from '../constants';
import { acceptDraft, chooseSentence, clearNewSentences, composeSentence, countFailure, countWriting, hasUnused, loadNewSentences, mayWrite, offerWords, saveNewSentence, stillUsable, type NewSentence } from './newSentences';

const { write, check } = vi.hoisted(() => ({ write: vi.fn(), check: vi.fn() }));
vi.mock('./openai', () => ({ AI_CONTENT_ERROR: '内容不能用', writeReviewSentences: write, checkReviewSentences: check }));

const word: Word = { id: 'word-a', word: 'anrufen', meaning: '打电话', language: 'de', example: 'Ich rufe dich an.', exampleCn: '我给你打电话。', category: 'daily', date: '2027-01-01', timestamp: 1 };
const other = (id: string, name: string, change: Partial<Word> = {}): Word => ({ ...word, id, word: name, meaning: name, example: `${name} steht hier.`, ...change });
const corner = other('word-b', 'die Ecke');
const draft = (change: Partial<ReviewSentenceDraft> = {}): ReviewSentenceDraft => ({
    sentence: 'Meine Schwester ruft mich oft von der Ecke an.', sentenceCn: '我姐姐常从拐角给我打电话。', target: ['ruft', 'an'], targetCn: '打电话', others: [{ word: 'die Ecke', text: 'Ecke' }], ...change,
});
const entry = (id: string, change: Partial<NewSentence> = {}): NewSentence => ({
    id, userId: 'user-a', wordId: word.id, basis: 'anrufen\n打电话', sentence: `Satz ${id}.`, sentenceCn: '句子。', target: ['Satz'], targetCn: '', others: [], createdAt: '2027-01-01T00:00:00.000Z', shownAt: null, rejected: false, ...change,
});

describe('挑一句新句子', () => {
    it('先用没出过的，再用隔得最久的', () => {
        const shown = [entry('neu', { shownAt: '2027-01-05T00:00:00.000Z' }), entry('alt', { shownAt: '2027-01-02T00:00:00.000Z' })];
        expect(chooseSentence(word, shown, [])?.id).toBe('alt');
        expect(chooseSentence(word, [...shown, entry('frisch')], [])?.id).toBe('frisch');
        expect(hasUnused(word, shown)).toBe(false);
        expect(hasUnused(word, [...shown, entry('frisch')])).toBe(true);
    });
    it('不用被否掉的、单词改过之后作废的，和会提前露出后面答案的', () => {
        expect(chooseSentence(word, [entry('falsch', { rejected: true })], [])).toBeUndefined();
        expect(chooseSentence({ ...word, meaning: '致电' }, [entry('a')], [])).toBeUndefined();
        expect(stillUsable({ ...word, word: 'telefonieren' }, entry('a'))).toBe(false);
        expect(stillUsable({ ...word, example: '改过例句不影响新句子' }, entry('a'))).toBe(true);
        const spoiler = entry('a', { others: [{ wordId: 'word-b', text: 'Ecke' }] });
        expect(chooseSentence(word, [spoiler], [corner])).toBeUndefined();
        expect(chooseSentence(word, [spoiler], [other('word-c', 'heute')])).toBe(spoiler);
        // 模型没有报告用到它，也要从句子本身看出来
        expect(chooseSentence(word, [entry('a', { sentence: 'Heute ruft sie an.' })], [other('word-c', 'heute')])).toBeUndefined();
    });
});

describe('给模型挑的已存单词', () => {
    it('只给同语言的短词，不给自己、近两天要问的、还没同步的和同一句例句里的', () => {
        const words = [word, corner, other('word-c', 'corner', { language: 'en' }), other('word-d', 'heute'), other('temp_1', 'neu'), other('word-e', 'dich', { example: word.example }), other('word-f', 'wie komme ich zu'), other('word-g', 'jemanden anrufen')];
        expect(offerWords(word, words, new Set(['word-d'])).map((item) => item.id)).toEqual(['word-b']);
    });
    it('一次最多给 80 个，每次随机换一批，不改动原来的列表', () => {
        const words = Array.from({ length: 200 }, (_, index) => other(`w${index}`, `wort${index}`)), before = [...words];
        const offered = offerWords(word, words, new Set());
        expect(new Set(offered.map((item) => item.id)).size).toBe(80);
        expect(offerWords(word, words, new Set(), () => 0)[0]).not.toBe(words[0]);
        expect(words).toEqual(before);
    });
});

describe('代码先查一遍写好的句子', () => {
    it('记下目标词的几段和用到的已存单词', () => {
        expect(acceptDraft(word, draft(), [corner])).toEqual({ sentence: draft().sentence, sentenceCn: draft().sentenceCn, target: ['ruft', 'an'], targetCn: '打电话', others: [{ wordId: 'word-b', text: 'Ecke' }] });
    });
    it.each([
        ['目标词不在句子里', { target: ['rufst', 'an'] }],
        ['把整句当成了答案', { target: ['Meine Schwester ruft mich'] }],
        ['没有中文翻译', { sentenceCn: 'My sister calls me.' }],
        ['句子太长', { sentence: `${'sehr '.repeat(15)}oft ruft sie an.` }],
        ['和原来的例句一样', { sentence: word.example, target: ['rufe', 'an'] }],
        ['答案的原形在别处又出现一次', { sentence: 'Sie ruft an, weil anrufen leicht ist.' }],
        ['答案的变形在别处又出现一次', { sentence: 'Sie ruft an, aber er ruft nie zurück.' }],
        ['中文里照写了答案', { sentenceCn: '她给我ruft一下。' }],
    ])('不要：%s', (_, change) => { expect(acceptDraft(word, draft(change), [corner])).toBeNull(); });
    it('不要以前用过的句子', () => { expect(acceptDraft(word, draft(), [], [draft().sentence])).toBeNull(); });
    it('前缀在介词短语里又出现一次是正常的；中文里出现两处就不标是哪一处', () => {
        const careful = { ...word, word: 'aufpassen', meaning: '当心' };
        expect(acceptDraft(careful, draft({ sentence: 'Pass auf die Stufe auf!', sentenceCn: '当心台阶！', target: ['Pass', 'auf'], targetCn: '当心' }), [])).toMatchObject({ targetCn: '当心' });
        expect(acceptDraft(word, draft({ sentenceCn: '她打电话，我也打电话。' }), [])).toMatchObject({ targetCn: '' });
    });
    it('列错的中文对应和别的词只是不标出来，句子照用', () => {
        const accepted = acceptDraft(word, draft({ targetCn: '致电', others: [{ word: 'die Ecke', text: 'Straße' }, { word: 'nicht gespeichert', text: 'oft' }, { word: 'die Ecke', text: 'ruft' }] }), [corner]);
        expect(accepted).toMatchObject({ targetCn: '', others: [] });
    });
});

describe('写一句并检查', () => {
    beforeEach(() => { write.mockReset(); check.mockReset(); });
    const plainDraft = draft({ sentence: 'Er ruft morgen an.', sentenceCn: '他明天打电话来。', others: [] });

    it('在没有毛病的句子里，优先挑用到已存单词的', async () => {
        write.mockResolvedValue([plainDraft, draft({ target: ['fehlt'] }), draft()]);
        check.mockResolvedValue([0, 1]);
        const written = await composeSentence('user-a', word, [entry('alt', { sentence: 'Alt.' })], [corner], 'key');
        expect(written).toMatchObject({ userId: 'user-a', wordId: word.id, sentence: draft().sentence, others: [{ wordId: 'word-b', text: 'Ecke' }], shownAt: null, rejected: false });
        expect(stillUsable(word, written as NewSentence)).toBe(true);
        expect(write.mock.calls[0].slice(1, 3)).toEqual([[word.example, 'Alt.'], ['die Ecke']]);
        // 位置对不上的那句没有送去检查
        expect(check.mock.calls[0][1]).toHaveLength(2);
    });
    it('都有毛病时不用，也不把没查过的拿来问', async () => {
        write.mockResolvedValue([draft()]);
        check.mockResolvedValue([]);
        expect(await composeSentence('user-a', word, [], [corner], 'key')).toBe('unfit');
        write.mockResolvedValue([draft({ target: ['fehlt'] })]);
        check.mockClear();
        expect(await composeSentence('user-a', word, [], [corner], 'key')).toBe('unfit');
        expect(check).not.toHaveBeenCalled();
    });
    it('分清是这个词写不出来，还是服务有问题', async () => {
        const failing = (message: string) => async (...args: unknown[]) => { (args[args.length - 1] as (text: string) => void)(message); return null; };
        write.mockImplementation(failing('网络不通'));
        expect(await composeSentence('user-a', word, [], [], 'key')).toBe('unavailable');
        write.mockImplementation(failing('内容不能用'));
        expect(await composeSentence('user-a', word, [], [], 'key')).toBe('unfit');
        write.mockReset().mockResolvedValue([draft()]); check.mockImplementation(failing('网络不通'));
        expect(await composeSentence('user-a', word, [], [], 'key')).toBe('unavailable');
    });
    it('写到一半不需要了，就不再发检查请求', async () => {
        write.mockResolvedValue([draft()]);
        expect(await composeSentence('user-a', word, [], [], 'key', () => false)).toBe('stopped');
        expect(check).not.toHaveBeenCalled();
    });
});

describe('一天写多少', () => {
    const storage = new Map<string, string>();
    beforeEach(() => { storage.clear(); vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) }); vi.useFakeTimers({ now: new Date('2027-03-10T12:00:00') }); });
    afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
    it('同一个词一天写不成两回就停，第二天再试，不影响别的词和别的账号', () => {
        countFailure('user-a', 'x'); expect(mayWrite('user-a', 'x')).toBe(true);
        countFailure('user-a', 'x'); expect(mayWrite('user-a', 'x')).toBe(false);
        expect(mayWrite('user-a', 'y')).toBe(true); expect(mayWrite('user-b', 'x')).toBe(true);
        vi.setSystemTime(new Date('2027-03-11T00:05:00'));
        expect(mayWrite('user-a', 'x')).toBe(true);
    });
    it('一天最多写 40 回，存不进本机时也数得住', () => {
        for (let i = 0; i < 40; i++) { expect(mayWrite('user-a', 'x')).toBe(true); countWriting('user-a'); }
        expect(mayWrite('user-a', 'x')).toBe(false);
        storage.set(STORAGE_KEYS.SENTENCE_WRITING, '{');
        expect(mayWrite('user-a', 'x')).toBe(true);
        vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
        for (let i = 0; i < 40; i++) countWriting('user-a');
        expect(mayWrite('user-a', 'x')).toBe(false);
    });
});

describe('保存在本机', () => {
    beforeEach(async () => { await clearNewSentences('user-a'); await clearNewSentences('user-b'); });
    it('各账号分开，每个词只留最近五句', async () => {
        for (let day = 1; day <= 7; day++) await saveNewSentence(entry(`s${day}`, { createdAt: `2027-01-0${day}T00:00:00.000Z` }));
        await saveNewSentence(entry('b', { userId: 'user-b' }));
        await saveNewSentence(entry('c', { wordId: 'word-c' }));
        expect((await loadNewSentences('user-a')).map((item) => item.id).sort()).toEqual(['c', 's3', 's4', 's5', 's6', 's7']);
        await clearNewSentences('user-a');
        expect(await loadNewSentences('user-a')).toEqual([]);
        expect(await loadNewSentences('user-b')).toHaveLength(1);
    });
    it('改动同一句时覆盖原来的', async () => {
        await saveNewSentence(entry('a'));
        await saveNewSentence(entry('a', { rejected: true }));
        expect(await loadNewSentences('user-a')).toEqual([entry('a', { rejected: true })]);
        // 另一个窗口手上还是旧内容，不能把「这句不对」盖掉
        await saveNewSentence(entry('a', { shownAt: '2027-01-05T00:00:00.000Z' }));
        expect(await loadNewSentences('user-a')).toEqual([entry('a', { rejected: true, shownAt: '2027-01-05T00:00:00.000Z' })]);
    });
});
