import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SavedSentence, Word } from '../types';
import { applyMaterialEdits, isCorrection, planSentenceEdit, planWordEdit, sentenceDraft, wordDraft, type SentenceDraft, type WordDraft } from './materialEdit';
import { discardMaterialOperation, enqueueMaterial, getMaterialOperations } from './materialStore';
import { retryFailedMaterialOperations, syncMaterialOperations } from './materialQueue';
import { addPendingWord, getAllCachedWords, markWordDeleted, setCachedWords } from './wordsCache';
import { getAllCachedSentences, setCachedSentences } from './sentencesCache';
import { generateCacheKey, getCachedAudio, setCachedAudio } from './audioCache';
import { LearningApiError } from './learningApi';

const request = vi.hoisted(() => vi.fn());
vi.mock('./learningApi', async original => ({ ...await original<typeof import('./learningApi')>(), learningRequest: request }));
vi.mock('../supabaseClient', () => ({ supabase: { auth: {} } }));

const word = (patch: Partial<Word> = {}): Word => ({
    id: crypto.randomUUID(), word: 'Riß', meaning: '裂缝', language: 'de', example: 'Die Wand hat eine Riss.', exampleCn: '墙上有条缝。',
    category: 'daily', date: '2026-09-23', timestamp: Date.parse('2026-09-23T10:00:00Z'), etymology: '编出来的来源', ...patch,
});
const sentence = (patch: Partial<SavedSentence> = {}): SavedSentence => ({
    id: crypto.randomUUID(), sentence: 'Die Wand hat eine Riss.', sentence_cn: '墙上有条缝。', language: 'de', scene: null, source_type: 'input',
    source_words: [], keywords: [], grammar: [], created_at: '2026-09-23T10:00:00Z', ...patch,
});
const editWord = (value: Word, patch: Partial<WordDraft>, words: Word[] = [value], sentences: SavedSentence[] = []) => planWordEdit(value, { ...wordDraft(value), ...patch }, words, sentences);
const editSentence = (value: SavedSentence, patch: Partial<SentenceDraft>, words: Word[] = []) => planSentenceEdit(value, { ...sentenceDraft(value), ...patch }, words);

