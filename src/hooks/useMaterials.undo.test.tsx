import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SavedSentence, SentenceInput, Word } from '../types';
import { useWords } from './useWords';
import { useSentences } from './useSentences';
import { getAllCachedWords, setCachedWords } from '../services/wordsCache';
import { getAllCachedSentences, setCachedSentences } from '../services/sentencesCache';
import { LearningApiError } from '../services/learningApi';
import { getMaterialOperations, isHeld } from '../services/materialStore';
import { sendHeldDeletes, syncMaterialOperations } from '../services/materialQueue';
import { applyMaterialEdits, planWordEdit, wordDraft } from '../services/materialEdit';
import { generateCacheKey, getCachedAudio, setCachedAudio } from '../services/audioCache';

const request = vi.hoisted(() => vi.fn());
vi.mock('../services/learningApi', async original => ({ ...await original<typeof import('../services/learningApi')>(), learningRequest: request }));
vi.mock('../supabaseClient', () => ({ supabase: {} }));
// 测试里缩短撤销期限，其余常量保持真实值。
vi.mock('../constants', async original => ({ ...await original<typeof import('../constants')>(), UNDO_HOLD: 150 }));

const newWord = { word: 'Haus', meaning: '房子', language: 'de' as const, example: 'Das Haus.', exampleCn: '房子。', category: '' as const, date: '2026-09-23', etymology: '词源' };
const existingWord = (): Word => ({ ...newWord, id: crypto.randomUUID(), timestamp: 1 });
const input: SentenceInput = { sentence: 'Ich suche ein Haus.', sentenceCn: '我在找房子。', language: 'de', scene: '租房', sourceType: 'input', sourceWords: [], keywords: [], grammar: [] };
const existingSentence = (): SavedSentence => ({ id: crypto.randomUUID(), sentence: input.sentence, sentence_cn: input.sentenceCn, language: 'de', scene: input.scene, source_type: 'input', source_words: [], keywords: [], grammar: [], created_at: '2026-09-23T10:00:00Z' });
const wordRow = (word: Word) => ({ ...word, example_cn: word.exampleCn, created_at: new Date(word.timestamp).toISOString() });
const writes = () => request.mock.calls.filter(call => call[1]?.method).map(call => call[1].method as string);

