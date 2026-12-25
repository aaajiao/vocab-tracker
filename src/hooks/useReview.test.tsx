import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { useReview } from './useReview';
import type { SavedSentence, Word, ReviewGrade } from '../types';
import { clear as clearCache, upsert, get as getCachedState, fromReviewRow, getReviewTimezone } from '../services/reviewCache';
import { clearReviewEventQueue, enqueueReviewEvent, getReviewEvents } from '../services/reviewEventQueue';
import { LearningApiError, type ApiReviewState } from '../services/learningApi';
import { itemId } from '../services/dailyPlan';
import { clearNewSentences, loadNewSentences, saveNewSentence, type NewSentence } from '../services/newSentences';
import { loadTodayRecord, saveTodayRecord } from '../services/reviewToday';

const request = vi.hoisted(() => vi.fn());
vi.mock('../services/learningApi', async (original) => ({ ...await original<typeof import('../services/learningApi')>(), learningRequest: request }));
const { write, check } = vi.hoisted(() => ({ write: vi.fn(), check: vi.fn() }));
vi.mock('../constants', async (original) => ({ ...await original<typeof import('../constants')>(), SENTENCE_WRITING_DELAY: 0 }));
vi.mock('../services/openai', () => ({ AI_CONTENT_ERROR: '内容不能用', writeReviewSentences: write, checkReviewSentences: check }));
vi.mock('../supabaseClient', () => ({ supabase: { auth: {} } }));

const word: Word = { id: 'word-a', word: 'Haus', meaning: '房子', language: 'de', example: 'Das Haus ist groß.', exampleCn: '房子很大。', category: 'daily', date: '2026-09-23', timestamp: 1 };
const words = [word];
/** 每个词有自己的例句：例句相同的词一天只出一个。 */
const another = (id: string, overrides: Partial<Word> = {}): Word => ({ ...word, id, example: `Das Haus ${id} ist groß.`, ...overrides });
const sentence: SavedSentence = { id: 'sentence-a', sentence: 'Ich komme gleich.', sentence_cn: '我马上来。', language: 'de', scene: null, source_type: 'input', source_words: [], created_at: '2026-09-01T00:00:00Z' };
function baseline(overrides: Partial<ApiReviewState> = {}): ApiReviewState { return { word_id: word.id, due: '2020-01-01', interval_days: 0, ease: 2.5, reps: 0, lapses: 0, last_reviewed_at: null, updated_at: '2020-01-01T00:00:00.000Z', ...overrides }; }
/** 学过但忘了的词：以练习题出现。 */
const learning = (id: string, overrides: Partial<ApiReviewState> = {}) => baseline({ word_id: id, interval_days: 1, lapses: 1, ease: 2.3, last_reviewed_at: '2020-01-01T10:00:00.000Z', ...overrides });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>((complete) => { resolve = complete; }); return { promise, resolve }; }

