import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Word } from '../types';
import type { ReviewState } from '../services/srs';
import type { StoryEpisode } from '../services/story';
import { AI_CONTENT_ERROR } from '../services/openai';
import { STORY_SCRIPTS } from '../services/storyScripts';
import { loadStory } from '../services/storyStore';
import { useStory } from './useStory';

const { request, compose, script } = vi.hoisted(() => ({ request: vi.fn(), compose: vi.fn(), script: vi.fn() }));
vi.mock('../constants', async (original) => ({ ...await original<typeof import('../constants')>(), SENTENCE_WRITING_DELAY: 0 }));
vi.mock('../services/learningApi', async (original) => ({ ...await original<typeof import('../services/learningApi')>(), learningRequest: request }));
vi.mock('../services/story', async (original) => ({ ...await original<typeof import('../services/story')>(), composeEpisode: compose }));
vi.mock('../services/storyWriter', async (original) => ({ ...await original<typeof import('../services/storyWriter')>(), writeScript: script }));
vi.mock('../supabaseClient', () => ({ supabase: { auth: {} } }));

const [cat, colleague] = STORY_SCRIPTS;
const words: Word[] = Array.from({ length: 12 }, (_, index) => ({ id: `w${index}`, word: `Wort${index}`, meaning: '词', language: 'de', example: '', exampleCn: '', category: '', date: '2026-01-01', timestamp: 0 }));
const states = words.map(({ id }) => ({ wordId: id, due: '2020-01-01', reps: 0, lastReviewedAt: null }) as unknown as ReviewState);
const episode = (number: number): StoryEpisode => ({ number, language: 'de', readOn: null, content: { title: `第${number}集`, sentences: [{ text: `Wort${number}.`, cn: '词。' }], gaps: [{ wordId: `w${number}`, word: `Wort${number}`, sentence: 0, parts: ['x'], cn: '词' }] } });