let root: Root, container: HTMLDivElement, words: ReturnType<typeof useWords>, sentences: ReturnType<typeof useSentences>;
const showToast = vi.fn();
function Probe({ owner, online = true }: { owner?: string; online?: boolean }) { words = useWords({ userId: owner, isOnline: online, showToast }); sentences = useSentences({ userId: owner, isOnline: online, showToast }); return null; }
async function until(check: () => boolean | Promise<boolean>) {
    for (let i = 0; i < 300; i++) { await act(async () => { await new Promise(done => setTimeout(done, 2)); }); if (await check()) return; }
    throw new Error('材料 hook 没有完成');
}
async function render(owner?: string, online = true) { await act(async () => root.render(<Probe owner={owner} online={online} />)); await until(() => !words.loading); }
/** 模拟云端：保存当前词句，删除后不再返回。 */
let cloud: { words: Word[] };
beforeEach(() => {
    cloud = { words: [] }; showToast.mockClear();
    request.mockReset(); request.mockImplementation(async (path: string, options?: { method?: string; body?: Record<string, unknown> }) => {
        if (options?.method === 'DELETE') cloud.words = cloud.words.filter(word => !path.includes(word.id));
        if (options?.method) return { data: { ...options.body, created_at: options.body?.created_at || new Date().toISOString() } };
        return { data: path.startsWith('/words') ? cloud.words.map(wordRow) : [], meta: { has_more: false } };
    });
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

describe('联网删除与撤销', () => {
    it('撤销期内恢复同一条记录，云端从未收到删除，复习进度不受影响', async () => {
        const owner = crypto.randomUUID(), value = existingWord(); cloud.words = [value]; await setCachedWords([value], owner); await render(owner);
        await act(async () => { expect((await words.deleteWord(value.id))?.id).toBe(value.id); });
        expect(words.words).toEqual([]);
        await act(async () => { expect(await words.restoreWord(value)).toBe(true); });
        expect(words.words.map(word => word.id)).toEqual([value.id]); expect(showToast).toHaveBeenLastCalledWith('success', '已恢复');
        await act(async () => { await new Promise(done => setTimeout(done, 300)); });
        expect(writes()).toEqual([]); expect(await getMaterialOperations(owner)).toEqual([]);
    });
    it('撤销期过后才发送删除，期间的刷新也不会让词重新出现', async () => {
        const owner = crypto.randomUUID(), value = existingWord(); cloud.words = [value]; await setCachedWords([value], owner); await render(owner);
        const audio = generateCacheKey('de', value.word, 'word'); await setCachedAudio(audio, new Blob(['x']));
        await act(async () => { await words.deleteWord(value.id); });
        await act(async () => { await words.refreshFromServer(); });
        expect(words.words).toEqual([]); expect(writes()).toEqual([]); expect(await getCachedAudio(audio)).not.toBeNull();
        await until(() => writes().length > 0);
        expect(writes()).toEqual(['DELETE']); await until(async () => !(await getMaterialOperations(owner)).length);
        expect(await getAllCachedWords(owner)).toEqual([]); await until(async () => !(await getCachedAudio(audio))); // 录音跟着删掉
    });
    it('退出或离开页面时立即发送仍在等待的删除，不影响还没删除的内容', async () => {
        const owner = crypto.randomUUID(), value = existingWord(), kept = existingWord(); kept.word = 'Baum'; cloud.words = [value, kept];
        await setCachedWords([value, kept], owner); await render(owner);
        await act(async () => { await sendHeldDeletes(owner); }); expect(writes()).toEqual([]);
        await act(async () => { await words.deleteWord(value.id); await sendHeldDeletes(owner); });
        expect(writes()).toEqual(['DELETE']); expect(cloud.words.map(word => word.id)).toEqual([kept.id]); expect(await getMaterialOperations(owner)).toEqual([]);
        // 此时再撤销，走云端恢复流程，内容不会丢
        await act(async () => { expect(await words.restoreWord(value)).toBe(true); });
        expect(words.words.map(word => word.word).sort()).toEqual(['Baum', 'Haus']);
    });
    it('删除已经发出、撤销时连不上网：先放回本机，联网后补发', async () => {
        const owner = crypto.randomUUID(), value = existingWord(), kept = existingSentence(); cloud.words = [value]; await setCachedWords([value], owner); await setCachedSentences([kept], owner); await render(owner);
        await act(async () => { await words.deleteWord(value.id); await sentences.unsaveSentence(kept.id); await sendHeldDeletes(owner); });
        await until(async () => !(await getMaterialOperations(owner)).length);
        const normal = request.getMockImplementation()!;
        request.mockImplementation(async () => { throw new LearningApiError('network_error', '连接失败'); });
        await act(async () => { expect(await words.restoreWord(value)).toBe(true); }); expect(showToast).toHaveBeenLastCalledWith('info', '已恢复到本机，稍后自动同步');
        await act(async () => { expect(await sentences.restoreSentence(kept)).toBe(true); }); expect(showToast).toHaveBeenLastCalledWith('info', '已恢复到本机，稍后自动同步');
        expect(words.words.map(word => word.word)).toEqual(['Haus']); expect(sentences.savedSentences).toHaveLength(1);
        request.mockImplementation(normal); await act(async () => { await syncMaterialOperations(owner); });
        expect(await getMaterialOperations(owner)).toEqual([]); expect(writes().filter(method => method === 'POST').length).toBeGreaterThan(1);
    });
    it('点保存后马上断网：没存到云端就不算保存成功，联网后补发', async () => {
        const owner = crypto.randomUUID(); await render(owner); const { addWord } = words, normal = request.getMockImplementation()!;
        await act(async () => root.render(<Probe owner={owner} online={false} />));
        request.mockImplementation(async () => { throw new LearningApiError('network_error', '连接失败'); });
        // 批量加词自己写提示，靠返回值判断有没有确认
        await act(async () => { expect(await addWord(newWord, { silent: true })).toBe(false); }); expect(words.words).toHaveLength(1);
        request.mockImplementation(normal); await act(async () => { await syncMaterialOperations(owner); }); expect(await getMaterialOperations(owner)).toEqual([]);
    });
    it('云端不肯删，再点撤销：要先处理，不说会自动同步', async () => {
        const owner = crypto.randomUUID(), value = existingWord(), kept = existingSentence(); await setCachedWords([value], owner); await setCachedSentences([kept], owner); await render(owner, false);
        await until(() => sentences.savedSentences.length === 1);
        const normal = request.getMockImplementation()!;
        request.mockImplementation(async (path: string, options?: { method?: string }) => { if (options?.method === 'DELETE') throw new LearningApiError('invalid_request', '无法删除', 422); return normal(path, options); });
        await act(async () => { await words.deleteWord(value.id); await sentences.unsaveSentence(kept.id); await sendHeldDeletes(owner); });
        await until(async () => (await getMaterialOperations(owner)).every(op => op.status === 'failed'));
        await act(async () => root.render(<Probe owner={owner} online />));
        await act(async () => { expect(await words.restoreWord(value)).toBe(false); }); expect(showToast).toHaveBeenLastCalledWith('error', expect.any(String));
        await act(async () => { expect(await sentences.restoreSentence(kept)).toBe(false); }); expect(showToast).toHaveBeenLastCalledWith('error', expect.any(String));
        // 断网时撤销也一样；撤销提示拿着的是断网前的函数
        const { restoreWord } = words, { restoreSentence } = sentences;
        await act(async () => root.render(<Probe owner={owner} online={false} />));
        await act(async () => { expect(await restoreWord(value)).toBe(true); }); expect(showToast).toHaveBeenLastCalledWith('info', expect.stringContaining('请到设置里处理'));
        await act(async () => { expect(await restoreSentence(kept)).toBe(true); }); expect(showToast).toHaveBeenLastCalledWith('info', expect.stringContaining('请到设置里处理'));
    });
    it('删除后马上按改好的大小写加回：按新写法保存', async () => {
        const owner = crypto.randomUUID(), value = { ...existingWord(), word: 'haus' }; cloud.words = [value]; await setCachedWords([value], owner); await render(owner);
        await act(async () => { await words.deleteWord(value.id); });
        await act(async () => { expect(await words.addWord(newWord)).toBe(true); });
        expect(writes()).toEqual(['DELETE', 'POST']); expect(words.words.map(word => word.word)).toEqual(['Haus']);
    });
    it('撤销删除后，云端拒绝过的例句修改还在', async () => {
        const owner = crypto.randomUUID(), value = existingWord(); cloud.words = [value]; await setCachedWords([value], owner); await render(owner);
        const respond = request.getMockImplementation()!;
        request.mockImplementation(async (path: string, options?: { method?: string }) => { if (options?.method === 'PATCH') throw new LearningApiError('invalid_input', '格式', 400); return respond(path, options); });
        await act(async () => { await words.updateWordExample(value.id, '新例句', '新翻译'); });
        const [rejected] = await getMaterialOperations(owner); expect(rejected.status).toBe('failed');
        await act(async () => { await words.deleteWord(value.id); }); expect(words.words).toEqual([]);
        await act(async () => { await words.restoreWord(value); });
        expect(words.words[0].example).toBe('新例句'); expect(await getMaterialOperations(owner)).toEqual([rejected]);
    });
    it('设备时钟被往回调后，删除不会一直停在撤销期', () => {
        const op = { hold_until: 1_000_000 } as Parameters<typeof isHeld>[0];
        expect(isHeld(op, 999_000)).toBe(true); expect(isHeld(op, 1_000_001)).toBe(false); expect(isHeld(op, 1_000_000 - 3_600_000)).toBe(false);
    });
    it('句子同样先保留再删除', async () => {
        const owner = crypto.randomUUID(), kept = existingSentence(); await setCachedSentences([kept], owner);
        request.mockImplementation(async (path: string, options?: { method?: string }) => options?.method ? { data: {} } : { data: path.startsWith('/sentences') ? [kept] : [], meta: {} });
        await render(owner); await until(() => sentences.savedSentences.length === 1);
        await act(async () => { await sentences.unsaveSentence(kept.id); }); expect(sentences.savedSentences).toEqual([]);
        await act(async () => { expect(await sentences.restoreSentence(kept)).toBe(true); }); expect(showToast).toHaveBeenLastCalledWith('success', '已恢复');
        expect(sentences.savedSentences.map(item => item.id)).toEqual([kept.id]); expect(writes()).toEqual([]);
        await act(async () => { await sentences.unsaveSentence(kept.id); }); await until(() => writes().length > 0); expect(writes()).toEqual(['DELETE']);
        await until(async () => !(await getAllCachedSentences(owner)).length);
    });
    it('删除后又手动加回，再点撤销不会出现两份', async () => {
        const owner = crypto.randomUUID(), value = existingWord(); cloud.words = [value]; await setCachedWords([value], owner); await render(owner);
        await act(async () => { await words.deleteWord(value.id); });
        await act(async () => { expect(await words.addWord({ ...newWord, meaning: '房屋' })).toBe(true); });
        expect(words.words).toHaveLength(1); const readded = words.words[0].id; expect(readded).not.toBe(value.id);
        await act(async () => { expect(await words.restoreWord(value)).toBe(true); });
        expect(words.words.map(word => word.id)).toEqual([readded]); expect(writes()).toEqual(['DELETE', 'POST']);
    });
    it('另一条改成了和刚删掉的一样的写法：说明没有恢复，不谎报', async () => {
        const owner = crypto.randomUUID(), value = existingWord(), other = { ...existingWord(), word: 'Hause', meaning: '在家' }, kept = existingSentence();
        const respond = request.getMockImplementation()!;
        request.mockImplementation(async (path: string, options?: { method?: string }) => options?.method === 'PATCH' ? { data: wordRow({ ...other, word: 'Haus' }) } : respond(path, options));
        cloud.words = [value, other]; await setCachedWords([value, other], owner); await setCachedSentences([kept], owner); await render(owner, false); await until(() => sentences.savedSentences.length === 1);
        await act(async () => { await words.deleteWord(value.id); });
        await act(async () => { await applyMaterialEdits(owner, planWordEdit(other, { ...wordDraft(other), word: 'Haus' }, [], []), false); }); await until(() => words.words[0].word === 'Haus');
        // 改名会先把同名的删除放行，撤销时云端可能已经删掉
        const [removal] = (await getMaterialOperations(owner)).filter(op => op.action === 'delete'); expect(isHeld(removal)).toBe(false);
        await act(async () => { await syncMaterialOperations(owner); });
        await act(async () => { expect(await words.restoreWord(value)).toBe(true); });
        expect(showToast).toHaveBeenLastCalledWith('info', '生词本里已经有「Haus」了，删掉的那一条没有恢复。'); expect(words.words.map(word => word.id)).toEqual([other.id]);
        await act(async () => { await sentences.unsaveSentence(kept.id); });
        await act(async () => { await sentences.saveSentence({ ...input, sentenceCn: '另一种译法' }); });
        await act(async () => { await syncMaterialOperations(owner); });
        await act(async () => { expect(await sentences.restoreSentence(kept)).toBe(true); });
        expect(showToast).toHaveBeenLastCalledWith('info', '生词本里已经有这句话了，删掉的那一条没有恢复。');
    });
});

describe('云端已经有同样的内容', () => {
    it('另一台设备加过的词句：说明保留原来的，不说已保存；离线补发时计入同步结果', async () => {
        const owner = crypto.randomUUID(), theirs = existingWord(), sentence = existingSentence(); await render(owner);
        request.mockImplementation(async (path: string, options?: { method?: string }) => options?.method ? { data: path === '/words' ? wordRow({ ...theirs, meaning: '家' }) : sentence } : { data: [], meta: { has_more: false } });
        await act(async () => { expect(await words.addWord(newWord)).toBe(true); });
        expect(showToast).toHaveBeenLastCalledWith('info', '该词已在生词本中，保留原来的内容');
        expect(words.words).toMatchObject([{ id: theirs.id, meaning: '家' }]);
        const onKept = vi.fn(); showToast.mockClear();
        await act(async () => { expect(await words.addWords([newWord, { ...newWord, meaning: '楼房' }], { onKept })).toBe(true); });
        expect(onKept).toHaveBeenCalledTimes(2); expect(showToast).not.toHaveBeenCalled();
        await act(async () => { expect(await sentences.saveSentence(input)).toBe(true); });
        expect(showToast).toHaveBeenLastCalledWith('info', '这句话已经存过了，保留原来的内容'); expect(sentences.savedSentences.map(item => item.id)).toEqual([sentence.id]);
        // 第一次没存上、随后自动补发成功的，再存一次不算“已经有了”
        const retried = crypto.randomUUID(); await render(retried); const normal = request.getMockImplementation()!;
        request.mockImplementation(async (_path: string, options?: { method?: string }) => { if (options?.method) throw new LearningApiError('network_error', '连接失败'); return { data: [], meta: { has_more: false } }; });
        await act(async () => { expect(await words.addWords([newWord])).toBe(false); });
        request.mockImplementation(async (path: string, options?: { method?: string; body?: Record<string, unknown> }) => options?.method ? { data: { ...options.body, created_at: new Date().toISOString() } } : normal(path, options));
        await act(async () => { await syncMaterialOperations(retried); });
        onKept.mockClear(); await act(async () => { expect(await words.addWords([newWord], { onKept })).toBe(true); }); expect(onKept).not.toHaveBeenCalled();
        request.mockImplementation(normal);
        const offline = crypto.randomUUID(); await render(offline, false); await act(async () => { await words.addWord(newWord); });
        expect(await syncMaterialOperations(offline)).toMatchObject({ synced: 1, merged: 1, failed: 0 });
    });
});

describe('刷新与保存交错', () => {
    it('刷新会说明有没有把云端内容读到本机', async () => {
        const owner = crypto.randomUUID(); await render(owner);
        await act(async () => { expect(await words.refreshFromServer()).toBe(true); });
        request.mockRejectedValue(new LearningApiError('network_error', '断网'));
        await act(async () => { expect(await words.refreshFromServer()).toBe(false); });
        // 读到一半又切回窗口：前一次被取代，以后一次的结果为准，不能当成已经读完
        request.mockImplementation((_path: string, options: { signal: AbortSignal }) => new Promise((_done, fail) => {
            options.signal.addEventListener('abort', () => fail(new Error('aborted'))); setTimeout(() => fail(new LearningApiError('network_error', '断网')), 30);
        }));
        await act(async () => { const first = words.refreshFromServer(); await new Promise(done => setTimeout(done, 10)); const second = words.refreshFromServer(); expect(await Promise.all([first, second])).toEqual([false, false]); });
    });
    it('下载词库时又保存了新内容，会重新下载而不是丢掉整份词库', async () => {
        const owner = crypto.randomUUID(); cloud.words = Array.from({ length: 5 }, (_, i) => ({ ...existingWord(), word: `Wort${i}` }));
        let release!: () => void; const gate = new Promise<void>(done => { release = done; }); let held = false;
        const respond = request.getMockImplementation()!;
        request.mockImplementation(async (path: string, options?: { method?: string }) => {
            const answer = await respond(path, options);
            if (!options?.method && path.startsWith('/words') && !held) { held = true; await gate; }
            return answer;
        });
        await act(async () => root.render(<Probe owner={owner} />)); await until(() => held);
        await act(async () => { expect(await words.addWord(newWord)).toBe(true); });
        cloud.words = [...cloud.words, words.words[0]];
        await act(async () => release()); await until(() => words.words.length === 6);
    });
    it('保存途中退出登录，同一账号重新登录后表单不会一直显示保存中', async () => {
        const owner = crypto.randomUUID(); await render(owner);
        let finish!: () => void; const respond = request.getMockImplementation()!;
        request.mockImplementation(async (path: string, options?: { method?: string; body?: Record<string, unknown> }) => { if (options?.method === 'POST') await new Promise<void>(done => { finish = done; }); return respond(path, options); });
        let saving!: Promise<boolean>; let savingSentence!: Promise<boolean>;
        await act(async () => { saving = words.addWord(newWord); await new Promise(done => setTimeout(done, 20)); });
        expect(words.syncing).toBe(true);
        await act(async () => root.render(<Probe owner={undefined} />));
        await act(async () => { finish(); await saving; });
        await render(owner); expect(words.syncing).toBe(false);
        await act(async () => { savingSentence = sentences.saveSentence(input); await new Promise(done => setTimeout(done, 20)); });
        expect(sentences.savingId).not.toBeNull();
        await act(async () => root.render(<Probe owner={undefined} />));
        await act(async () => { finish(); await savingSentence; });
        await render(owner); expect(sentences.savingId).toBeNull();
    });
});