describe('算出要改的地方', () => {
    it('只带上改过的内容，原文和译文总是一起；多一个空格或换行不算修改', () => {
        const value = word();
        expect(editWord(value, {})).toEqual([]);
        expect(editWord(value, { meaning: ' 裂缝\n' })).toEqual([]);
        expect(editWord(value, { word: ' Riss ', etymology: '' })).toEqual([{ kind: 'word', record: value, body: { word: 'Riss', etymology: '' } }]);
        expect(editWord(value, { exampleCn: '墙上有\n一条缝。', category: '' })[0].body).toEqual({ example: 'Die Wand hat eine Riss.', example_cn: '墙上有 一条缝。', category: '' });
    });
    it('同一句例句在别的词和收藏里一起改，译文只改原来相同的', () => {
        const value = word(), sibling = word({ word: 'Wand' }), own = word({ word: 'haben', exampleCn: '我自己写的译文' });
        const english = word({ language: 'en' }), unrelated = word({ word: 'Tür', example: 'Die Tür.' }), saved = sentence();
        const edits = editWord(value, { example: 'Die Wand hat einen Riss.', exampleCn: '墙上有一条裂缝。' }, [value, sibling, own, english, unrelated], [saved, sentence({ sentence: 'Hallo.' })]);
        expect(edits.slice(1)).toEqual([
            { kind: 'word', record: sibling, body: { example: 'Die Wand hat einen Riss.', example_cn: '墙上有一条裂缝。' } },
            { kind: 'word', record: own, body: { example: 'Die Wand hat einen Riss.', example_cn: '我自己写的译文' } },
            { kind: 'sentence', record: saved, body: { sentence: 'Die Wand hat einen Riss.', sentence_cn: '墙上有一条裂缝。' } },
        ]);
    });
    it('只改译文时原文也一起发，别的设备刚换过例句也不会错配', () => {
        const value = word(), sibling = word({ word: 'Wand' }), saved = sentence(), pair = { example: 'Die Wand hat eine Riss.', example_cn: '墙上有一条裂缝。' };
        expect(editWord(value, { exampleCn: pair.example_cn }, [value, sibling], [saved]).map(edit => edit.body)).toEqual([pair, pair, { sentence: pair.example, sentence_cn: pair.example_cn }]);
        expect(editSentence(saved, { sentenceCn: pair.example_cn }, [value]).map(edit => edit.body)).toEqual([{ sentence: pair.example, sentence_cn: pair.example_cn }, pair]);
        expect(editWord(value, { meaning: '裂口' })[0].body).toEqual({ meaning: '裂口' });
    });
    it('清空例句或本来就没有例句时，不动别处', () => {
        const value = word(), empty = word({ example: '', exampleCn: '' });
        expect(editWord(value, { example: '', exampleCn: '' }, [value, word()], [sentence()])).toHaveLength(1);
        expect(editWord(empty, { example: 'Neu.' }, [empty, word({ example: '', exampleCn: '' })])).toHaveLength(1);
    });
    it('改了写法，收藏的句子里记着的旧写法也跟着改', () => {
        const value = word(), saved = sentence({ sentence: 'Hier ist ein Riss in der Wand.', source_words: ['riß', 'Wand'], keywords: [{ word: 'Riß', meaning: '裂缝', partOfSpeech: 'noun' }, { word: 'Wand', meaning: '墙' }] });
        expect(editWord(value, { word: 'der Riss' }, [value], [saved])[1].body).toEqual({ source_words: ['der Riss', 'Wand'], keywords: [{ word: 'der Riss', meaning: '裂缝', partOfSpeech: 'noun' }, { word: 'Wand', meaning: '墙' }] });
        expect(editWord(value, { meaning: '裂口' }, [value], [saved])).toHaveLength(1);
        // 已经是新写法的不再改一遍
        expect(editWord(word({ word: 'haus' }), { word: 'Haus' }, [], [sentence({ sentence: 'Das Haus.', source_words: ['Haus'], keywords: [{ word: 'Haus', meaning: '房子' }] })])).toHaveLength(1);
    });
    it('换成另一个词，或者句子里写的就是旧写法时，不动句子自己的重点词', () => {
        const band = word({ word: 'Band', meaning: '乐队', example: 'Die Band spielt laut.' }), saved = sentence({ sentence: 'Die Band spielt laut.', source_words: ['Band'], keywords: [{ word: 'Band', meaning: '乐队' }] });
        expect(editWord(band, { word: 'Wirbelsäule' }, [band], [saved])).toHaveLength(1);
        expect(editWord(band, { word: 'Bank' }, [band], [saved])).toHaveLength(1);
        expect(editWord(word({ word: 'Haus' }), { word: 'Wirbelsäule' }, [], [sentence({ sentence: 'Viele Häuser.', keywords: [{ word: 'Haus', meaning: '房子' }] })])).toHaveLength(1);
        // 词形变化、两种写法都在句子里，分不清时也不动；只差大小写和冠词时跟着改
        expect(editWord(word({ word: 'drucken' }), { word: 'drücken' }, [], [sentence({ sentence: 'Er druckt den Vertrag aus.', source_words: ['drucken'] })])).toHaveLength(1);
        expect(editWord(word({ word: 'schon' }), { word: 'schön' }, [], [sentence({ sentence: 'Das ist schon schön.', source_words: ['schon'] })])).toHaveLength(1);
        expect(editWord(word({ word: 'haus' }), { word: 'das Haus' }, [], [sentence({ sentence: 'Viele Häuser.', source_words: ['haus'] })])[1].body).toEqual({ source_words: ['das Haus'] });
        // 例句连同这个词一起换了，收藏的那句跟着换
        expect(editWord(band, { word: 'Musikgruppe', example: 'Die Musikgruppe spielt laut.' }, [band], [saved])[1].body).toEqual({ sentence: 'Die Musikgruppe spielt laut.', sentence_cn: '墙上有条缝。', source_words: ['Musikgruppe'], keywords: [{ word: 'Musikgruppe', meaning: '乐队' }] });
    });
    it('改句子时，用它当例句的词一起改；重点词和语法点能改能删', () => {
        const saved = sentence({ keywords: [{ word: 'Riss', meaning: '裂缝' }], grammar: [{ point: '编的', explanation: '不存在' }] }), value = word();
        expect(editSentence(saved, { sentence: 'Die Wand hat einen Riss.' }, [value, word({ example: 'Hallo.' })])).toEqual([
            { kind: 'sentence', record: saved, body: { sentence: 'Die Wand hat einen Riss.', sentence_cn: '墙上有条缝。' } }, { kind: 'word', record: value, body: { example: 'Die Wand hat einen Riss.', example_cn: '墙上有条缝。' } },
        ]);
        expect(editSentence(saved, { keywords: [{ word: 'der Riss ', meaning: '裂缝' }], grammar: [] })[0].body).toEqual({ keywords: [{ word: 'der Riss', meaning: '裂缝' }], source_words: ['der Riss'], grammar: [] });
        expect(editSentence({ ...saved, source_type: 'combined' }, { keywords: [] })[0].body).toEqual({ keywords: [] });
        expect(editSentence(saved, {})).toEqual([]);
    });
    it('分得清改正笔误和换成另一句', () => {
        expect(isCorrection('Die Wand hat eine Riss.', 'Die Wand hat einen Riss.')).toBe(true);
        expect(isCorrection('Die Wand hat eine Riss.', 'Ich habe gestern einen Riss gesehen.')).toBe(false);
        expect(isCorrection('Hallo.', 'Hallo.')).toBe(true);
    });
});