describe('useStory', () => {
    let root: Root, current: ReturnType<typeof useStory>;
    type Props = Partial<Parameters<typeof useStory>[0]>;
    function Probe(props: Props) { current = useStory({ userId: 'user-a', words, states, day: '2027-03-10', ready: true, apiKey: 'sk-test', isOnline: true, ...props }); return null; }
    const show = async (props: Props = {}) => { await act(async () => root.render(<Probe {...props} />)); };
    const until = async (check: () => boolean) => { for (let turn = 0; turn < 100; turn++) { if (check()) return; await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2)); }); } throw new Error('没有等到'); };
    const rest = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    const count = () => loadStory('user-a').story?.episodes.length ?? 0;
    beforeEach(() => {
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); localStorage.clear(); vi.resetAllMocks();
        // 云端照单全收，读取时说的就是本机这一份
        request.mockImplementation(async (path: string, options: { userId: string; method?: string; body?: { number: number } }) => {
            if (path.endsWith('/episodes')) return { data: { ...options!.body, read_on: null } };
            if (options.method) return { data: {} };
            const { story, past } = loadStory(options.userId); if (!story) return { data: { story: null, past } };
            const { key, title, ...rest } = story.script;
            return { data: { story: { id: story.id, key, title, script: rest, episodes: story.episodes.map(({ number, language, content, readOn }) => ({ number, language, content, read_on: readOn })) }, past } };
        });
        compose.mockImplementation(async (story: { episodes: unknown[] }) => episode(story.episodes.length + 1));
        root = createRoot(document.createElement('div'));
    });
    afterEach(async () => { await act(async () => root.unmount()); vi.unstubAllGlobals(); vi.useRealTimers(); });

    it('选了故事就在后台写两集，不多写；读完一集补一集，明天才给下一集', async () => {
        await show(); await until(() => current.blocked === null); expect(current).toMatchObject({ phase: 'none', episode: null });
        await rest(); expect(compose).not.toHaveBeenCalled();
        await act(async () => current.choose(cat)); await until(() => count() === 2);
        await rest(); expect(compose).toHaveBeenCalledTimes(2); expect(current).toMatchObject({ phase: 'reading', episode: { number: 1 } });
        // 第二集不再用第一集里还没读的词
        expect([...compose.mock.calls[1][1].exclude]).toEqual(['w1']);
        act(() => current.answer(0, true)); expect(current.answers).toEqual({ 0: true });
        await act(async () => current.finish()); expect(current).toMatchObject({ phase: 'tomorrow', episode: null, answers: {} });
        await until(() => count() === 3); await show({ day: '2027-03-11' }); expect(current).toMatchObject({ phase: 'reading', episode: { number: 2 }, answers: {} });
    });
    it('没有 Key、离线或词太少时不写，并说明为什么', async () => {
        await show({ apiKey: '' }); expect(current.blocked).toBe('key'); await show({ isOnline: false }); expect(current.blocked).toBe('offline');
        await show({ states: states.slice(1) }); await until(() => current.blocked === 'words'); await show({ states: states.slice(1), ready: false }); expect(current.blocked).toBe('words'); await act(async () => current.choose(cat));
        await rest(); expect(compose).not.toHaveBeenCalled(); expect(current.phase).toBe('writing');
        await show(); await until(() => count() === 2);
    });
    it('词到了、排期还没读完时不说词不够', async () => {
        await show({ states: [], ready: false }); await rest(); expect(current.blocked).toBe('loading');
        await show(); await rest(); expect(current.blocked).toBeNull();
    });
    it('云端连不上时不写：别的设备可能已经写好了', async () => {
        const online = request.getMockImplementation()!; request.mockRejectedValue(new TypeError('offline'));
        await show(); await act(async () => current.choose(cat)); await rest();
        expect(compose).not.toHaveBeenCalled(); expect(current).toMatchObject({ blocked: 'unreachable', phase: 'writing' });
        // 换了 Key 就不再等
        request.mockImplementation(online); await show({ apiKey: 'sk-new' }); await until(() => count() === 2); expect(compose.mock.calls[0][2]).toBe('sk-new');
    });
    it('服务不可用时先停下来；写得不合格的重写，一天到上限为止', async () => {
        compose.mockResolvedValue('unavailable'); await show(); await act(async () => current.choose(cat)); await until(() => compose.mock.calls.length > 0);
        await rest(); expect(compose).toHaveBeenCalledOnce(); expect(loadStory('user-a').writing.count).toBe(0);
        compose.mockResolvedValue('unfit'); await show({ apiKey: 'sk-new' }); await until(() => current.blocked === 'limit');
        await rest(); expect(compose).toHaveBeenCalledTimes(11); expect(count()).toBe(0);
    });
    it('写到一半换了故事，写好的旧一集不要', async () => {
        let finish!: (value: StoryEpisode) => void; compose.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
        await show(); await act(async () => current.choose(cat)); await until(() => compose.mock.calls.length > 0);
        const wanted = compose.mock.calls[0][3] as () => boolean; expect(wanted()).toBe(true);
        await act(async () => current.choose(colleague)); expect(wanted()).toBe(false);
        await act(async () => finish(episode(1))); await until(() => count() === 2);
        expect(compose.mock.calls.slice(1).every(([story]) => story.script.key === colleague.key)).toBe(true);
    });
    it('自己写的一句先变成剧本，再接着写第一集', async () => {
        let finish!: (value: unknown) => void; script.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
        await show(); await act(async () => current.wishFor('电梯会说话')); await until(() => script.mock.calls.length > 0); expect(current).toMatchObject({ phase: 'none', wish: '电梯会说话' });
        await act(async () => finish({ ...cat, key: '', title: '会说话的电梯' }));
        await until(() => count() === 2); expect(script).toHaveBeenCalledOnce(); expect(current).toMatchObject({ wish: null, phase: 'reading', story: { script: { title: '会说话的电梯' } } });
    });
    it('那句话两次都变不成剧本就请用户换一句，原来的故事还在', async () => {
        await show(); await act(async () => current.choose(cat)); await until(() => count() === 2);
        script.mockImplementation(async (_wish: string, _key: string, onError: (message: string) => void) => { onError(AI_CONTENT_ERROR); return null; });
        await act(async () => current.wishFor('嗯')); await until(() => current.wishFailed);
        expect(script).toHaveBeenCalledTimes(2); expect(current).toMatchObject({ wish: null, phase: 'reading', story: { script: { key: cat.key } } });
        act(() => current.dismiss()); expect(current.wishFailed).toBe(false);
    });
    it('等那句话变成剧本时可以不等了；写好以后也不会冒出来', async () => {
        let finish!: (value: unknown) => void; script.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
        await show(); await act(async () => current.wishFor('电梯会说话')); await until(() => script.mock.calls.length > 0);
        act(() => current.cancelWish()); await act(async () => finish({ ...cat, key: '' })); await rest();
        expect(current).toMatchObject({ phase: 'none', wish: null, story: null });
    });
    it('不等那句话以后马上挑一个，接着就写', async () => {
        let finish!: (value: unknown) => void; script.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
        await show(); await act(async () => current.wishFor('电梯会说话')); await until(() => script.mock.calls.length > 0);
        await act(async () => { current.cancelWish(); current.choose(colleague); }); expect(script.mock.calls[0][3]()).toBe(false);
        await act(async () => finish(null)); await until(() => count() === 2);
        expect(script).toHaveBeenCalledOnce(); expect(current).toMatchObject({ draft: '电梯会说话', story: { script: { key: colleague.key } } });
    });
    it('写着的时候又要写别的，写完这一回接着写', async () => {
        // 登录着的另一个账号还在写时换了过来
        let finish!: (value: StoryEpisode) => void; compose.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
        await show(); await act(async () => current.choose(cat)); await until(() => compose.mock.calls.length > 0);
        await show({ userId: 'user-b' }); await act(async () => current.choose(colleague)); await rest(); expect(compose).toHaveBeenCalledOnce();
        await act(async () => finish(episode(1))); await until(() => loadStory('user-b').story?.episodes.length === 2);
    });
    it('写了一句之后别的设备选了故事：那句作废但留着，读别的设备上那个', async () => {
        await show({ apiKey: '' }); await act(async () => current.wishFor('电梯会说话')); await until(() => loadStory('user-a').checked);
        const { key, title, ...rest } = cat; request.mockResolvedValue({ data: { story: { id: 'elsewhere', key, title, script: rest, episodes: [1, 2].map((number) => ({ ...episode(number), read_on: null })) }, past: [] } });
        await show(); await until(() => current.phase === 'reading'); await until(() => current.wish === null);
        expect(script).not.toHaveBeenCalled(); expect(request.mock.calls.filter(([path, options]) => path === '/stories' && options.method)).toEqual([]); expect(current).toMatchObject({ draft: '电梯会说话', story: { id: 'elsewhere' } });
    });
    it('那句话还在写时，原来的故事照样能读；写不成时说明原因', async () => {
        await show(); await act(async () => current.choose(cat)); await until(() => count() === 2);
        script.mockImplementation(async (_wish: string, _key: string, onError: (message: string) => void) => { onError('API Key 无效或已过期'); return null; });
        await act(async () => current.wishFor('电梯会说话')); await until(() => current.trouble !== null);
        expect(current).toMatchObject({ wish: '电梯会说话', phase: 'reading', trouble: 'API Key 无效或已过期', blocked: null }); expect(loadStory('user-a').writing.count).toBe(2);
        // 编好了也不把正在读的换掉，读完这一集才换
        script.mockResolvedValue({ ...colleague, key: '' }); await show({ apiKey: 'sk-new' }); await until(() => current.wishReady !== null); act(() => current.answer(0, true)); await rest();
        expect(current).toMatchObject({ trouble: null, wish: '电梯会说话', wishReady: colleague.title, phase: 'reading', answers: { 0: true }, story: { script: { key: cat.key } } }); expect(script).toHaveBeenCalledTimes(2);
        request.mockClear(); await act(async () => current.finish()); await until(() => current.wish === null); expect(current).toMatchObject({ wishReady: null, draft: '', story: { script: { title: colleague.title } } }); await until(() => count() === 2);
        // 读完的日期先记上，再换
        const sent = request.mock.calls.filter(([, options]) => options.method).map(([path, options]) => `${options.method} ${path}`); expect(sent[0]).toMatch(/^PATCH .*episodes\/1$/); expect(sent[1]).toBe('POST /stories');
    });
    it('编好以后在别的设备上读完也算；断网读完先不换，明天那一集还能读', async () => {
        script.mockResolvedValue({ ...colleague, key: '' }); await show(); await act(async () => current.choose(cat)); await until(() => count() === 2);
        await act(async () => current.wishFor('电梯会说话')); await until(() => current.wishReady !== null);
        await show({ isOnline: false }); await act(async () => current.finish()); await rest(); expect(current).toMatchObject({ phase: 'tomorrow', wishReady: colleague.title, blocked: 'offline', story: { script: { key: cat.key } } });
        await show({ isOnline: false, day: '2027-03-11' }); expect(current).toMatchObject({ phase: 'reading', episode: { number: 2 } });
        // 云端说第 2 集在手机上读完了
        const cloud = request.getMockImplementation()!; request.mockImplementation(async (...args: unknown[]) => { const result = await cloud(...args) as { data: { story?: { title: string; episodes: { read_on: string | null }[] } } }; if (result.data.story?.title === cat.title) for (const entry of result.data.story.episodes) entry.read_on ??= '2027-03-11'; return result; });
        await show({ day: '2027-03-11' }); await until(() => current.wish === null); expect(current.story!.script.title).toBe(colleague.title);
    });
    it.each(['现在就换', '不要了', '别的设备换了'])('编好的那个还没换过去时：%s', async (then) => {
        script.mockResolvedValue({ ...colleague, key: '' });
        const wait = async () => { await act(async () => current.choose(cat)); await until(() => count() === 2); await act(async () => current.wishFor('电梯会说话')); await until(() => current.wishReady !== null); };
        await show(); await wait();
        if (then === '现在就换') { await act(async () => current.startWish()); expect(current).toMatchObject({ wish: null, story: { script: { title: colleague.title } } }); await until(() => count() === 2); return; }
        if (then === '不要了') { act(() => current.cancelWish()); await rest(); expect(current).toMatchObject({ wish: null, wishReady: null, phase: 'reading', story: { script: { key: cat.key } } }); return; }
        const { key, title, ...rest_ } = colleague; request.mockResolvedValue({ data: { story: { id: 'elsewhere', key, title, script: rest_, episodes: [1, 2].map((number) => ({ ...episode(number), read_on: null })) }, past: [] } });
        await act(async () => { vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000); window.dispatchEvent(new Event('focus')); }); await until(() => current.wish === null); vi.mocked(Date.now).mockRestore();
        expect(current).toMatchObject({ wishReady: null, story: { id: 'elsewhere' } });
    });
    it('剧本编好时正好连不上云端，写好的不丢', async () => {
        const online = request.getMockImplementation()!; await show(); await until(() => current.blocked === null);
        script.mockImplementation(async () => { request.mockRejectedValue(new TypeError('offline')); return { ...cat, key: '', title: '会说话的电梯' }; });
        await act(async () => current.wishFor('电梯会说话')); await until(() => current.trouble !== null);
        expect(current).toMatchObject({ wish: null, phase: 'writing', trouble: '暂时连不上', story: { script: { title: '会说话的电梯' } } });
        request.mockImplementation(online); await act(async () => { vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000); window.dispatchEvent(new Event('focus')); }); vi.mocked(Date.now).mockRestore();
        // 一对上就接着写，不用等
        await until(() => count() === 2); expect(script).toHaveBeenCalledOnce(); expect(current.trouble).toBeNull();
    });
    it('写的时候换了 Key：旧 Key 出的错不算到新的头上，马上用新的再写', async () => {
        let fail!: () => void; compose.mockImplementationOnce((_story, _input, _key, _wanted, onError: (message: string) => void) => new Promise((resolve) => { fail = () => { onError('API Key 无效或已过期'); resolve('unavailable'); }; }));
        await show(); await act(async () => current.choose(cat)); await until(() => compose.mock.calls.length > 0); await show({ apiKey: 'sk-new' });
        await act(async () => fail()); expect(current.trouble).toBeNull(); await until(() => count() === 2); expect(compose.mock.calls[1][2]).toBe('sk-new');
    });
    it('写到一半关掉页面的也算一回', async () => {
        compose.mockReturnValueOnce(new Promise(() => {})); await show(); await act(async () => current.choose(cat)); await until(() => compose.mock.calls.length > 0);
        expect(loadStory('user-a').writing.count).toBe(1);
    });
    it('等云端回话时删掉了 Key，不再发送', async () => {
        await show(); await act(async () => current.choose(cat)); await until(() => count() === 2); await rest(); compose.mockClear();
        const online = request.getMockImplementation()!; let answered!: () => void; const gate = new Promise<void>((resolve) => { answered = resolve; });
        request.mockImplementation(async (...args: unknown[]) => { await gate; return online(...args); });
        await act(async () => current.finish()); await rest(); await show({ apiKey: '' }); await act(async () => answered()); await rest(); expect(compose).not.toHaveBeenCalled();
    });
    it('别的窗口正在写时先不写，过一会儿再看；它关掉了就接过来', async () => {
        let held = true; vi.stubGlobal('navigator', { locks: { request: async (_name: string, _options: object, run: (lock: object | null) => unknown) => run(held ? null : {}) } });
        await show(); await act(async () => current.choose(cat)); await rest(); expect(compose).not.toHaveBeenCalled();
        vi.useFakeTimers(); held = false; await show({ day: '2027-03-11' }); await act(async () => { await vi.advanceTimersByTimeAsync(40_000); }); expect(count()).toBe(2);
    });
    it('第一次就连不上时说明读不到，自己再试', async () => {
        vi.useFakeTimers(); const online = request.getMockImplementation()!; request.mockRejectedValue(new TypeError('offline'));
        await show(); expect(current.blocked).toBe('unreachable'); expect(request).toHaveBeenCalledOnce();
        await act(async () => { await vi.advanceTimersByTimeAsync(5_000); }); expect(request).toHaveBeenCalledTimes(2);
        request.mockImplementation(online); await act(async () => { await vi.advanceTimersByTimeAsync(9_000); }); expect(request).toHaveBeenCalledTimes(2);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); }); expect(current.blocked).toBeNull();
        // 对上过以后偶尔连不上，不影响挑故事
        request.mockRejectedValue(new TypeError('offline')); await show({ isOnline: false }); await show(); await act(async () => { await vi.advanceTimersByTimeAsync(20_000); }); expect(current.blocked).toBeNull();
    });
    it('换了账号就换成那个账号的，不写上一个的', async () => {
        await show({ apiKey: '' }); await act(async () => current.choose(cat)); await show({ userId: 'user-b' }); await rest();
        expect(current).toMatchObject({ phase: 'none', story: null }); expect(compose).not.toHaveBeenCalled();
    });
});