describe('useReview', () => {
    let root: Root;
    let container: HTMLDivElement;
    let current: ReturnType<typeof useReview>;
    const onError = vi.fn();

    interface ProbeProps { userId?: string; online?: boolean; list?: Word[]; sentences?: SavedSentence[]; pending?: Set<string>; apiKey?: string }
    const noSentences: SavedSentence[] = [];
    function Probe({ userId = 'user-a', online = false, list = words, sentences = noSentences, pending, apiKey }: ProbeProps) {
        current = useReview({ userId, words: list, sentences, pendingWordIds: pending, isOnline: online, apiKey, onError });
        return <span>{current.session?.index ?? 'idle'}</span>;
    }
    async function settle(check: () => boolean = () => !current.loading) {
        for (let i = 0; i < 100; i++) {
            await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2)); });
            if (check()) return;
        }
        throw new Error('hook did not settle');
    }
    const render = async (props: ProbeProps = {}) => { await act(async () => root.render(<Probe {...props} />)); await settle(); };
    const remount = async (props: ProbeProps = {}) => { await act(async () => root.unmount()); root = createRoot(container); await render(props); };
    const grade = async (value: ReviewGrade) => { let result = false; await act(async () => { result = await current.gradeQuestion(current.currentQuestion!.id, value); }); return result; };
    const asked = () => current.currentQuestion && itemId(current.currentQuestion.item);
    const events = async () => (await getReviewEvents('user-a')).map(({ event }) => [event.word_id, event.grade]);
    const paths = () => request.mock.calls.map((call) => String(call[0]).split('?')[0]);

    beforeEach(async () => {
        vi.clearAllMocks();
        await clearCache();
        await clearReviewEventQueue();
        await clearNewSentences('user-a');
        const storage = new Map<string, string>();
        vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
        (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
        container = document.createElement('div');
        document.body.append(container);
        root = createRoot(container);
        await upsert(fromReviewRow(baseline()), 'synced', 'user-a');
        request.mockImplementation(async (path: string) => {
            if (path.startsWith('/sentence-review')) return { data: [], meta: { has_more: false } };
            if (path.startsWith('/review')) return { data: [{ word: { id: word.id }, state: baseline() }], meta: { has_more: false } };
            return { data: { event: {}, state: { ...baseline(), interval_days: 3, reps: 1, due: '2099-01-01', last_reviewed_at: new Date().toISOString(), updated_at: new Date().toISOString() }, replayed: false } };
        });
    });
    afterEach(async () => {
        await act(async () => root.unmount());
        container.remove();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    describe('作答先落盘再前进', () => {
        it('keeps the current card on local transaction failure and reports the failure', async () => {
            await render();
            await act(async () => current.startSession());
            vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(() => { throw new DOMException('quota', 'QuotaExceededError'); });
            expect(await grade('known')).toBe(false);
            expect(current.session?.index).toBe(0);
            expect(asked()).toBe(word.id);
            expect(current.today).toMatchObject({ reviewed: 0, knownAlready: 0 });
            expect(await getReviewEvents('user-a')).toEqual([]);
            expect(onError).toHaveBeenCalledWith(expect.stringContaining('卡片尚未前进'));
            // 同一张卡可以再答一次
            expect(await grade('known')).toBe(true);
        });

        it('persists once before advancing and keeps predictions out of canonical storage', async () => {
            await render();
            await act(async () => current.startSession());
            const id = current.currentQuestion!.id;
            await act(async () => { await Promise.all([current.gradeQuestion(id, 'known'), current.gradeQuestion(id, 'known')]); });
            expect(await getReviewEvents('user-a')).toHaveLength(1);
            expect((await getCachedState(word.id, 'user-a'))?.reps).toBe(0);
            expect(current.session).toBeNull();
            expect(current.today).toMatchObject({ reviewed: 1, remaining: 0, done: true, knownAlready: 1 });
            expect(request).not.toHaveBeenCalled();
        });

        it('读取本机记录期间又答了一题，不会把它变回没答过', async () => {
            const second = another('word-b'), list = [word, second];
            await upsert(fromReviewRow(baseline({ word_id: second.id })), 'synced', 'user-a');
            await render({ list });
            await act(async () => current.startSession());
            await act(async () => {
                const refreshing = current.refreshFromServer();
                await Promise.all([current.gradeQuestion(current.currentQuestion!.id, 'known'), refreshing]);
            });
            await settle();
            expect(current.today).toMatchObject({ reviewed: 1, remaining: 1 });
        });
    });

    describe('换成新句子来问', () => {
        const ready = (id: string, change: Partial<NewSentence> = {}): NewSentence => ({ id, userId: 'user-a', wordId: word.id, basis: 'Haus\n房子', sentence: `Unser Haus ${id} ist alt.`, sentenceCn: '我们的房子很旧。', target: ['Haus'], targetCn: '房子', others: [], createdAt: '2027-01-01T00:00:00.000Z', shownAt: null, rejected: false, ...change });
        const known = (reps: number, id = word.id) => upsert(fromReviewRow(learning(id, { reps })), 'synced', 'user-a');
        const item = () => current.currentQuestion!.item;
        const freshId = () => { const now = item(); return 'fresh' in now ? now.fresh.id : null; };
        const start = async () => { await act(async () => current.startSession()); };
        /** 云端记录：每个词连续答对的次数。 */
        const reply = (ids: Record<string, number>) => request.mockImplementation(async (path: string) => path.startsWith('/review')
            ? { data: Object.entries(ids).map(([id, reps]) => ({ word: { id }, state: learning(id, { reps }) })), meta: { has_more: false } } : { data: [], meta: { has_more: false } });
        /** 等本机读写完成：备好的句子在后台载入和保存。 */
        const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); }); };

        it('答对过的词用新句子填空，记牢了改说整句，没答对过的不变', async () => {
            const second = another('word-b', { word: 'Garten' }), third = another('word-c', { word: 'Straße' }), list = [word, second, third];
            await known(1); await known(3, second.id); await known(0, third.id);
            await saveNewSentence(ready('a', { others: [{ wordId: 'gone', text: 'alt' }] }));
            await saveNewSentence(ready('b', { wordId: second.id, basis: 'Garten\n房子' })); await saveNewSentence(ready('c', { wordId: third.id, basis: 'Straße\n房子' }));
            await render({ list }); await flush(); await start();
            const seen = new Map<string, string>();
            while (current.currentQuestion) { seen.set(itemId(item()), item().kind); await grade('known'); }
            expect(Object.fromEntries(seen)).toEqual({ 'word-a': 'gap', 'word-b': 'say', 'word-c': 'recall' });
            // 记的仍然是这个词，作答记录和以前一样
            expect((await events()).map(([id]) => id).sort()).toEqual(['word-a', 'word-b', 'word-c']);
            await flush();
            expect((await loadNewSentences('user-a')).filter((entry) => entry.shownAt).map((entry) => entry.id).sort()).toEqual(['a', 'b']);
        });

        it('没有备好时照旧用原来的例句，题目出来之后不再换', async () => {
            reply({ [word.id]: 1 });
            write.mockResolvedValue([{ sentence: 'Unser Haus ist alt.', sentenceCn: '我们的房子很旧。', target: ['Haus'], targetCn: '房子', others: [] }]);
            const checking = deferred<number[]>();
            check.mockReturnValue(checking.promise);
            await render({ online: true, apiKey: 'key' });
            await start();
            expect(item().kind).toBe('cloze');
            await act(async () => checking.resolve([0]));
            await flush();
            expect(await loadNewSentences('user-a')).toHaveLength(1);
            expect(item().kind).toBe('cloze');
            // 列表更新会重新整理题目，正在看的这一题仍然不变
            await render({ online: true, apiKey: 'key', list: [{ ...word, example: 'Das Haus ist klein.' }] });
            expect(item()).toMatchObject({ kind: 'cloze', word: { example: 'Das Haus ist klein.' } });
        });

        it('答错后末尾再问的是同一句，退出再继续也一样', async () => {
            await known(1);
            await saveNewSentence(ready('a')); await saveNewSentence(ready('b', { createdAt: '2027-01-02T00:00:00.000Z' }));
            await render(); await flush(); await start();
            expect(freshId()).toBe('a');
            await grade('forgot');
            expect(current.currentQuestion).toMatchObject({ attempt: 2 }); expect(freshId()).toBe('a');
            await act(async () => current.endSession());
            await flush(); await remount(); await flush(); await start();
            expect(current.currentQuestion).toMatchObject({ attempt: 2 }); expect(freshId()).toBe('a');
            expect(item().kind).toBe('gap');
        });

        it('说了这句不对，当前题照常评分，再问时用原来的例句，以后也不再出现', async () => {
            await known(1);
            await saveNewSentence(ready('a'));
            await render(); await flush(); await start();
            const id = current.currentQuestion!.id;
            await act(async () => current.rejectSentence('a'));
            expect(current.currentQuestion!.id).toBe(id); expect(freshId()).toBe('a');
            await grade('forgot');
            expect(item()).toMatchObject({ kind: 'cloze', word: { id: word.id } });
            await grade('known'); await flush();
            expect(await loadNewSentences('user-a')).toEqual([expect.objectContaining({ id: 'a', rejected: true })]);
        });

        it('翻开后改了释义，正在看的句子不变，再问时换回原来的例句', async () => {
            await known(1);
            await saveNewSentence(ready('a'));
            await render(); await flush(); await start();
            await render({ list: [{ ...word, meaning: '住宅' }] });
            expect(item()).toMatchObject({ kind: 'gap', word: { meaning: '住宅' }, fresh: { id: 'a' } });
            await grade('forgot');
            expect(item()).toMatchObject({ kind: 'cloze', word: { meaning: '住宅' } });
        });

        it('没答就退出，回来还是同一句；中文里标不出要考的词时不说整句', async () => {
            await known(3);
            await saveNewSentence(ready('a', { targetCn: '' })); await saveNewSentence(ready('b', { createdAt: '2027-01-02T00:00:00.000Z' }));
            await render(); await flush(); await start();
            expect(freshId()).toBe('a'); expect(item().kind).toBe('gap');
            await act(async () => current.endSession()); await start();
            expect(freshId()).toBe('a');
            await flush();
            expect((await loadNewSentences('user-a')).every((entry) => entry.shownAt === null)).toBe(true);
        });

        it('句子里带着这次后面还要问的词时先不用', async () => {
            const second = another('word-b', { word: 'Garten' }), list = [word, second];
            await known(1); await known(1, second.id);
            await saveNewSentence(ready('a', { others: [{ wordId: second.id, text: 'alt' }] }));
            await saveNewSentence(ready('b', { wordId: second.id, basis: 'Garten\n房子', others: [{ wordId: word.id, text: 'alt' }] }));
            await render({ list }); await flush(); await start();
            expect(item().kind).toBe('cloze');
            await grade('known');
            expect(item().kind).toBe('gap');
        });

        describe('在后台备好', () => {
            beforeEach(() => {
                write.mockImplementation(async (target: Word) => [{ sentence: `Unser Haus ${target.id} ist neu.`, sentenceCn: '我们的房子很新。', target: ['Haus'], targetCn: '房子', others: [] }]);
                check.mockResolvedValue([0]);
            });

            it('只为要用新句子问的词写，写好的下次直接用，不重复写', async () => {
                const second = another('word-b'), list = [word, second];
                reply({ [word.id]: 1, [second.id]: 0 });
                await render({ online: true, apiKey: 'key', list }); await flush();
                expect(write.mock.calls.map((call) => call[0].id)).toEqual([word.id]);
                expect(await loadNewSentences('user-a')).toEqual([expect.objectContaining({ wordId: word.id, sentence: 'Unser Haus word-a ist neu.' })]);
                await remount({ online: true, apiKey: 'key', list }); await flush();
                expect(write).toHaveBeenCalledOnce();
            });

            it('明天要问的也提前写，近两天要问的词都不给模型用', async () => {
                const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10), later = '2099-01-01';
                const soon = another('word-b', { word: 'Garten' }), far = another('word-c', { word: 'Straße' }), list = [word, soon, far];
                request.mockImplementation(async (path: string) => path.startsWith('/review')
                    ? { data: [[word.id, '2020-01-01'], [soon.id, tomorrow], [far.id, later]].map(([id, due]) => ({ word: { id }, state: learning(id, { reps: 1, due }) })), meta: { has_more: false, timezone: 'UTC' } } : { data: [], meta: { has_more: false } });
                await render({ online: true, apiKey: 'key', list }); await flush();
                expect(write.mock.calls.map((call) => call[0].id).sort()).toEqual([word.id, soon.id]);
                for (const call of write.mock.calls) expect(call[2]).toEqual(['Straße']);
            });

            it.each([['没有网页 AI', { online: true }], ['没有网络', { online: false, apiKey: 'key' }]])('%s 时不写', async (_, props) => {
                await known(1); reply({ [word.id]: 1 });
                await render(props); await flush();
                expect(write).not.toHaveBeenCalled();
            });

            it('检查总不通过的词一天只试两回，重开页面也不再试；AI 服务出错就先停下', async () => {
                reply({ [word.id]: 1 });
                check.mockResolvedValue([]);
                await render({ online: true, apiKey: 'key' }); await flush();
                await remount({ online: true, apiKey: 'key' }); await flush();
                expect(write).toHaveBeenCalledTimes(2);
                write.mockClear().mockResolvedValue(null);
                const list = ['b', 'c', 'd', 'e'].map((id) => another(id));
                reply(Object.fromEntries(list.map(({ id }) => [id, 1])));
                await remount({ online: true, apiKey: 'key', list }); await flush();
                // 同时最多写两个，两个都出错后不再接着请求
                expect(write.mock.calls.length).toBeLessThanOrEqual(2);
                const before = write.mock.calls.length;
                expect(onError).not.toHaveBeenCalled();
                // 换了 Key 就马上再试
                write.mockResolvedValue([]);
                await render({ online: true, apiKey: 'new key', list }); await flush();
                expect(write.mock.calls.length).toBeGreaterThan(before);
            });

            it('写到一半删掉 Key，不再用它发检查请求', async () => {
                reply({ [word.id]: 1 });
                const writing = deferred<unknown>();
                write.mockReturnValue(writing.promise);
                await render({ online: true, apiKey: 'key' }); await flush();
                expect(write).toHaveBeenCalledOnce();
                await render({ online: true });
                await act(async () => writing.resolve([{ sentence: 'Unser Haus ist neu.', sentenceCn: '我们的房子很新。', target: ['Haus'], targetCn: '房子', others: [] }]));
                await flush();
                expect(check).not.toHaveBeenCalled();
            });

            it('写到一半刷新记录，写好的照样检查和留下，不重写', async () => {
                reply({ [word.id]: 1 });
                const writing = deferred<unknown>(), refreshing = deferred<unknown>();
                write.mockReturnValue(writing.promise);
                await render({ online: true, apiKey: 'key' }); await flush();
                request.mockImplementation(async () => { await refreshing.promise; return { data: [{ word: { id: word.id }, state: learning(word.id, { reps: 1 }) }], meta: { has_more: false } }; });
                await act(async () => { void current.refreshFromServer(); });
                expect(current.loading).toBe(true);
                await act(async () => writing.resolve([{ sentence: 'Unser Haus ist neu.', sentenceCn: '我们的房子很新。', target: ['Haus'], targetCn: '房子', others: [] }]));
                await flush();
                expect(check).toHaveBeenCalledOnce();
                await act(async () => refreshing.resolve(null)); await settle(); await flush();
                expect(write).toHaveBeenCalledOnce();
                expect(await loadNewSentences('user-a')).toHaveLength(1);
            });

            it('在别的窗口说过不对的句子，这里也不再出现', async () => {
                await known(1); reply({ [word.id]: 1 });
                await saveNewSentence(ready('a'));
                await render(); await flush();
                await saveNewSentence(ready('a', { rejected: true }));
                await render({ list: [{ ...word }] }); await flush(); await start();
                expect(item().kind).toBe('cloze');
            });
        });
    });

    describe('账号与同步', () => {
        it('never shows the previous account’s cached state after switching accounts', async () => {
            await render({ userId: 'user-a' });
            expect(current.totalTracked).toBe(1);
            await act(async () => current.startSession());
            await act(async () => root.render(<Probe userId="user-b" />));
            expect(current.totalTracked).toBe(0);
            expect(current.session).toBeNull();
            await settle();
            expect(current.totalTracked).toBe(0);
            expect(await getCachedState(word.id, 'user-a')).toBeDefined();
        });

        it('does not fetch a possibly updated cloud baseline while an acknowledgement is uncertain', async () => {
            await enqueueReviewEvent('user-a', { id: 'attempt-a', word_id: word.id, grade: 'known', source: 'web', practiced_at: new Date().toISOString(), timezone: 'Europe/Berlin' });
            request.mockImplementation(async (path: string) => { if (path === '/events') throw new LearningApiError('network_error', '连接失败'); return { data: [], meta: { has_more: false } }; });
            await render({ online: true });
            expect(paths()).toEqual(['/events', '/sentence-review']);
            expect(current.today.reviewed).toBe(1);
            expect(await getReviewEvents('user-a')).toHaveLength(1);
        });

        it('ignores a slower old-account cloud response', async () => {
            const oldResponse = deferred<unknown>();
            request.mockImplementation((_path: string, options: { userId: string }) => options.userId === 'user-a' ? oldResponse.promise : Promise.resolve({ data: [], meta: { has_more: false } }));
            await act(async () => root.render(<Probe online userId="user-a" />));
            await settle(() => request.mock.calls.length > 0);
            await render({ online: true, userId: 'user-b' });
            await act(async () => oldResponse.resolve({ data: [{ word: { id: word.id }, state: baseline() }], meta: { has_more: false } }));
            expect(current.totalTracked).toBe(0);
            expect(await getCachedState(word.id, 'user-b')).toBeUndefined();
        });

        it('uses the saved learning timezone for day boundaries and offline events', async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(new Date('2026-09-23T00:30:00.000Z'));
            // 洛杉矶还是 9 月 22 日，23:45Z 的作答算今天
            request.mockImplementation(async (path: string) => path.startsWith('/review')
                ? { data: [{ word: { id: word.id }, state: baseline({ due: '2026-09-23', reps: 1, last_reviewed_at: '2026-09-22T23:45:00.000Z', updated_at: '2026-09-23T00:00:00.000Z' }) }], meta: { has_more: false, timezone: 'America/Los_Angeles' } }
                : { data: [], meta: { has_more: false } });
            await render({ online: true });
            expect(current.today).toMatchObject({ reviewed: 1, remaining: 0, done: true });
            expect(await getReviewTimezone('user-a')).toBe('America/Los_Angeles');
            expect(await getReviewTimezone('user-b')).toBeUndefined();
            expect(request.mock.calls[0][0]).not.toContain('timezone=');
            // 当地第二天凌晨仍是 23 日
            vi.setSystemTime(new Date('2026-09-24T06:30:00.000Z'));
            await render({ online: false });
            await act(async () => current.startSession());
            await grade('known');
            const entries = await getReviewEvents('user-a');
            expect(entries[0].event.timezone).toBe('America/Los_Angeles');
            expect(entries[0].event.practiced_at).toBe('2026-09-24T06:30:00.000Z');
        });

        it('每答一题只发送作答，不重新下载全部记录；答完再完整刷新一次', async () => {
            const list = [word, another('word-b')];
            await upsert(fromReviewRow(baseline({ word_id: 'word-b' })), 'synced', 'user-a');
            await render({ online: true, list });
            await act(async () => current.startSession());
            request.mockClear();
            await grade('known'); await settle(() => paths().length > 0); await settle();
            expect(paths()).toEqual(['/events']);
            await grade('known'); await settle(() => paths().includes('/review')); await settle();
            expect(paths().sort()).toEqual(['/events', '/events', '/review', '/sentence-review']);
        });

        it('作答还在发送时到达的云端记录，只跳过这一个词，其余照常更新', async () => {
            const list = [word, another('word-b'), another('word-c')];
            for (const { id } of list) await upsert(fromReviewRow(learning(id)), 'synced', 'user-a');
            const elsewhere = learning('', { last_reviewed_at: new Date().toISOString(), updated_at: new Date().toISOString() });
            const download = deferred<void>(), sending = deferred<void>();
            const normal = request.getMockImplementation()!;
            request.mockImplementation(async (path: string, ...rest: unknown[]) => {
                if (path.startsWith('/review')) { await download.promise; return { data: list.map(({ id }) => ({ word: { id }, state: { ...elsewhere, word_id: id } })), meta: { has_more: false } }; }
                if (path === '/events') { await sending.promise; throw new LearningApiError('network_error', '连接失败'); }
                return normal(path, ...rest);
            });
            // 另一台设备今天已经全部做完，这台还没取到就开始了
            await act(async () => root.render(<Probe online list={list} />)); await settle(() => paths().includes('/review'));
            await act(async () => current.startSession());
            const first = asked()!;
            await grade('known'); await settle(() => paths().includes('/events'));
            await act(async () => download.resolve());
            await settle(() => current.session!.questions.length === 2);
            // 只剩已经显示在屏幕上的那一题，答了也不重复计入
            await act(async () => sending.resolve());
            await grade('known');
            expect(current.session).toBeNull();
            expect(await events()).toEqual([[first, 'known']]);
        });

        it('记录还没取到就开始了，取到后按新记录重新排后面的题', async () => {
            // 本机以为都没答过；其实另一台设备昨天已经摸底完，今天到期的是另外 20 个
            const old = Array.from({ length: 33 }, (_, i) => another(`old-${i}`)), due = Array.from({ length: 20 }, (_, i) => another(`due-${i}`)), list = [...old, ...due];
            for (const { id } of list) await upsert(fromReviewRow(baseline({ word_id: id })), 'synced', 'user-a');
            const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
            const rows = [...old.map(({ id }) => baseline({ word_id: id, reps: 1, interval_days: 3, due: '2099-01-01', last_reviewed_at: ago(1), updated_at: ago(1) })), ...due.map(({ id }) => learning(id, { updated_at: ago(1) }))];
            const download = deferred<void>(), normal = request.getMockImplementation()!;
            request.mockImplementation(async (path: string, ...rest: unknown[]) => {
                if (path === '/events') throw new LearningApiError('network_error', '连接失败');
                if (!path.startsWith('/review')) return normal(path, ...rest);
                await download.promise;
                return { data: rows.map((state) => ({ word: { id: state.word_id }, state })), meta: { has_more: false } };
            });
            await act(async () => root.render(<Probe online list={list} />)); await settle(() => paths().includes('/review'));
            await act(async () => current.startSession());
            expect(current.session!.questions).toHaveLength(33);
            const shown = asked()!;
            await act(async () => download.resolve());
            await settle(() => current.session!.questions.length !== 33);
            // 正在看的这一题不换，恰好也在今天到期的词里，合计 10 题
            const ids = current.session!.questions.map(({ item }) => itemId(item));
            expect(ids[0]).toBe(shown);
            expect(ids.every((id) => id.startsWith('due-'))).toBe(true);
            expect(new Set(ids).size).toBe(10);
            expect(ids).toHaveLength(10);
            expect(current.today).toMatchObject({ mode: 'steady', done: false });
            while (current.session) await grade('known');
            expect(current.today.done).toBe(true);
        });

        it('连续几题遇到同一个网络错误只提示一次', async () => {
            const list = [word, another('word-b'), another('word-c')];
            for (const { id } of list) await upsert(fromReviewRow(baseline({ word_id: id })), 'synced', 'user-a');
            await render({ online: false, list });
            request.mockRejectedValue(new LearningApiError('network_error', '连接失败'));
            await act(async () => current.startSession());
            await act(async () => root.render(<Probe online list={list} />)); await settle();
            onError.mockClear();
            await grade('known'); await settle(); await grade('known'); await settle();
            expect(onError).toHaveBeenCalledExactlyOnceWith('连接失败');
            expect(await getReviewEvents('user-a')).toHaveLength(2);
        });

        it('survives StrictMode effect replay without creating review events', async () => {
            await act(async () => root.render(<StrictMode><Probe online /></StrictMode>));
            await settle();
            expect(current.totalTracked).toBe(1);
            expect(await getReviewEvents('user-a')).toEqual([]);
            expect(paths().every((path) => path === '/review' || path === '/sentence-review')).toBe(true);
        });
    });

    describe('当次重现', () => {
        const list = [word, another('word-b', { word: 'Baum' })];
        beforeEach(async () => {
            await clearCache();
            for (const { id } of list) await upsert(fromReviewRow(learning(id)), 'synced', 'user-a');
        });

        it('没想起来的在末尾再来，只有第一次进入长期排期', async () => {
            await render({ list });
            await act(async () => current.startSession());
            const first = asked();
            await grade('forgot');
            expect(asked()).not.toBe(first);
            await grade('fuzzy');
            // 只剩重复题
            expect(asked()).toBe(first);
            expect(current.currentQuestion?.attempt).toBe(2);
            expect(current.today).toMatchObject({ remaining: 1, repeats: 1, done: false });
            await grade('forgot');
            expect(current.currentQuestion?.attempt).toBe(3);
            await grade('known');
            expect(current.session).toBeNull();
            expect(current.today).toMatchObject({ reviewed: 2, remaining: 0, done: true });
            expect(await events()).toEqual([[first, 'forgot'], [list.find(({ id }) => id !== first)!.id, 'fuzzy']]);
        });

        it('一直没记住也只问四次', async () => {
            await render({ list: [word] });
            await act(async () => current.startSession());
            for (let attempt = 1; attempt <= 4; attempt++) { expect(current.currentQuestion?.attempt).toBe(attempt); await grade('forgot'); }
            expect(current.session).toBeNull();
            expect(current.today.done).toBe(true);
            expect(await events()).toEqual([[word.id, 'forgot']]);
        });

        it('退出再继续不会重新数次数，合计仍是四次', async () => {
            await render({ list: [word] });
            await act(async () => current.startSession());
            for (let i = 0; i < 3; i++) await grade('forgot');
            await act(async () => current.endSession());
            await remount({ list: [word] });
            await act(async () => current.startSession());
            expect(current.currentQuestion?.attempt).toBe(4);
            await grade('forgot');
            expect(current.session).toBeNull();
            expect(current.today.done).toBe(true);
        });

        it('要再看的词又回到今天的题里时只问一遍', async () => {
            localStorage.setItem('vocab-review-today', JSON.stringify({ userId: 'user-a', day: new Date().toLocaleDateString('sv-SE'), done: false, repeats: [{ key: `word:${word.id}`, kind: 'recall', attempt: 2 }] }));
            await render({ list });
            await act(async () => current.startSession());
            expect(current.session!.questions.map(({ id }) => id).sort()).toEqual(['word:word-a#1', 'word:word-b#1']);
        });

        it('以前会的词今天忘了，也不会多出题或换成摸底', async () => {
            const old = Array.from({ length: 6 }, (_, i) => another(`old-${i}`)), firm = Array.from({ length: 12 }, (_, i) => another(`firm-${i}`));
            for (const { id } of old) await upsert(fromReviewRow(baseline({ word_id: id })), 'synced', 'user-a');
            for (const { id } of firm) await upsert(fromReviewRow(baseline({ word_id: id, reps: 1, interval_days: 3, last_reviewed_at: '2020-01-01T10:00:00.000Z' })), 'synced', 'user-a');
            await render({ list: [...old, ...firm] });
            expect(current.today).toMatchObject({ mode: 'steady', remaining: 10 });
            await act(async () => current.startSession());
            expect(asked()).toMatch(/^firm/);
            await grade('forgot');
            await act(async () => current.endSession());
            // 9 题加 1 个要再看的
            expect(current.today).toMatchObject({ mode: 'steady', remaining: 10, repeats: 1 });
            await act(async () => current.startSession());
            while (current.session) await grade('known');
            expect(current.today).toMatchObject({ reviewed: 10, done: true });
        });

        it('摸底当天答完 33 题就是做完', async () => {
            const old = Array.from({ length: 60 }, (_, i) => another(`old-${i}`)), firm = Array.from({ length: 5 }, (_, i) => another(`firm-${i}`));
            for (const { id } of old) await upsert(fromReviewRow(baseline({ word_id: id })), 'synced', 'user-a');
            for (const { id } of firm) await upsert(fromReviewRow(baseline({ word_id: id, reps: 1, interval_days: 3, ease: 2.35, last_reviewed_at: '2020-01-01T10:00:00.000Z' })), 'synced', 'user-a');
            await render({ list: [...old, ...firm] });
            await act(async () => current.startSession());
            expect(current.session!.questions).toHaveLength(33);
            await grade('forgot');
            while (current.session) await grade('known');
            expect(current.today).toMatchObject({ reviewed: 33, done: true });
            expect(await events()).toHaveLength(33);
        });

        it('摸底答不认识不在当次重复', async () => {
            await upsert({ ...fromReviewRow(baseline()), updatedAt: '2030-01-01T00:00:00.000Z' }, 'synced', 'user-a');
            await render({ list: [word] });
            await act(async () => current.startSession());
            expect(current.currentQuestion?.item.kind).toBe('triage');
            await grade('forgot');
            expect(current.session).toBeNull();
            expect(current.today).toMatchObject({ done: true, knownAlready: 0 });
        });

        it('中途退出后重新打开，没补完的题还在', async () => {
            await render({ list });
            await act(async () => current.startSession());
            const first = asked()!;
            await grade('forgot');
            await act(async () => current.endSession());
            expect(current.session).toBeNull();
            await remount({ list });
            expect(current.today).toMatchObject({ reviewed: 1, practice: 1, repeats: 1, remaining: 2, done: false });
            await act(async () => current.startSession());
            expect(current.session!.questions.map(({ item, attempt }) => [itemId(item) === first, attempt])).toEqual([[false, 1], [true, 2]]);
            await grade('known'); await grade('known');
            expect(current.today.done).toBe(true);
            expect(await events()).toHaveLength(2);
            await remount({ list });
            expect(current.today).toMatchObject({ remaining: 0, done: true });
        });

        it('多练的一份不影响今天已经完成', async () => {
            const more = Array.from({ length: 25 }, (_, i) => another(`more-${i}`));
            for (const { id } of more) await upsert(fromReviewRow(learning(id)), 'synced', 'user-a');
            await render({ list: more });
            await act(async () => current.startSession());
            expect(current.session!.questions).toHaveLength(10);
            while (current.session) await grade('known');
            expect(current.today).toMatchObject({ reviewed: 10, done: true, canPractiseMore: true });
            await act(async () => current.startExtraSession());
            expect(current.session).toMatchObject({ extra: true });
            expect(current.session!.questions).toHaveLength(10);
            await grade('forgot');
            await act(async () => current.endSession());
            expect(current.today).toMatchObject({ reviewed: 11, repeats: 0, done: true });
        });
    });

    describe('整句复习', () => {
        const sentences = [sentence];
        it('存过的整句进入复习，作答注明是句子', async () => {
            await upsert(fromReviewRow(baseline({ word_id: sentence.id })), 'synced', 'user-a');
            await render({ list: [], sentences });
            await act(async () => current.startSession());
            expect(current.currentQuestion?.item).toMatchObject({ kind: 'sentence', sentence });
            await grade('forgot');
            expect(current.currentQuestion).toMatchObject({ attempt: 2 });
            await grade('known');
            expect((await getReviewEvents('user-a')).map(({ event }) => event)).toEqual([expect.objectContaining({ word_id: sentence.id, kind: 'sentence', grade: 'forgot' })]);
        });

        it('句子记录取不到时单词照常复习，不打扰用户', async () => {
            const normal = request.getMockImplementation()!;
            request.mockImplementation(async (path: string, options: unknown) => { if (path.startsWith('/sentence-review')) throw new LearningApiError('unavailable', '暂时不可用', 503); return normal(path, options); });
            await render({ online: true, sentences });
            expect(onError).not.toHaveBeenCalled();
            expect(current.today).toMatchObject({ triage: 1, practice: 0, remaining: 1 });
        });

        it('翻页取回全部句子记录', async () => {
            const second = { ...sentence, id: 'sentence-b', sentence: 'Bis später.' };
            request.mockImplementation(async (path: string) => {
                if (path.startsWith('/review')) return { data: [], meta: { has_more: false } };
                return path.includes('offset=0') ? { data: [baseline({ word_id: sentence.id })], meta: { has_more: true, next_offset: 100 } } : { data: [baseline({ word_id: second.id })], meta: { has_more: false } };
            });
            const both = [sentence, second];
            await clearCache();
            await render({ online: true, list: [], sentences: both });
            expect(current.today).toMatchObject({ practice: 2, remaining: 2 });
        });
    });

    describe('复习途中词库变化', () => {
        const second: Word = another('word-b', { word: 'Baum' });
        const reviewReads = () => paths().filter((path) => path === '/review').length;

        it('删除的词离开本次复习，改过的例句以最新内容显示，词表短暂为空时不结束', async () => {
            await upsert(fromReviewRow(baseline({ word_id: second.id })), 'synced', 'user-a');
            await render({ list: [word, second] });
            await act(async () => current.startSession());
            const kept = [word, second].find(({ id }) => id === asked())!;
            await act(async () => root.render(<Probe list={[]} />));
            expect(current.session!.questions).toHaveLength(2);
            await act(async () => root.render(<Probe list={[{ ...kept, example: '新例句' }]} />));
            expect(current.session!.questions).toHaveLength(1);
            expect(current.currentQuestion!.item).toMatchObject({ word: { id: kept.id, example: '新例句' } });
            await grade('known');
            expect(current.session).toBeNull();
        });

        it('别处刚答过的词不再问，当前这题照常答但不重复计入', async () => {
            const list = [word, second, another('word-c')];
            for (const { id } of list) await upsert(fromReviewRow(learning(id)), 'synced', 'user-a');
            await render({ list });
            await act(async () => current.startSession());
            const [now, next, last] = current.session!.questions.map(({ item }) => itemId(item));
            // Codex 答过当前这个和下一个
            for (const id of [now, next]) await upsert(fromReviewRow(learning(id, { last_reviewed_at: new Date().toISOString(), updated_at: new Date().toISOString() })), 'synced', 'user-a');
            await act(async () => { await current.refreshFromServer(); });
            expect(current.session!.questions.map(({ item }) => itemId(item))).toEqual([now, last]);
            await grade('forgot');
            expect(await events()).toEqual([]);
            // 没想起来仍会在末尾再来一遍，不会被当成别处答过的去掉
            expect(current.session!.questions.map(({ item, attempt }) => [itemId(item), attempt])).toEqual([[now, 1], [last, 1], [now, 2]]);
            await grade('known');
            expect(asked()).toBe(now);
            expect(await events()).toEqual([[last, 'known']]);
        });

        it('新增的词在云端确认后立即纳入，确认前不白白刷新', async () => {
            await render({ online: true, list: [word] });
            const before = reviewReads();
            await render({ online: true, list: [word, second], pending: new Set([second.id]) });
            expect(reviewReads()).toBe(before);
            await act(async () => root.render(<Probe online list={[word, second]} pending={new Set()} />)); await settle(() => reviewReads() > before);
        });

        it('离线跨过午夜后换成新一天的一份', async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(new Date('2026-03-10T10:00:00.000Z'));
            await upsert(fromReviewRow(learning(word.id, { due: '2026-03-11' })), 'synced', 'user-a');
            await render();
            expect(current.today).toMatchObject({ remaining: 0, done: false, canPractiseMore: true });
            vi.setSystemTime(new Date('2026-03-11T10:00:00.000Z'));
            await act(async () => { window.dispatchEvent(new Event('focus')); });
            expect(current.today).toMatchObject({ remaining: 1, done: false });
        });

        it('隔了一天的旧页面不再问这期间在别处答过的词', async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(new Date('2026-03-10T10:00:00.000Z'));
            const list = [word, second, another('word-c')];
            for (const { id } of list) await upsert(fromReviewRow(learning(id)), 'synced', 'user-a');
            await render({ list });
            await act(async () => current.startSession());
            const shown = asked();
            vi.setSystemTime(new Date('2026-03-12T10:00:00.000Z'));
            for (const { id } of list) await upsert(fromReviewRow(learning(id, { due: '2026-03-14', last_reviewed_at: '2026-03-11T10:00:00.000Z', updated_at: '2026-03-11T10:00:00.000Z' })), 'synced', 'user-a');
            await act(async () => { await current.refreshFromServer(); });
            expect(current.session!.questions.map(({ item }) => itemId(item))).toEqual([shown]);
        });

        it('答到一半过了午夜，进度记在开始那天，新的一天照常出题', async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(new Date('2026-03-10T21:50:00.000Z'));
            const list = Array.from({ length: 25 }, (_, i) => another(`w-${i}`));
            for (const { id } of list) await upsert(fromReviewRow(learning(id)), 'synced', 'user-a');
            await render({ list });
            const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
            await act(async () => current.startSession());
            await grade('forgot');
            vi.setSystemTime(new Date(Date.parse('2026-03-10T21:50:00.000Z') + 14 * 3_600_000));
            expect(new Date().toLocaleDateString('sv-SE', { timeZone: zone })).toBe('2026-03-11');
            while (current.session) await grade('known');
            expect(await events()).toHaveLength(10);
            // 午夜后答的 9 个算新一天的
            expect(current.today).toMatchObject({ reviewed: 9, repeats: 0, remaining: 1 });
        });
    });

    describe('首页上的一题', () => {
        const second = another('word-b'), third = another('word-c'), list = [word, second, third];
        const id = () => current.home && itemId(current.home.question.item);
        const answer = async (value: ReviewGrade) => { let result = false; await act(async () => { current.holdHome(true); }); await act(async () => { result = await current.gradeQuestion(current.home!.question.id, value); }); return result; };
        const seed = async (ids = list.map((entry) => entry.id)) => { for (const entry of ids) await upsert(fromReviewRow(learning(entry)), 'synced', 'user-a'); };
        const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); }); };
        const open = async (props: ProbeProps = {}) => { await render({ list, ...props }); await flush(); };
        const reopen = async (props: ProbeProps = {}) => { await remount({ list, ...props }); await flush(); };

        it('不用开始就有一题，答完接着出下一题，和复习页是同一份', async () => {
            await seed(); await open();
            expect(current.session).toBeNull();
            const first = id()!;
            expect(await answer('known')).toBe(true);
            expect(await events()).toEqual([[first, 'known']]);
            const next = id()!;
            expect(next).not.toBe(first);
            expect(current.today).toMatchObject({ reviewed: 1, remaining: 2 });
            // 点进复习页接着做剩下的，首页这时不再出题；退出后又回来
            await act(async () => current.startSession());
            expect(current.home).toBeNull();
            expect(current.session!.questions.map(({ item }) => itemId(item))).not.toContain(first);
            await grade('known');
            await act(async () => current.endSession()); await settle();
            expect(id()).toBe(list.map((entry) => entry.id).find((entry) => entry !== first && entry !== next));
            await answer('known');
            expect(current.home).toBeNull();
            expect(current.today).toMatchObject({ reviewed: 3, remaining: 0, done: true });
            await reopen();
            expect(current.home).toBeNull();
            expect(current.today.done).toBe(true);
        });

        it('没想起来的在今天最后再来，只记一次，最多问四次', async () => {
            await seed([word.id, second.id]); await open({ list: [word, second] });
            const first = id()!;
            await answer('forgot');
            expect(id()).not.toBe(first);
            await answer('known');
            for (const attempt of [2, 3, 4]) {
                expect(current.home!.question).toMatchObject({ attempt }); expect(id()).toBe(first);
                if (attempt === 3) await reopen({ list: [word, second] });
                await answer('forgot');
            }
            expect(current.home).toBeNull();
            expect(current.today.done).toBe(true);
            expect((await events()).filter(([entry]) => entry === first)).toEqual([[first, 'forgot']]);
        });

        it('换一题把它排到今天最后，重新打开也一样；只剩一题时还是它', async () => {
            await seed(); await open();
            const first = id()!;
            await act(async () => current.skipHome());
            const next = id()!;
            expect(next).not.toBe(first);
            await reopen();
            expect(id()).toBe(next);
            await act(async () => current.skipHome());
            const last = id()!;
            expect([first, next]).not.toContain(last);
            await answer('known');
            // 剩下两题按点的先后
            expect(id()).toBe(first);
            await answer('known'); await answer('known');
            expect(current.today).toMatchObject({ reviewed: 3, done: true });
        });

        it('今天不练了：今天不再出题，复习页照常，第二天又有', async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(new Date('2026-03-10T10:00:00.000Z'));
            await seed(); await open();
            await act(async () => current.quietHome());
            expect(current.home).toBeNull();
            await reopen();
            expect(current.home).toBeNull();
            expect(current.today).toMatchObject({ remaining: 3, done: false });
            await act(async () => current.startSession());
            await grade('known');
            await act(async () => current.endSession()); await flush();
            expect(current.home).toBeNull();
            vi.setSystemTime(new Date('2026-03-11T10:00:00.000Z'));
            await act(async () => { window.dispatchEvent(new Event('focus')); }); await flush();
            expect(current.home).not.toBeNull();
        });

        it('换掉的题在复习页接着答时也排在最后', async () => {
            await seed(); await open();
            const first = id()!;
            await act(async () => current.skipHome());
            await act(async () => current.startSession());
            expect(itemId(current.session!.questions.at(-1)!.item)).toBe(first);
        });

        it('在另一个窗口点了「今天不练了」，这里也收起；翻开着的答完不算今天做完', async () => {
            await seed(); await open();
            const quiet = () => saveTodayRecord({ ...loadTodayRecord('user-a', new Date().toLocaleDateString('sv-SE')), quiet: true });
            await act(async () => current.holdHome(true));
            quiet();
            await act(async () => { window.dispatchEvent(new Event('focus')); await current.refreshFromServer(); }); await flush();
            expect(current.home).toMatchObject({ revealed: true });
            await answer('known');
            expect(current.home).toBeNull();
            expect(current.today).toMatchObject({ reviewed: 1, remaining: 2, done: false });
            await reopen(); expect(current.home).toBeNull();
        });

        it('还没翻开就改了这个词，照旧写法写的新句子不再用', async () => {
            await upsert(fromReviewRow(learning(word.id, { reps: 1 })), 'synced', 'user-a');
            await saveNewSentence({ id: 'a', userId: 'user-a', wordId: word.id, basis: 'Haus\n房子', sentence: 'Unser Haus ist alt.', sentenceCn: '我们的房子很旧。', target: ['Haus'], targetCn: '房子', others: [], createdAt: '2027-01-01T00:00:00.000Z', shownAt: null, rejected: false });
            await open({ list: [word] });
            expect(current.home!.question.item).toMatchObject({ kind: 'gap', fresh: { id: 'a' } });
            await render({ list: [{ ...word, word: 'Hütte', example: 'Die Hütte ist klein.' }] });
            expect(current.home!.question.item).toMatchObject({ kind: 'cloze', word: { word: 'Hütte' } });
        });

        it('还没动过的题在别处答过就换掉，已经翻开的不换', async () => {
            await seed(); await open();
            const answered = async (entry: string) => {
                await upsert(fromReviewRow(learning(entry, { due: '2099-01-01', reps: 1, last_reviewed_at: new Date().toISOString(), updated_at: new Date().toISOString() })), 'synced', 'user-a');
                await act(async () => { await current.refreshFromServer(); });
            };
            const first = id()!;
            await answered(first);
            const next = id()!;
            expect(next).not.toBe(first);
            await act(async () => current.holdHome(false));
            await answered(next);
            expect(id()).toBe(next);
            // 照常答完，不重复计入
            await answer('known');
            expect(await events()).toEqual([]);
            expect([first, next]).not.toContain(id());
        });

        it('没动过的题过了午夜换成新一天的，动过的留着', async () => {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(new Date('2026-03-10T10:00:00.000Z'));
            await seed(); await open();
            await act(async () => current.holdHome(false));
            const first = id()!;
            const wake = async () => { await act(async () => { window.dispatchEvent(new Event('focus')); }); await flush(); };
            vi.setSystemTime(new Date('2026-03-11T10:00:00.000Z')); await wake();
            expect(current.home).toMatchObject({ day: '2026-03-10' }); expect(id()).toBe(first);
            await answer('forgot');
            expect(current.home).toMatchObject({ day: '2026-03-11', held: false });
            // 新的一天里没想起来的，今天还会再来
            expect(current.today).toMatchObject({ reviewed: 1, repeats: 1 });
            vi.setSystemTime(new Date('2026-03-12T10:00:00.000Z')); await wake();
            expect(current.home).toMatchObject({ day: '2026-03-12' });
        });

        it('正在问的词改过就用新内容，删掉就换一题', async () => {
            await seed(); await open();
            await act(async () => current.holdHome(true));
            const first = id()!;
            await render({ list: list.map((entry) => entry.id === first ? { ...entry, meaning: '屋子' } : entry) });
            expect(current.home).toMatchObject({ revealed: true, question: { item: { word: { id: first, meaning: '屋子' } } } });
            await render({ list: list.filter((entry) => entry.id !== first) });
            expect(id()).not.toBe(first);
            expect(current.home).toMatchObject({ held: false, revealed: false });
        });

        it('新设备第一次打开，记录取完了才出题', async () => {
            await clearCache();
            const later = deferred<void>();
            const rows = list.map((entry) => ({ word: { id: entry.id }, state: learning(entry.id) }));
            request.mockImplementation(async (path: string) => {
                if (path.startsWith('/sentence-review')) return { data: [{ ...learning(sentence.id) }], meta: { has_more: false } };
                await later.promise; return { data: rows, meta: { has_more: false } };
            });
            await act(async () => root.render(<Probe online list={list} sentences={[sentence]} />)); await flush();
            // 句子的记录先到了，这时的一份是残缺的
            await act(async () => root.render(<Probe online list={[...list]} sentences={[sentence]} />)); await flush();
            expect(current.loading).toBe(true); expect(current.home).toBeNull();
            await act(async () => later.resolve()); await settle(); await flush();
            expect(current.home).not.toBeNull();
        });

        it('存不进本机时留在这一题，可以再答', async () => {
            await seed([word.id]); await open({ list: words });
            vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(() => { throw new DOMException('quota', 'QuotaExceededError'); });
            expect(await answer('known')).toBe(false);
            expect(current.home).toMatchObject({ revealed: true }); expect(id()).toBe(word.id);
            expect(await answer('known')).toBe(true);
            expect(current.today.done).toBe(true);
        });

        it('摸底期间在首页一题一题答，一天也是 33 题', async () => {
            const old = Array.from({ length: 60 }, (_, index) => another(`old-${index}`, { timestamp: index + 1 }));
            const learned = Array.from({ length: 6 }, (_, index) => another(`learned-${index}`, { timestamp: Date.UTC(2027, 1, 1) }));
            for (const { id: entry } of old) await upsert(fromReviewRow(baseline({ word_id: entry })), 'synced', 'user-a');
            await seed(learned.map((entry) => entry.id));
            await open({ list: [...old, ...learned] });
            const kinds: string[] = [];
            while (current.home) { kinds.push(current.home.question.item.kind); await answer(kinds.length % 4 === 1 ? 'forgot' : 'known'); }
            // 3 道练习、30 个旧词，加上第 1 题没想起来后的一次重复
            expect(await events()).toHaveLength(33);
            expect(kinds).toHaveLength(34);
            expect(kinds.filter((kind) => kind === 'triage')).toHaveLength(30);
            expect(current.today).toMatchObject({ reviewed: 33, done: true });
        });
    });

    describe('旧词一屏问几个', () => {
        const old = Array.from({ length: 60 }, (_, index) => another(`old-${index}`, { timestamp: index + 1 }));
        const practice = [another('learned-a', { timestamp: Date.UTC(2027, 1, 1) }), another('learned-b', { timestamp: Date.UTC(2027, 1, 1) })];
        const seed = async (learned = practice) => {
            for (const { id } of old) await upsert(fromReviewRow(baseline({ word_id: id })), 'synced', 'user-a');
            for (const { id } of learned) await upsert(fromReviewRow(learning(id)), 'synced', 'user-a');
            await render({ list: [...old, ...learned] }); await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
        };
        const ids = (group: { item: Parameters<typeof itemId>[0] }[]) => group.map(({ item }) => itemId(item));
        const answerAll = async (group: { id: string }[], unknown: number[] = []) => { let result = false; await act(async () => { result = await current.gradeGroup(group.map(({ id }, index) => ({ questionId: id, grade: unknown.includes(index) ? 'forgot' : 'known' }))); }); return result; };

        it('练习一次一道，旧词复习页一屏 8 个，一起记下，没想起来的只记一次', async () => {
            await seed(); await act(async () => current.startSession());
            for (let index = 0; index < 2; index++) { expect(current.currentGroup).toHaveLength(1); await grade('known'); }
            const first = current.currentGroup; expect(first).toHaveLength(8); expect(current.currentQuestion).toBe(first[0]);
            expect(await answerAll(first, [1, 4])).toBe(true);
            expect((await events()).slice(2)).toEqual(ids(first).map((id, index) => [id, [1, 4].includes(index) ? 'forgot' : 'known']));
            expect(current.session!.index).toBe(10); expect(ids(current.currentGroup).some((id) => ids(first).includes(id))).toBe(false);
            // 连点两下时第二下不算到后面一屏上
            expect(await answerAll(first)).toBe(false); expect(await events()).toHaveLength(10);
        });
        it('摆出来的一屏里删掉一个就少一个，不补没问过的进来：补进来的会跟着记成认识', async () => {
            await seed([]); await act(async () => current.startSession()); const before = ids(current.currentGroup), { id } = current.session!;
            // 第一个也一样，点过的标记要留着
            await render({ list: old.filter((entry) => entry.id !== before[0]) });
            expect(ids(current.currentGroup)).toEqual(before.slice(1)); expect(current.session!.id).toBe(id); expect(current.session!.page[0]).toBe(`word:${before[0]}#1`);
            expect(await answerAll(current.currentGroup, [0])).toBe(true); expect((await events()).map(([wordId]) => wordId)).toEqual(before.slice(1));
            expect(current.currentGroup).toHaveLength(8); expect(ids(current.currentGroup).some((wordId) => before.includes(wordId))).toBe(false);
        });
        it('首页一屏 6 个，和复习页是同一份；换一组排到今天最后', async () => {
            await seed([]); const first = current.home!.group; expect(first).toHaveLength(6);
            await act(async () => current.skipHome()); const second = current.home!.group;
            expect(second).toHaveLength(6); expect(ids(second).some((id) => ids(first).includes(id))).toBe(false);
            expect(await answerAll(second, [0])).toBe(true); expect(await events()).toHaveLength(6);
            const seen: string[] = [];
            while (current.home) { seen.push(...ids(current.home.group)); await answerAll(current.home.group); }
            expect(new Set(seen).size).toBe(seen.length); expect(seen.slice(-6).sort()).toEqual(ids(first).sort());
            expect(current.today.done).toBe(true);
        });
        it('这一屏里的一个词在别处答过或删掉了，只少这一个，其余的不动', async () => {
            await seed([]); const before = ids(current.home!.group);
            await act(async () => { await current.gradeWord(before[2], 'forgot'); });
            expect(ids(current.home!.group)).toEqual(before.filter((id) => id !== before[2]));
            await render({ list: old.filter(({ id }) => id !== before[0]) });
            expect(ids(current.home!.group)).toEqual(before.slice(1).filter((id) => id !== before[2]));
        });
        it('首页删到只剩一个也还是那一屏，换了一屏才算新的', async () => {
            await seed([]); const { id, group } = current.home!, before = ids(group);
            await render({ list: old.filter((entry) => !before.slice(0, 5).includes(entry.id)) });
            expect(current.home).toMatchObject({ id, grid: true }); expect(ids(current.home!.group)).toEqual(before.slice(5));
            expect(await answerAll(current.home!.group)).toBe(true); expect(current.home!.id).not.toBe(id); expect(current.home!.group).toHaveLength(6);
        });
        it('存到一半本机存不下了：存进去的算，剩下的还在这一屏', async () => {
            await seed([]); const group = current.home!.group; await act(async () => current.holdHome(true));
            const add = IDBObjectStore.prototype.add; let count = 0;
            vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) { if (++count === 3) throw new DOMException('quota', 'QuotaExceededError'); return add.apply(this, args); });
            expect(await answerAll(group)).toBe(false); expect(onError).toHaveBeenCalled(); expect(await events()).toHaveLength(2);
            expect(await answerAll(current.home!.group)).toBe(true);
            expect((await events()).map(([id]) => id).sort()).toEqual(ids(group).sort());
        });
    });

    describe('在小故事里答一个词', () => {
        const answer = async (value: ReviewGrade, id = word.id) => { let result = false; await act(async () => { result = await current.gradeWord(id, value); }); return result; };
        it('到期的词记入同一份排期，同一天只记一次，今天的一份里不再问', async () => {
            await render(); expect(current.today.remaining).toBe(1);
            expect(await answer('known')).toBe(true); expect(await answer('forgot')).toBe(true);
            expect(await events()).toEqual([[word.id, 'known']]); expect(current.states[0]).toMatchObject({ wordId: word.id, reps: 1 });
            expect(current.today).toMatchObject({ remaining: 0, done: true }); expect(current.home).toBeNull();
        });
        it('还没到期的词答对了不算，免得推得太远；没想起来的要算', async () => {
            await upsert(fromReviewRow(learning(word.id, { due: '2099-01-01', reps: 2, interval_days: 30 })), 'synced', 'user-a'); await render();
            expect(await answer('known')).toBe(true); expect(await events()).toEqual([]);
            expect(await answer('forgot')).toBe(true); expect(await events()).toEqual([[word.id, 'forgot']]);
        });
        it('一直答得上的词第一次没想起来，不占新词的名额', async () => {
            const list = [...Array.from({ length: 10 }, (_, i) => another(`up-${i}`)), ...Array.from({ length: 5 }, (_, i) => another(`new-${i}`))], unseen = (id: string) => id.startsWith('new');
            for (const { id } of list) await upsert(fromReviewRow(unseen(id) ? { ...baseline(), word_id: id } : learning(id, { reps: 1, lapses: 0, ease: 2.5 })), 'synced', 'user-a');
            await render({ list, online: false }); const fresh = () => current.today.triage; expect(current.today).toMatchObject({ mode: 'steady', triage: 3 });
            for (const id of ['up-0', 'up-1']) await answer('forgot', id);
            expect(await events()).toHaveLength(2); expect(fresh()).toBe(3); expect(current.today.remaining).toBe(8);
        });
        it('这个词的记录还没读到时不当作记下了，说明一声', async () => {
            await render({ list: [word, another('unread')] }); expect(await answer('known', 'unread')).toBe(false);
            expect(onError).toHaveBeenCalledWith(expect.stringContaining('复习记录还没读完')); expect(await events()).toEqual([]);
        });
        it('词已经删掉时照样往下读；存不下时说明，可以再点一次', async () => {
            await render(); expect(await answer('known', 'gone')).toBe(true); expect(await events()).toEqual([]);
            vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(() => { throw new DOMException('quota', 'QuotaExceededError'); });
            expect(await answer('known')).toBe(false); expect(onError).toHaveBeenCalledWith(expect.stringContaining('无法保存这次作答')); expect(await answer('known')).toBe(true);
        });
    });
});