describe('保存修改', () => {
    let owner: string;
    /** 模拟云端：修改合并到已有记录。 */
    let cloud: Map<string, Record<string, unknown>>;
    const seed = async (words: Word[], sentences: SavedSentence[] = []) => {
        await setCachedWords(words, owner); await setCachedSentences(sentences, owner);
        for (const { exampleCn, timestamp, ...value } of words) cloud.set(value.id, { ...value, example_cn: exampleCn, created_at: new Date(timestamp).toISOString() });
        for (const value of sentences) cloud.set(value.id, { ...value });
    };
    beforeEach(() => {
        owner = crypto.randomUUID(); cloud = new Map(); request.mockReset();
        request.mockImplementation(async (path: string, options: { method?: string; body?: Record<string, unknown> }) => {
            const id = path.split('/')[2] || String(options.body?.id);
            if (options.method === 'PATCH' && !cloud.has(id)) throw new LearningApiError('not_found', '没有找到这条记录', 404);
            const row = { created_at: '2026-09-23T10:00:00Z', ...cloud.get(id), ...options.body }; cloud.set(id, row); return { data: row };
        });
    });
    const sent = () => request.mock.calls.map(([path, options]) => [options.method, path.split('/')[1], options.body]);

    it('联网时确认后才算改好，编号和其余内容不变，旧写法的录音删掉', async () => {
        const value = word(), other = word({ word: 'Wand' }), saved = sentence(); await seed([value, other], [saved]);
        const audio = generateCacheKey('de', 'Riß', 'word'); await setCachedAudio(audio, new Blob(['x']));
        const edits = editWord(value, { word: 'Riss', example: 'Die Wand hat einen Riss.' }, [value, other], [saved]);
        expect(await applyMaterialEdits(owner, edits, true)).toEqual({ status: 'saved', missed: 0 });
        const pair = { example: 'Die Wand hat einen Riss.', example_cn: '墙上有条缝。' };
        expect(sent()).toEqual([['PATCH', 'words', { word: 'Riss', ...pair }], ['PATCH', 'words', pair], ['PATCH', 'sentences', { sentence: pair.example, sentence_cn: pair.example_cn }]]);
        expect((await getAllCachedWords(owner)).find(item => item.id === value.id)).toEqual({ ...value, word: 'Riss', example: 'Die Wand hat einen Riss.' });
        expect((await getAllCachedSentences(owner))[0]).toMatchObject({ id: saved.id, sentence: 'Die Wand hat einen Riss.' });
        expect(await getMaterialOperations(owner)).toEqual([]); await vi.waitFor(async () => expect(await getCachedAudio(audio)).toBeNull());
    });
    it('离线时先改本机，联网后按顺序发送；连着改两次以后一次为准', async () => {
        const value = word(); await seed([value]);
        expect((await applyMaterialEdits(owner, editWord(value, { meaning: '裂口' }), false)).status).toBe('queued');
        const [first] = await getAllCachedWords(owner); expect(first.meaning).toBe('裂口');
        await applyMaterialEdits(owner, editWord(first, { meaning: '裂缝；裂口', etymology: '' }), false);
        expect(await getAllCachedWords(owner)).toEqual([{ ...value, meaning: '裂缝；裂口', etymology: '' }]); expect(request).not.toHaveBeenCalled();
        expect(await syncMaterialOperations(owner)).toMatchObject({ synced: 2, failed: 0, pending: 0 });
        expect(cloud.get(value.id)).toMatchObject({ meaning: '裂缝；裂口', etymology: '', word: 'Riß' });
    });
    it('还没存进云端的词也能改，先新增再修改', async () => {
        const value = word(); await addPendingWord(value, owner);
        await applyMaterialEdits(owner, editWord(value, { word: 'Riss' }), false);
        await syncMaterialOperations(owner);
        expect(sent().map(([method]) => method)).toEqual(['POST', 'PATCH']); expect((await getAllCachedWords(owner)).map(item => item.word)).toEqual(['Riss']);
    });
    it('撞上已有的词或句子时不改，也不发送', async () => {
        const value = word(), other = word({ word: 'Wand' }); await seed([value, other], [sentence({ sentence: 'Hallo.' }), sentence()]);
        const result = await applyMaterialEdits(owner, editWord(value, { word: ' wand ' }), true);
        expect(result.status).toBe('rejected'); expect(result.message).toContain('「Wand」');
        const [, saved] = await getAllCachedSentences(owner), target = (await getAllCachedSentences(owner)).find(item => item.sentence !== 'Hallo.') ?? saved;
        expect((await applyMaterialEdits(owner, editSentence(target, { sentence: 'Hallo.' }), true)).status).toBe('rejected');
        expect(request).not.toHaveBeenCalled(); expect(await getMaterialOperations(owner)).toEqual([]);
        // 以前存重的两句，只改译文时照样能改
        const twin = sentence({ sentence: 'Hallo.' }); await seed([value, other], [twin, sentence({ sentence: 'Hallo.' })]);
        expect((await applyMaterialEdits(owner, editSentence(twin, { sentenceCn: '你好。' }), true)).status).toBe('saved');
        // 只改自己的大小写不算撞上
        expect((await applyMaterialEdits(owner, editWord(value, { word: 'riß' }), true)).status).toBe('saved');
    });
    it('云端拒绝时本机恢复原样，不留下失败记录，也不动别处', async () => {
        const value = word(), other = word({ word: 'Wand' }); await seed([value, other]);
        request.mockImplementation(async () => { throw new LearningApiError('duplicate_word', '生词本里已经有这个词了', 409); });
        const result = await applyMaterialEdits(owner, editWord(value, { word: 'Riss', example: 'Neu.' }, [value, other]), true);
        expect(result).toEqual({ status: 'rejected', message: '生词本里已经有这个词了', missed: 0 });
        expect(request).toHaveBeenCalledTimes(1); expect(await getMaterialOperations(owner)).toEqual([]); expect(await getAllCachedWords(owner)).toEqual(expect.arrayContaining([value, other]));
    });
    it('连不上服务器时修改留在队列里，恢复后自动发送', async () => {
        const value = word(); await seed([value]); const respond = request.getMockImplementation()!;
        request.mockImplementation(async () => { throw new LearningApiError('network_error', '连接失败'); });
        expect((await applyMaterialEdits(owner, editWord(value, { meaning: '裂口' }), true)).status).toBe('queued');
        expect((await getAllCachedWords(owner))[0].meaning).toBe('裂口');
        request.mockImplementation(respond); await syncMaterialOperations(owner);
        expect(cloud.get(value.id)!.meaning).toBe('裂口'); expect(await getMaterialOperations(owner)).toEqual([]);
    });
    it('一起改的地方有一处没成功，不影响其余的', async () => {
        const value = word(), gone = word({ word: 'Wand' }), kept = word({ word: 'haben' }); await seed([value, gone, kept]); cloud.delete(gone.id);
        const result = await applyMaterialEdits(owner, editWord(value, { example: 'Die Wand hat einen Riss.' }, [value, gone, kept]), true);
        expect(result).toEqual({ status: 'saved', missed: 1 }); expect(cloud.get(kept.id)!.example).toBe('Die Wand hat einen Riss.'); expect(await getMaterialOperations(owner)).toEqual([]);
    });
    it('离线改的内容后来被拒绝，换个写法后没存上的部分一起补发；仍被拒绝就回到原来的状态', async () => {
        const value = word(); await seed([value]);
        await applyMaterialEdits(owner, editWord(value, { word: 'Riss', meaning: '裂口' }), false);
        const respond = request.getMockImplementation()!;
        request.mockImplementation(async () => { throw new LearningApiError('duplicate_word', '已有', 409); });
        await syncMaterialOperations(owner); const [failed] = await getMaterialOperations(owner); expect(failed.status).toBe('failed');
        const [shown] = await getAllCachedWords(owner); expect(shown).toMatchObject({ word: 'Riss', meaning: '裂口' });
        expect((await applyMaterialEdits(owner, editWord(shown, { word: 'der Riss' }), true)).status).toBe('rejected');
        expect(await getMaterialOperations(owner)).toEqual([failed]); expect(await getAllCachedWords(owner)).toEqual([shown]);
        request.mockImplementation(respond);
        expect((await applyMaterialEdits(owner, editWord(shown, { word: 'der Riss' }), true)).status).toBe('saved');
        expect(cloud.get(value.id)).toMatchObject({ word: 'der Riss', meaning: '裂口' }); expect(await getMaterialOperations(owner)).toEqual([]);
    });
    it('被拒绝的改名不挡住之后的修改和删除；停止重试只作废它自己', async () => {
        const value = word(), other = word({ word: 'Wand' }); await seed([value, other]); const respond = request.getMockImplementation()!;
        request.mockImplementation(async (path: string, options: { body?: Record<string, unknown> }) => { if (options.body?.word) throw new LearningApiError('duplicate_word', '已有', 409); return respond(path, options); });
        await applyMaterialEdits(owner, editWord(value, { word: 'Riss', meaning: '错的' }), false); await applyMaterialEdits(owner, editWord(other, { word: 'Tür' }), false);
        const shown = (await getAllCachedWords(owner)).find(item => item.id === value.id)!;
        await applyMaterialEdits(owner, editWord(shown, { meaning: '裂口' }), false); await markWordDeleted(other.id, owner);
        await syncMaterialOperations(owner);
        expect(cloud.get(value.id)).toMatchObject({ word: 'Riß', meaning: '裂口' }); expect(sent().filter(([method]) => method === 'DELETE')).toHaveLength(1);
        // 改名还留着等处理，但不会用旧释义盖住刚存上的
        expect(await getAllCachedWords(owner)).toEqual([{ ...value, word: 'Riss', meaning: '裂口' }]);
        const [left, ...rest] = await getMaterialOperations(owner); expect(rest).toEqual([]); expect(left).toMatchObject({ status: 'failed', body: { word: 'Riss' } });
        await applyMaterialEdits(owner, editWord({ ...shown, meaning: '裂口' }, { etymology: '' }), false); await discardMaterialOperation(owner, left.id);
        expect((await getMaterialOperations(owner)).map(op => op.body)).toEqual([{ etymology: '' }]);
        await syncMaterialOperations(owner); expect(await getAllCachedWords(owner)).toEqual([{ ...value, meaning: '裂口', etymology: '' }]);
    });
    it('离线改的主要一处后来被拒绝，别处先不动；作废就一起撤回，改好就一起发送', async () => {
        const value = word(), other = word({ word: 'Wand' }), saved = sentence(); await seed([value, other], [saved]); const respond = request.getMockImplementation()!;
        const reject = async (path: string, options: { body?: Record<string, unknown> }) => { if (options.body?.word === 'Riss') throw new LearningApiError('duplicate_word', '已有', 409); return respond(path, options); };
        const edits = editWord(value, { word: 'Riss', example: 'Die Wand hat einen Riss.' }, [value, other], [saved]);
        request.mockImplementation(reject); await applyMaterialEdits(owner, edits, false); await syncMaterialOperations(owner);
        expect(request).toHaveBeenCalledTimes(1); expect(cloud.get(other.id)!.example).toBe(other.example);
        await discardMaterialOperation(owner, (await getMaterialOperations(owner))[0].id);
        expect(await getMaterialOperations(owner)).toEqual([]); expect(await getAllCachedWords(owner)).toEqual(expect.arrayContaining([value, other])); expect(await getAllCachedSentences(owner)).toEqual([saved]);
        await applyMaterialEdits(owner, edits, false); await syncMaterialOperations(owner);
        const shown = (await getAllCachedWords(owner)).find(item => item.id === value.id)!;
        expect(await applyMaterialEdits(owner, editWord(shown, { word: 'der Riss' }), true)).toEqual({ status: 'saved', missed: 0 });
        for (const id of [value.id, other.id]) expect(cloud.get(id)!.example).toBe('Die Wand hat einen Riss.');
        expect(cloud.get(value.id)!.word).toBe('der Riss'); expect(cloud.get(saved.id)!.sentence).toBe('Die Wand hat einen Riss.'); expect(await getMaterialOperations(owner)).toEqual([]);
    });
    it('连着两次修改都被拒绝后，再改成功或删除成功，旧的不会回来', async () => {
        const value = word(), other = word({ word: 'Wand' }); await seed([value, other]); const respond = request.getMockImplementation()!;
        request.mockImplementation(async (path: string, options: { method: string; body?: Record<string, unknown> }) => { if (options.method === 'PATCH') throw new LearningApiError('duplicate_word', '已有', 409); return respond(path, options); });
        const show = async (id: string) => (await getAllCachedWords(owner)).find(item => item.id === id)!;
        for (const item of [value, other]) { await applyMaterialEdits(owner, editWord(item, { word: `${item.word}1` }), false); await applyMaterialEdits(owner, editWord(await show(item.id), { word: `${item.word}2`, meaning: '裂口' }), false); }
        await syncMaterialOperations(owner); expect((await getMaterialOperations(owner)).filter(op => op.status === 'failed')).toHaveLength(4);
        request.mockImplementation(respond);
        expect((await applyMaterialEdits(owner, editWord(await show(value.id), { word: 'der Riss' }), true)).status).toBe('saved');
        await markWordDeleted(other.id, owner); await syncMaterialOperations(owner);
        expect(await getMaterialOperations(owner)).toEqual([]); expect(await getAllCachedWords(owner)).toEqual([{ ...value, word: 'der Riss', meaning: '裂口' }]); expect(cloud.get(value.id)).toMatchObject({ word: 'der Riss', meaning: '裂口' });
    });
    it('主要的一处被拒绝期间，跟着改的词之后的修改和删除照常发送', async () => {
        const value = word(), other = word({ word: 'Wand' }), third = word({ word: 'haben' }); await seed([value, other, third]); const respond = request.getMockImplementation()!;
        request.mockImplementation(async (path: string, options: { method: string; body?: Record<string, unknown> }) => { if (options.body?.word) throw new LearningApiError('duplicate_word', '已有', 409); return respond(path, options); });
        await applyMaterialEdits(owner, editWord(value, { word: 'Riss', example: 'Die Wand hat einen Riss.' }, [value, other, third]), false); await syncMaterialOperations(owner);
        const shown = (await getAllCachedWords(owner)).find(item => item.id === other.id)!;
        expect((await applyMaterialEdits(owner, editWord(shown, { meaning: '墙壁', example: 'Mein eigener Satz.' }), true)).status).toBe('saved');
        await markWordDeleted(third.id, owner); await syncMaterialOperations(owner);
        expect(cloud.get(other.id)).toMatchObject({ meaning: '墙壁', example: 'Mein eigener Satz.' }); expect(sent().filter(([method]) => method === 'DELETE')).toHaveLength(1);
        request.mockImplementation(respond); await retryFailedMaterialOperations(owner); await syncMaterialOperations(owner);
        expect(cloud.get(other.id)!.example).toBe('Mein eigener Satz.'); expect((await getAllCachedWords(owner)).map(item => item.word).sort()).toEqual(['Riss', 'Wand']); expect(await getMaterialOperations(owner)).toEqual([]);
    });
    it('服务器没有回应时只等一次，别处不再各等一遍', async () => {
        const value = word(), others = ['a', 'b', 'c'].map(name => word({ word: name })); await seed([value, ...others]);
        request.mockImplementation(async () => { throw new LearningApiError('network_error', '超时'); });
        expect(await applyMaterialEdits(owner, editWord(value, { example: 'Die Wand hat einen Riss.' }, [value, ...others]), true)).toEqual({ status: 'queued', missed: 0 });
        expect(request).toHaveBeenCalledTimes(1); expect(await getMaterialOperations(owner)).toHaveLength(4);
    });
    it('句子改得和另一句只差句号时不保存；自己加个句号、改成问句都可以', async () => {
        const owner = crypto.randomUUID(), saved = sentence(), other = sentence({ sentence: 'Alles klar' });
        await setCachedSentences([saved, other], owner);
        expect(await applyMaterialEdits(owner, editSentence(saved, { sentence: 'alles klar.' }), false)).toMatchObject({ status: 'rejected', message: '生词本里已经有这句话了。' });
        expect(await applyMaterialEdits(owner, editSentence(other, { sentence: 'Alles klar.' }), false)).toMatchObject({ status: 'queued' });
        expect(await applyMaterialEdits(owner, editSentence(saved, { sentence: 'Alles klar?' }), false)).toMatchObject({ status: 'queued' });
    });
    it('刚删掉重复的词就把另一个改成它，先发删除再改名', async () => {
        const value = word(), duplicate = word({ word: 'Riss' }); await seed([value, duplicate]); await markWordDeleted(duplicate.id, owner, 60_000);
        expect((await applyMaterialEdits(owner, editWord(value, { word: 'Riss' }), true)).status).toBe('saved'); expect(sent().map(([method]) => method)).toEqual(['DELETE', 'PATCH']);
    });
    it('已经删除的内容不能再改，也不会因此重新出现', async () => {
        const value = word(); await seed([value]); await markWordDeleted(value.id, owner);
        expect((await applyMaterialEdits(owner, editWord(value, { meaning: '裂口' }), false)).message).toContain('已经删除'); expect(await getAllCachedWords(owner)).toEqual([]);
    });
    it('新增被云端拒绝的词，先提示去处理同步', async () => {
        const value = word(); await addPendingWord(value, owner);
        request.mockImplementation(async () => { throw new LearningApiError('invalid_input', '格式', 400); }); await syncMaterialOperations(owner);
        expect((await applyMaterialEdits(owner, editWord(value, { meaning: '裂口' }), true)).message).toContain('还没有存进云端');
        expect(await getMaterialOperations(owner)).toHaveLength(1);
    });
    it('改过之后删除再撤销，改动还在', async () => {
        const value = word(); await seed([value]); await applyMaterialEdits(owner, editWord(value, { meaning: '裂口' }), false);
        const deletion = await markWordDeleted(value.id, owner); expect(await getAllCachedWords(owner)).toEqual([]);
        expect((await getMaterialOperations(owner)).map(op => op.action)).toEqual(['update', 'delete']); expect(deletion).toBeTruthy();
        expect(await syncMaterialOperations(owner)).toMatchObject({ synced: 2, failed: 0 });
    });
    it('旧版本留下的例句修改照常显示和发送', async () => {
        const value = word(); await seed([value]);
        await enqueueMaterial({ id: crypto.randomUUID(), user_id: owner, kind: 'word', action: 'update', record_id: value.id, record: value, body: { example: 'Neu.', example_cn: '新。' } });
        expect((await getAllCachedWords(owner))[0]).toEqual({ ...value, example: 'Neu.', exampleCn: '新。' });
        await retryFailedMaterialOperations(owner); await syncMaterialOperations(owner); expect(sent()).toEqual([['PATCH', 'words', { example: 'Neu.', example_cn: '新。' }]]);
    });
});
