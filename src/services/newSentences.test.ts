import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReviewSentenceDraft, Word } from '../types';
import { acceptDraft, chooseSentence, clearNewSentences, composeSentence, hasUnused, loadNewSentences, offerWords, saveNewSentence, stillUsable, type NewSentence } from './newSentences';

const { write, check } = vi.hoisted(() => ({ write: vi.fn(), check: vi.fn() }));
vi.mock('./openai', () => ({ writeReviewSentences: write, checkReviewSentences: check }));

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
        expect(chooseSentence(word, shown, new Set())?.id).toBe('alt');
        expect(chooseSentence(word, [...shown, entry('frisch')], new Set())?.id).toBe('frisch');
        expect(hasUnused(word, shown)).toBe(false);
        expect(hasUnused(word, [...shown, entry('frisch')])).toBe(true);
    });
    it('不用被否掉的、单词改过之后作废的，和会提前露出后面答案的', () => {
        expect(chooseSentence(word, [entry('falsch', { rejected: true })], new Set())).toBeUndefined();
        expect(chooseSentence({ ...word, meaning: '致电' }, [entry('a')], new Set())).toBeUndefined();
        expect(stillUsable({ ...word, word: 'telefonieren' }, entry('a'))).toBe(false);
        expect(stillUsable({ ...word, example: '改过例句不影响新句子' }, entry('a'))).toBe(true);
        const spoiler = entry('a', { others: [{ wordId: 'word-b', text: 'Ecke' }] });
        expect(chooseSentence(word, [spoiler], new Set(['word-b']))).toBeUndefined();
        expect(chooseSentence(word, [spoiler], new Set(['word-c']))).toBe(spoiler);
    });
});

describe('给模型挑的已存单词', () => {
    it('只给同语言的短词，不给自己、近两天要问的、还没同步的和同一句例句里的', () => {
        const words = [word, corner, other('word-c', 'corner', { language: 'en' }), other('word-d', 'heute'), other('temp_1', 'neu'), other('word-e', 'dich', { example: word.example }), other('word-f', 'wie komme ich zu')];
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
        ['答案在别处又出现一次', { sentence: 'Sie ruft an, weil anrufen leicht ist.' }],
    ])('不要：%s', (_, change) => { expect(acceptDraft(word, draft(change), [corner])).toBeNull(); });
    it('不要以前用过的句子', () => { expect(acceptDraft(word, draft(), [], [draft().sentence])).toBeNull(); });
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
        expect(stillUsable(word, written!)).toBe(true);
        expect(write.mock.calls[0].slice(1, 3)).toEqual([[word.example, 'Alt.'], ['die Ecke']]);
        // 位置对不上的那句没有送去检查
        expect(check.mock.calls[0][1]).toHaveLength(2);
    });
    it('都有毛病时不用，也不把没查过的拿来问', async () => {
        write.mockResolvedValue([draft()]);
        check.mockResolvedValue([]);
        expect(await composeSentence('user-a', word, [], [corner], 'key')).toBeNull();
        write.mockResolvedValue([draft({ target: ['fehlt'] })]);
        check.mockClear();
        expect(await composeSentence('user-a', word, [], [corner], 'key')).toBeNull();
        expect(check).not.toHaveBeenCalled();
    });
    it('AI 服务出错时抛出，让后台停下来', async () => {
        write.mockResolvedValue(null);
        await expect(composeSentence('user-a', word, [], [], 'key')).rejects.toThrow();
        write.mockResolvedValue([draft()]); check.mockResolvedValue(null);
        await expect(composeSentence('user-a', word, [], [], 'key')).rejects.toThrow();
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
    });
});
